// Takes leases, maps intents to skill commands, starts runs through the AgentRuntime port, and
// follows each open run until it closes.
import { join } from 'node:path'
import {
  AdapterError, envelope, intentSkipped, isReport, minutes, ms, notice, utcDay, uuid,
  type Envelope, type Instant, type Intent, type RunStarted, type SignalReceived, type Step, type StepMoment, type Verdict
} from '../core/index.ts'
import type { RunPoll, RuntimePort } from '../ports/index.ts'
import { fillTemplate, notifies } from '../steps/index.ts'
import { idleSince, readLeases, restingSince, targetOf, waitsForInput, waitsForReview, type Lease, type LeaseBook } from './leases.ts'

export interface DispatchConfig {
  /** Each step gives the command, the session, the chain order, the daily limit and keepOpen of its kind. */
  steps: Record<string, Step>
  maxRunning: number
  closeAfterIdleMin: number
  releaseLockAfterMin: number
  jobTimeoutMin: number
  blockedNotifyMin: number
  workdir: string
  runtimeName: string
  /** The folder of the report files of the runs. Without it, the spec of a run asks for no report. */
  reportDir?: string
}

export interface DispatchInput {
  verdicts: Verdict[]
  intents: Intent[]
  events: Envelope[]
  now: Instant
  config: DispatchConfig
  runtime: RuntimePort | null
  log: (line: string) => void
  saveTranscript: (name: string, text: string) => void
  /** Only follow the open runs, and start none. close-finished uses it with closeAfterIdleMin 0. */
  followOnly?: boolean
}

/** Which tool is busy on each branch: uncommitted work or an open agent, from the workstation signals. */
export function busyBranches(events: Envelope[]): Map<string, string> {
  const dirty = new Map<string, string>()
  const agents = new Map<string, string>()
  for (const e of events) {
    if (e.type !== 'signal.received') continue
    const s = (e.payload as SignalReceived).signal
    const branch = s.refs.find((r) => r.startsWith('branch:'))
    if (!branch) continue
    const reason = String(s.data?.reason ?? s.kind)
    if (s.kind === 'workspace.dirty') dirty.set(branch, reason)
    else if (s.kind === 'workspace.clean') dirty.delete(branch)
    else if (s.kind === 'agent.active') agents.set(branch, reason)
    else if (s.kind === 'agent.gone') agents.delete(branch)
  }
  return new Map([...agents, ...dirty])
}

const runOf = (kind: string, config: DispatchConfig): string => config.steps[kind]?.run ?? ''

const kindNotifies = (kind: string, moment: StepMoment, config: DispatchConfig): boolean => {
  const step = config.steps[kind]
  return step !== undefined && notifies(step, moment)
}

export function chain(kinds: string[], config: DispatchConfig): string[] {
  const alone = (k: string) => ['alone', 'bare'].includes(config.steps[k]?.session ?? '')
  const order = (k: string) => config.steps[k]?.order ?? Infinity
  const ordered = [...kinds].sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))
  const first = ordered[0]
  if (first === undefined) return []
  if (alone(first)) return [first]
  const out = [first]
  for (const k of ordered.slice(1)) {
    if (alone(k)) break
    out.push(k)
  }
  return out
}

/** A chain puts each prompt in a code span, so a value from a signal must not hold a backtick. */
const quoted = (vars: Record<string, string> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(vars).map(([path, value]) => [path, value.replaceAll('`', "'")]))

/** The spec of a run of `kinds`. Each kind takes the vars of its first intent in `intents`. */
export function specFor(kinds: string[], url: string, config: DispatchConfig, intents: Intent[] = []): string {
  const commands = kinds.map((k) => fillTemplate(runOf(k, config), { ...quoted(intents.find((i) => i.kind === k)?.vars), url }))
  return commands.length === 1 ? commands[0]! : `Run \`${commands.join('`, then run `')}\`.`
}

/** The sentence that asks the agent of a run for its report. */
export const reportRequest = (path: string): string =>
  `Each time you stop, except to wait for your own background work, write a JSON report to ${path}: {"status": "succeeded", "failed" or "needs_input", ` +
  '"question": "what you ask, only for needs_input", ' +
  '"evidence": [{"label": "a name", "url": "a link"}], "facts": {"a name": "a text value"}}. Leave out evidence and facts when you have none.'

