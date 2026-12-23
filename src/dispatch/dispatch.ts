// Takes leases, maps intents to skill commands, starts runs through the AgentRuntime port, and
// follows each open run until it closes.
import { join } from 'node:path'
import {
  AdapterError, envelope, intentSkipped, isReport, minutes, ms, notice, quietNow, utcDay, uuid,
  type Envelope, type Instant, type Intent, type QuietHours, type RunStarted, type SignalReceived, type Step, type StepMoment, type Verdict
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
  /** The times when the steps in `steps` of a window do not start. */
  quietHours: QuietHours[]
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

/** An open run of a unit: the URL it works on, whether it takes the whole unit, and whether it closed in this tick. */
interface OpenRun { lease: string; url: string; whole: boolean; released: boolean }

/** A wait of a unit: for open runs, or for your own work on the branch of `url`. */
type Hold = { reason: string } & ({ leases: string[] } | { url: string })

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
  private readonly busy: Map<string, string>
  private readonly startedRepos = new Set<string>()
  private running = 0

  constructor(input: DispatchInput, book: LeaseBook, out: Envelope[]) {
    this.input = input
    this.book = book
    this.out = out
    this.c = input.config
    this.now = input.now
    this.busy = busyBranches(input.events)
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
    const acting = this.input.intents.filter((i) => verdict.get(i.id)?.level === 'auto' && !this.isQuiet(i))
    const units = Map.groupBy(acting, (i) => i.unit)

    const open = new Map<string, OpenRun[]>()
    const released = new Set(this.out.filter((e) => e.type === 'lease.released').map((e) => (e.payload as { lease: string }).lease))
    for (const { started } of this.book.open.values()) {
      open.set(started.unit, [...(open.get(started.unit) ?? []), this.openRun(started, released.has(started.lease))])
    }
    for (const unit of this.book.blocked.keys()) {
      if (this.heldBack(unit, units.get(unit) ?? [], open.get(unit) ?? [])) continue
      this.out.push(envelope('intent.unblocked', this.now, [], { unit }))
      this.book.blocked.delete(unit)
    }
    if (!runtime || this.book.runtimeBroken) return

    this.running = this.working()
    for (const [unit, intents] of units) {
      const runs = open.get(unit) ?? []
      const goOn = await this.startUnit(runtime, unit, intents, runs)
      this.reportHold(unit, this.heldBack(unit, intents, runs))
      if (!goOn) return
    }
  }

  /** Starts a run on each URL of the unit that is free, and adds it to `open`. False when this tick can start no more runs. */
  private async startUnit(runtime: RuntimePort, unit: string, intents: Intent[], open: OpenRun[]): Promise<boolean> {
    // The spec names one URL, so each URL of the unit gets a run of its own.
    for (const url of this.oldestFirst(intents)) {
      const free = intents.filter((i) => targetOf(i) === url && !open.some((r) => this.excludes(r, i)))
      if (free.some((i) => this.ownWork(i) !== undefined)) continue
      const usable = free.filter((i) => this.canRun(i))
      if (!usable.length) continue
      const together = this.chainable(usable)
      const kinds = chain([...new Set(together.map((i) => i.kind))], this.c)
      const chosen = together.filter((i) => kinds.includes(i.kind))
      const repo = chosen[0]!.repo
      if (this.running >= this.c.maxRunning) return false
      // Skills fetch into the clone while they set up their worktree, and parallel fetches collide.
      if (repo && this.startedRepos.has(repo)) continue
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
          return false
        }
        this.input.log(`Start failed for ${url}, it stays ready: ${(err as Error).message}`)
        if (err instanceof AdapterError && err.kind === 'unavailable') return false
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
      this.running += 1
      if (repo) this.startedRepos.add(repo)
      open.push(this.openRun(payload, false))
    }
    return true
  }

  private isQuiet(intent: Intent): boolean {
    return quietNow(this.c.quietHours, intent.repo ?? '', this.now).some((w) => w.steps?.includes(intent.kind))
  }

  /** True when the step of the intent has a command and is below its daily limit. */
  private canRun(intent: Intent): boolean {
    const limit = this.c.steps[intent.kind]?.autonomy?.dailyLimit
    const used = this.book.runsByDay.get(utcDay(this.now))?.get(`${intent.kind}|${targetOf(intent)}`) ?? 0
    if (limit !== undefined && used >= limit) {
      this.out.push(intentSkipped(intent, `it reached ${limit} runs today`, this.now))
      this.input.log(`Skipped ${intent.kind} for ${intent.url}: it reached ${limit} runs today`)
      this.say(`Claude skipped ${intent.kind}`, `${intent.url}: it reached ${limit} runs today`)
      return false
    }
    if (!runOf(intent.kind, this.c)) {
      this.input.log(`No skill command for the intent kind ${intent.kind}, so ${intent.url ?? intent.unit} waits`)
      return false
    }
    return true
  }

  /** A step on a unit with two or more changes does not join a run on one of them, because the others then wait for that run. */
  private chainable(intents: Intent[]): Intent[] {
    const spansChanges = (i: Intent) => this.onWholeUnit(i.kind) && i.refs.filter((r) => r.startsWith('change:')).length > 1
    const onChange = intents.filter((i) => !this.onWholeUnit(i.kind))
    return onChange.length && intents.some(spansChanges) ? onChange : intents
  }

  /** The URLs of the intents: a URL with no run first, then by the start of its last run. */
  private oldestFirst(intents: Intent[]): string[] {
    const last = (url: string) => this.book.lastRunAt.get(url) ?? 0
    return [...new Set(intents.map(targetOf))].sort((a, b) => last(a) - last(b))
  }

  private onWholeUnit(kind: string): boolean {
    return this.c.steps[kind]?.target !== 'change'
  }

  private openRun(run: RunStarted, released: boolean): OpenRun {
    return { lease: run.lease, url: targetOf(run), whole: run.kinds.some((k) => this.onWholeUnit(k)), released }
  }

  /** A URL has one run at a time, and a run on the whole unit runs alone. Runs on two changes do not exclude each other. */
  private excludes(run: OpenRun, intent: Intent): boolean {
    return run.url === targetOf(intent) || run.whole || this.onWholeUnit(intent.kind)
  }

  /** The reason of your own work on the branch of the intent. */
  private ownWork(intent: Intent): string | undefined {
    return intent.refs.map((r) => this.busy.get(r)).find((reason) => reason !== undefined)
  }

  /** Why work of the unit cannot start next to its open runs, or null. More work for an open run waits without a message. */
  private heldBack(unit: string, intents: Intent[], runs: OpenRun[]): Hold | null {
    const open = runs.filter((r) => !r.released)
    // A unit with no work item gives a step on the whole unit the URL of its first change.
    const named = (i: Intent) => open.some((r) => r.url === targetOf(i))
    const others = intents.filter((i) => !named(i) || (this.onWholeUnit(i.kind) && !open.some((r) => r.whole)))
    const free = others.filter((i) => !open.some((r) => this.excludes(r, i)))
    const own = free.filter((i) => this.ownWork(i) !== undefined)
    // The wait that you know about stays while it holds, so two busy branches do not take turns.
    const first = own.find((i) => targetOf(i) === this.book.blocked.get(unit)?.url) ?? own[0]
    if (first) return { url: targetOf(first), reason: this.ownWork(first)! }
    const urls = [...new Set(others.filter((i) => !free.includes(i) && runOf(i.kind, this.c)).map((i) => (named(i) ? `${i.kind} on ${targetOf(i)}` : targetOf(i))))]
    if (!urls.length) return null
    const sessions = `${open.length > 1 ? 'sessions' : 'session'} on ${open.map((r) => r.url).join(' and ')}`
    return { reason: `${urls.join(' and ')} ${urls.length > 1 ? 'wait' : 'waits'} for the open ${sessions}`, leases: open.map((r) => r.lease) }
  }

  /** Records a new wait. Only a wait for your own work notifies you, after `blockedNotifyMin`. */
  private reportHold(unit: string, hold: Hold | null): void {
    if (!hold) return
    const b = this.book.blocked.get(unit)
    if ('leases' in hold) {
      if (b?.reason === hold.reason) return
      this.out.push(envelope('intent.blocked', this.now, [], { unit, ...hold, ...(b?.leases.length ? { since: b.since } : {}) }))
      this.input.log(`Waiting to run: ${hold.reason}`)
      return
    }
    if (!b || b.leases.length || (b.url !== null && b.url !== hold.url)) {
      this.out.push(envelope('intent.blocked', this.now, [], { unit, ...hold }))
    } else if (!b.notified && ms(this.now) - ms(b.since) >= minutes(this.c.blockedNotifyMin)) {
      this.out.push(envelope('intent.blocked_notified', this.now, [], { unit }))
      this.input.log(`Waiting to run on ${hold.url}: ${hold.reason}`)
      this.say('Claude waits for you', `${hold.url}: ${hold.reason}`)
    }
  }
}