export async function dispatch(input: DispatchInput): Promise<Envelope[]> {
  const out: Envelope[] = []
  const book = readLeases(input.events)
  const run = new Runs(input, book, out)
  await run.followOpenRuns()
  await run.sweepStrays()
  if (!input.followOnly) await run.startNewRuns()
  return out
}

/** The report of a poll as an event field, or nothing when the runtime gave none or one in an unknown shape. */
const reportOf = (poll: RunPoll): { report?: RunPoll['report'] } => (isReport(poll.report) ? { report: poll.report } : {})

class Runs {
  private readonly input: DispatchInput
  private readonly book: LeaseBook
  private readonly out: Envelope[]
  private readonly c: DispatchConfig
  private readonly now: Instant

  constructor(input: DispatchInput, book: LeaseBook, out: Envelope[]) {
    this.input = input
    this.book = book
    this.out = out
    this.c = input.config
    this.now = input.now
  }

  private emit(type: string, lease: Lease | null, payload: Record<string, unknown>): void {
    this.out.push(envelope(type, this.now, lease ? [`lease:${lease.started.lease}`] : [], payload))
  }

  private say(title: string, text: string): void {
    this.out.push(notice(this.now, title, text))
  }

  private label(l: Lease): string {
    return l.started.kinds.at(-1) ?? 'run'
  }

  /** True when a step of the run notifies you at the moment. */
  private notifies(l: Lease, moment: StepMoment): boolean {
    return l.started.kinds.some((k) => kindNotifies(k, moment, this.c))
  }

  private once(l: Lease, what: string, title: string, text: string): void {
    if (l.notified.has(what)) return
    this.emit('run.notified', l, { lease: l.started.lease, what })
    this.say(title, text)
  }

  async followOpenRuns(): Promise<void> {
    const runtime = this.input.runtime
    if (!runtime) return
    for (const lease of this.book.open.values()) {
      if (lease.stopRequested) {
        await this.close(lease, 'you stopped it')
        continue
      }
      let poll: RunPoll
      let why = 'the runtime gave no state'
      try {
        poll = await runtime.poll(lease.started.handle)
      } catch (err) {
        if (err instanceof AdapterError && err.kind === 'invalid') this.broken(`the runtime answered in an unknown shape: ${err.message}`)
        poll = { state: 'unknown' }
        why = (err as Error).message
      }
      await this.follow(lease, poll, why)
    }
  }

  private async follow(lease: Lease, poll: RunPoll, why: string): Promise<void> {
    const l = lease.started
    const what = `${this.label(lease)} session for ${l.url ?? l.unit}`
    if (poll.state === 'unknown') {
      if (!lease.unknownSince) {
        this.emit('run.unknown', lease, { lease: l.lease })
        this.input.log(`Could not read the state of the ${what}, trying again on the next tick: ${why}`)
      } else if (ms(this.now) - ms(lease.unknownSince) > minutes(this.c.jobTimeoutMin)) {
        this.once(lease, 'unknown', `Claude ${this.label(lease)} session unknown`, `${l.url}: the runtime gave no state for ${this.c.jobTimeoutMin} min`)
      }
      return
    }
    if (lease.unknownSince) this.emit('run.known', lease, { lease: l.lease })

    if (poll.state === 'stopped') {
      const when = waitsForInput(lease) ? 'while it waited for you' : lease.finished ? 'after it finished' : 'while it was at work'
      this.emit('run.stopped', lease, { lease: l.lease })
      this.emit('lease.released', lease, { lease: l.lease, reason: `the session was closed ${when}` })
      this.input.log(`The ${what} was closed ${when}`)
      if (!lease.finished && !waitsForInput(lease)) this.say(`Claude ${this.label(lease)} session closed`, `${l.url ?? l.unit}: it closed ${when}`)
      return
    }

    if (poll.state === 'lost') {
      await this.close(lease, 'the runtime lost it, so nobody can answer it', true)
      return
    }

    if (poll.state === 'working') {
      if (idleSince(lease)) this.emit('run.resumed', lease, { lease: l.lease })
      else if (ms(this.now) - ms(lease.resumedAt ?? lease.startedAt) > minutes(this.c.jobTimeoutMin)) {
        this.once(lease, 'timeout', `Claude ${this.label(lease)} still running`, l.url ?? l.unit)
      }
      return
    }

    if (poll.state === 'needs_input') {
      const q = poll.question ?? { id: 'waiting', text: 'a tool waits for you' }
      // A run that went on and then shows the same question again waits for you again.
      if (!idleSince(lease) || !lease.needsInput.some((n) => n.id === q.id)) {
        this.out.push(envelope('run.needs_input', this.now, [`lease:${l.lease}`], {
          lease: l.lease, unit: l.unit, url: l.url, question_id: q.id, text: q.text, ...(q.summary ? { summary: q.summary } : {}), ...reportOf(poll)
        }))
        this.input.log(`The ${what} needs you: ${q.text}`)
        this.say(`Claude ${this.label(lease)} needs you`, `${l.url ?? l.unit}: ${(q.summary ?? q.text).slice(0, 200)}`)
        return
      }
      await this.closeIfInactive(lease, lease.needsInput.at(-1)!.at)
      return
    }

    // done
    if (!lease.finished) {
      const outcome = poll.outcome ?? 'succeeded'
      const review = outcome === 'succeeded' && l.kinds.some((k) => this.c.steps[k]?.show?.keepOpen === true)
      this.emit('run.finished', lease, { lease: l.lease, outcome, evidence: poll.evidence ?? '', ...(poll.summary ? { summary: poll.summary } : {}), ...(review ? { review } : {}), ...reportOf(poll) })
      this.input.log(`The ${what} finished: ${outcome}`)
      if (!this.notifies(lease, outcome === 'succeeded' ? 'finished' : 'failed')) return
      if (review) this.say(`Claude ${this.label(lease)} waits for your review`, l.url ?? l.unit)
      else if (outcome === 'succeeded') this.say(`Claude ${this.label(lease)} finished`, l.url ?? l.unit)
      else this.say(`Claude ${this.label(lease)} needs you`, `${l.url}: the run failed`)
      return
    }
    if (waitsForInput(lease)) {
      // A finished run that asked a question later is one that waits for you.
      await this.closeIfInactive(lease, lease.needsInput.at(-1)!.at)
      return
    }
    const idle = restingSince(lease) ?? lease.finished.at
    if (lease.finished.outcome !== 'succeeded' || waitsForReview(lease)) {
      await this.closeIfInactive(lease, idle)
      return
    }
    if (lease.closeRequested) await this.close(lease, 'you closed it after it finished')
    else if (ms(this.now) - ms(idle) >= minutes(this.c.closeAfterIdleMin)) await this.close(lease, 'finished')
  }

  private async closeIfInactive(lease: Lease, since: Instant): Promise<void> {
    if (this.c.releaseLockAfterMin > 0 && ms(this.now) - ms(since) >= minutes(this.c.releaseLockAfterMin)) {
      await this.close(lease, `no activity for ${this.c.releaseLockAfterMin} min`, true)
    }
  }

  /** Closes the agent sessions that no open run owns, such as one that the runtime resumed on its own. */
  async sweepStrays(): Promise<void> {
    const runtime = this.input.runtime
    if (!runtime) return
    const keep = [...this.book.open.values()].map((l) => l.started.handle)
    let strays
    try {
      strays = await runtime.sweep(this.c.workdir, keep, this.c.closeAfterIdleMin)
    } catch (err) {
      if (!(err instanceof AdapterError && err.kind === 'unavailable')) this.input.log(`Could not look for untracked sessions: ${(err as Error).message}`)
      return
    }
    strays.forEach((s, i) => {
      if (!s.closed) {
        this.input.log(`Could not close the untracked session "${s.title}", trying again on the next tick`)
        return
      }
      this.input.saveTranscript(`untracked-${this.now.replace(/[:.]/g, '-')}-${i + 1}`, s.text)
      this.input.log(`Closed the untracked session "${s.title}"`)
    })
  }

  private async close(lease: Lease, reason: string, tell = false): Promise<void> {
    const runtime = this.input.runtime!
    const l = lease.started
    try {
      const text = await runtime.transcript(l.handle)
      this.input.saveTranscript(`${l.unit}-${l.lease}`, text)
    } catch (err) {
      this.input.log(`Could not save the transcript of ${l.url}: ${(err as Error).message}`)
    }
    try {
      await runtime.stop(l.handle)
    } catch (err) {
      if (!lease.closeFailed) {
        this.emit('run.close_failed', lease, { lease: l.lease })
        this.input.log(`Could not close the ${this.label(lease)} session for ${l.url}, trying again on every tick: ${(err as Error).message}`)
        this.say(`Claude ${this.label(lease)} session not closed`, l.url ?? l.unit)
      }
      return
    }
    this.emit('lease.released', lease, { lease: l.lease, reason })
    this.input.log(`Closed the ${this.label(lease)} session for ${l.url}: ${reason}`)
    if (tell) this.say(`Claude ${this.label(lease)} closed`, `${l.url}: ${reason}, transcript saved`)
  }

  private broken(reason: string): void {
    if (this.book.runtimeBroken || this.out.some((e) => e.type === 'runtime.broken')) return
    this.out.push(envelope('runtime.broken', this.now, [], { reason }))
    this.input.log(`Stopped all starts: ${reason}. Fix the runtime adapter, then run: landing-crew repair-runtime`)
    this.say('landing-crew stopped starting sessions', reason)
  }

  private working(): number {
    return [...this.book.open.values()].filter((l) => !idleSince(l) && !waitsForInput(l)).length
  }

  async startNewRuns(): Promise<void> {
    const runtime = this.input.runtime
    const verdict = new Map(this.input.verdicts.map((v) => [v.intent_id, v]))
    const acting = this.input.intents.filter((i) => verdict.get(i.id)?.level === 'auto')
    const busy = busyBranches(this.input.events)
    const units = new Map<string, Intent[]>()
    for (const i of acting) units.set(i.unit, [...(units.get(i.unit) ?? []), i])

    const openLeases = new Map([...this.book.open.values()].map((l) => [l.started.unit, l.started]))
    for (const unit of this.book.blocked.keys()) {
      const intents = units.get(unit) ?? []
      const open = openLeases.get(unit)
      const held = open ? this.heldBy(open, intents) !== null : intents.some((i) => i.refs.some((r) => busy.has(r)))
      if (!held) this.out.push(envelope('intent.unblocked', this.now, [], { unit }))
    }
    if (!runtime || this.book.runtimeBroken) return

    const startedRepos = new Set<string>()
    let running = this.working()
    const today = utcDay(this.now)
    const counts = this.book.runsByDay.get(today) ?? new Map<string, number>()

    for (const [unit, intents] of units) {
      const open = openLeases.get(unit)
      if (open) {
        this.waitForSession(open, intents)
        continue
      }
      const busyRef = intents.flatMap((i) => i.refs).find((r) => busy.has(r))
      if (busyRef) {
        this.blocked(unit, intents[0]!.url ?? unit, busy.get(busyRef)!)
        continue
      }
      const usable: Intent[] = []
      for (const intent of intents) {
        const limit = this.c.steps[intent.kind]?.autonomy?.dailyLimit
        const used = counts.get(`${intent.kind}|${targetOf(intent)}`) ?? 0
        if (limit !== undefined && used >= limit) {
          this.out.push(intentSkipped(intent, `it reached ${limit} runs today`, this.now))
          this.input.log(`Skipped ${intent.kind} for ${intent.url}: it reached ${limit} runs today`)
          this.say(`Claude skipped ${intent.kind}`, `${intent.url}: it reached ${limit} runs today`)
          continue
        }
        if (!runOf(intent.kind, this.c)) {
          this.input.log(`No skill command for the intent kind ${intent.kind}, so ${intent.url ?? unit} waits`)
          continue
        }
        usable.push(intent)
      }
      // The spec names one URL, so an intent on another change of the unit stays pending for a later run.
      for (const url of this.oldestFirst(usable)) {
        const sameUrl = usable.filter((i) => targetOf(i) === url)
        const kinds = chain([...new Set(sameUrl.map((i) => i.kind))], this.c)
        const chosen = sameUrl.filter((i) => kinds.includes(i.kind))
        const repo = chosen[0]!.repo
        if (running >= this.c.maxRunning) return
        // Skills fetch into the clone while they set up their worktree, and parallel fetches collide.
        if (repo && startedRepos.has(repo)) continue
        const lease = uuid()
        // A bare session gets only its slash command, so its agent is not asked for a report.
        const reportPath = this.c.reportDir && !(kinds.length === 1 && this.c.steps[kinds[0]!]?.session === 'bare')
          ? join(this.c.reportDir, `${lease}.json`) : null
        const command = specFor(kinds, url, this.c, chosen)
        const spec = reportPath ? `${command}\n\n${reportRequest(reportPath)}` : command
        let handle: string
        try {
          handle = (await runtime.start({ spec, workdir: this.c.workdir, title: `${kinds.at(-1)} ${url}`, ...(reportPath ? { report_path: reportPath } : {}) })).handle
        } catch (err) {
          if (err instanceof AdapterError && err.kind === 'invalid') {
            this.broken(`the start for ${url} gave no handle: ${err.message}`)
            return
          }
          this.input.log(`Start failed for ${url}, it stays ready: ${(err as Error).message}`)
          if (err instanceof AdapterError && err.kind === 'unavailable') return
          continue
        }
        const deferred = [...new Set(this.input.intents.filter((i) => i.unit === unit && !chosen.includes(i)).flatMap((i) => i.signals))]
        const payload: RunStarted = {
          lease, unit, kinds, intents: chosen.map((i) => i.id), signals: chosen.flatMap((i) => i.signals),
          repo, url, reason: chosen.map((i) => i.reason).filter(Boolean).join('; '), spec,
          skills: Object.fromEntries(kinds.map((k) => [k, runOf(k, this.c)])), handle, runtime: this.c.runtimeName,
          label: kinds.map((k) => chosen.find((i) => i.kind === k)?.label ?? k).join(' + '),
          ...(deferred.length ? { deferred } : {})
        }
        this.out.push(envelope('run.started', this.now, [...new Set([...chosen.flatMap((i) => i.refs), `lease:${lease}`])], payload))
        this.input.log(`Started ${kinds.join(', ')} for ${url}`)
        const tell = chosen.some((i) => kindNotifies(i.kind, 'started', this.c))
        if (tell) this.say(`Claude ${kinds.at(-1)} started`, url)
        running += 1
        if (repo) startedRepos.add(repo)
        break
      }
    }
  }

  /** The URLs of the intents: a URL with no run first, then by the start of its last run. */
  private oldestFirst(intents: Intent[]): string[] {
    const last = (url: string) => this.book.lastRunAt.get(url) ?? 0
    return [...new Set(intents.map(targetOf))].sort((a, b) => last(a) - last(b))
  }

  /** Why the open run holds back the intents on the other URLs of its unit, or null when it holds none back. */
  private heldBy(open: RunStarted, intents: Intent[]): string | null {
    if (this.out.some((e) => e.type === 'lease.released' && (e.payload as { lease: string }).lease === open.lease)) return null
    const url = targetOf(open)
    const others = [...new Set(intents.filter((i) => runOf(i.kind, this.c)).map(targetOf))].filter((u) => u !== url)
    return others.length ? `${others.join(' and ')} ${others.length > 1 ? 'wait' : 'waits'} for the open session on ${url}` : null
  }

  private waitForSession(open: RunStarted, intents: Intent[]): void {
    const reason = this.heldBy(open, intents)
    if (!reason || this.book.blocked.get(open.unit)?.reason === reason) return
    this.out.push(envelope('intent.blocked', this.now, [], { unit: open.unit, reason, lease: open.lease }))
    this.input.log(`Waiting to run: ${reason}`)
  }

  private blocked(unit: string, url: string, reason: string): void {
    const b = this.book.blocked.get(unit)
    if (!b) {
      this.out.push(envelope('intent.blocked', this.now, [], { unit, reason }))
      return
    }
    if (!b.notified && ms(this.now) - ms(b.since) >= minutes(this.c.blockedNotifyMin)) {
      this.out.push(envelope('intent.blocked_notified', this.now, [], { unit }))
      this.input.log(`Waiting to run on ${url}: ${reason}`)
      this.say('Claude waits for you', `${url}: ${reason}`)
    }
  }
}
