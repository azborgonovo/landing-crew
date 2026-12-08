// Takes leases, maps intents to skill commands, starts runs through the AgentRuntime port, and
// follows each open run until it closes.
import {
  AdapterError, envelope, minutes, ms, notice, stableId, uuid,
  type DecisionCard, type Envelope, type Instant, type Intent, type RunStarted, type SignalReceived, type Verdict
} from '../core/index.ts'
import type { RunPoll, RuntimePort } from '../ports/index.ts'
import { idleSince, readLeases, waitsForInput, type Lease, type LeaseBook } from './leases.ts'

export interface DispatchConfig {
  skills: Record<string, string>
  bareCommandKinds: string[]
  unchainableKinds: string[]
  maxRunning: number
  closeAfterIdleMin: number
  keepOpenKinds: string[]
  releaseLockAfterMin: number
  jobTimeoutMin: number
  dailyLimits: Record<string, number>
  blockedNotifyMin: number
  workdir: string
  runtimeName: string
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

/** The order of the steps that share one session: a rebase first, because it starts a new pipeline. */
const CHAIN_ORDER = ['rebase', 'fix-ci', 'address-comments']

const fill = (command: string, url: string): string => command.split('{url}').join(url)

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

interface Answers { card: DecisionCard; option: string }

function runAnswers(events: Envelope[]): Answers[] {
  const cards = new Map<string, DecisionCard>()
  const out: Answers[] = []
  const done = new Set<string>()
  for (const e of events) {
    const p = e.payload as Record<string, unknown>
    if (e.type === 'decision.opened') {
      const card = p.card as DecisionCard
      if (card.source === 'run') cards.set(card.id, card)
    } else if ((e.type === 'decision.answered' || e.type === 'decision.defaulted') && !done.has(String(p.id))) {
      done.add(String(p.id))
      const card = cards.get(String(p.id))
      if (card) out.push({ card, option: String(p.option) })
    }
  }
  return out
}

export function chain(kinds: string[], config: DispatchConfig): string[] {
  const alone = (k: string) => config.unchainableKinds.includes(k) || config.bareCommandKinds.includes(k)
  const ordered = [...kinds].sort((a, b) => {
    const ia = CHAIN_ORDER.indexOf(a), ib = CHAIN_ORDER.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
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

export function specFor(kinds: string[], url: string, config: DispatchConfig): string {
  const commands = kinds.map((k) => fill(config.skills[k]!, url))
  return commands.length === 1 ? commands[0]! : `Run \`${commands.join('`, then run `')}\`.`
}

export async function dispatch(input: DispatchInput): Promise<Envelope[]> {
  const out: Envelope[] = []
  const book = readLeases(input.events)
  const run = new Runs(input, book, out)
  await run.followOpenRuns()
  await run.sweepStrays()
  if (!input.followOnly) await run.startNewRuns()
  return out
}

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

  private once(l: Lease, what: string, title: string, text: string): void {
    if (l.notified.has(what)) return
    this.emit('run.notified', l, { lease: l.started.lease, what })
    this.say(title, text)
  }

  async followOpenRuns(): Promise<void> {
    const runtime = this.input.runtime
    if (!runtime) return
    for (const lease of this.book.open.values()) {
      await this.sendAnswers(lease, runtime)
      if (lease.stopRequested) {
        await this.close(lease, 'you stopped it')
        continue
      }
      let poll: RunPoll
      try {
        poll = await runtime.poll(lease.started.handle)
      } catch (err) {
        if (err instanceof AdapterError && err.kind === 'invalid') this.broken(`the runtime answered in an unknown shape: ${err.message}`)
        poll = { state: 'unknown' }
      }
      await this.follow(lease, poll, runtime)
    }
  }

  private async sendAnswers(lease: Lease, runtime: RuntimePort): Promise<void> {
    for (const a of runAnswers(this.input.events)) {
      if (a.card.lease !== lease.started.lease || lease.repliesSent.has(a.card.question_id!)) continue
      try {
        await runtime.send(lease.started.handle, a.option, a.card.question_id)
        this.emit('run.reply_sent', lease, { lease: lease.started.lease, question_id: a.card.question_id, text: a.option })
      } catch (err) {
        this.input.log(`Could not send the answer to ${lease.started.url}: ${(err as Error).message}`)
      }
    }
  }

  private async follow(lease: Lease, poll: RunPoll, runtime: RuntimePort): Promise<void> {
    const l = lease.started
    const what = `${this.label(lease)} session for ${l.url ?? l.unit}`
    if (poll.state === 'unknown') {
      if (!lease.unknownSince) {
        this.emit('run.unknown', lease, { lease: l.lease })
        this.input.log(`Could not read the state of the ${what}, trying again on the next tick`)
      } else if (ms(this.now) - ms(lease.unknownSince) > minutes(this.c.jobTimeoutMin)) {
        this.once(lease, 'unknown', `Claude ${this.label(lease)} session unknown`, `${l.url}: the runtime gave no state for ${this.c.jobTimeoutMin} min`)
      }
      return
    }
    if (lease.unknownSince) this.emit('run.known', lease, { lease: l.lease })

    if (poll.state === 'stopped') {
      this.emit('run.stopped', lease, { lease: l.lease })
      this.emit('lease.released', lease, { lease: l.lease, reason: 'the session was closed' })
      this.input.log(`The ${what} was closed`)
      return
    }

    if (poll.state === 'lost') {
      await this.close(lease, 'the runtime lost it, so nobody can answer it', true)
      return
    }

    if (poll.state === 'working') {
      if (idleSince(lease)) this.emit('run.resumed', lease, { lease: l.lease })
      if (ms(this.now) - ms(lease.startedAt) > minutes(this.c.jobTimeoutMin)) {
        this.once(lease, 'timeout', `Claude ${this.label(lease)} still running`, l.url ?? l.unit)
      }
      return
    }

    if (poll.state === 'needs_input') {
      const q = poll.question ?? { id: 'waiting', text: 'a tool waits for you', message: null }
      const known = lease.needsInput.some((n) => n.id === q.id)
      if (!known) {
        const valid = !!q.message && q.message.options.length >= 2 && q.message.options.length <= 3
        this.out.push(envelope('run.needs_input', this.now, [`lease:${l.lease}`], {
          lease: l.lease, unit: l.unit, url: l.url, question_id: q.id, text: q.text, question: valid ? q.message : null
        }))
        if (q.message && !valid) {
          await this.askForOptions(lease, q.id, runtime)
        } else if (!valid) {
          this.input.log(`The ${what} needs you: ${q.text}`)
          this.say(`Claude ${this.label(lease)} needs you`, l.url ?? l.unit)
        }
        return
      }
      const asked = lease.needsInput.at(-1)!
      if (this.c.releaseLockAfterMin > 0 && ms(this.now) - ms(asked.at) >= minutes(this.c.releaseLockAfterMin)) {
        await this.close(lease, `no activity for ${this.c.releaseLockAfterMin} min`, true)
      }
      return
    }

    // done
    if (!lease.finished) {
      const outcome = poll.outcome ?? 'succeeded'
      this.emit('run.finished', lease, { lease: l.lease, outcome, evidence: poll.evidence ?? '' })
      this.input.log(`The ${what} finished: ${outcome}`)
      if (outcome === 'succeeded') this.say(`Claude ${this.label(lease)} finished`, l.url ?? l.unit)
      else this.say(`Claude ${this.label(lease)} needs you`, `${l.url}: the run failed`)
      return
    }
    if (waitsForInput(lease)) {
      // A finished run that asked a question later is one that waits for you.
      const asked = lease.needsInput.at(-1)!
      if (this.c.releaseLockAfterMin > 0 && ms(this.now) - ms(asked.at) >= minutes(this.c.releaseLockAfterMin)) {
        await this.close(lease, `no activity for ${this.c.releaseLockAfterMin} min`, true)
      }
      return
    }
    const idle = idleSince(lease) ?? lease.finished.at
    const keep = lease.finished.outcome !== 'succeeded' || l.kinds.some((k) => this.c.keepOpenKinds.includes(k))
    if (keep) {
      if (this.c.releaseLockAfterMin > 0 && ms(this.now) - ms(idle) >= minutes(this.c.releaseLockAfterMin)) {
        await this.close(lease, `no activity for ${this.c.releaseLockAfterMin} min`, true)
      }
      return
    }
    if (ms(this.now) - ms(idle) >= minutes(this.c.closeAfterIdleMin)) await this.close(lease, 'finished')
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

  private async askForOptions(lease: Lease, questionId: string, runtime: RuntimePort): Promise<void> {
    const text = 'Ask this question again with 2 or 3 options, and put the default option first.'
    try {
      await runtime.send(lease.started.handle, text, questionId)
      this.emit('run.reply_sent', lease, { lease: lease.started.lease, question_id: questionId, text })
    } catch (err) {
      this.input.log(`Could not ask ${lease.started.url} for options: ${(err as Error).message}`)
    }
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
    const acting = this.input.intents.filter((i) => ['act', 'act_and_report'].includes(verdict.get(i.id)?.level ?? ''))
    const busy = busyBranches(this.input.events)
    const units = new Map<string, Intent[]>()
    for (const i of acting) units.set(i.unit, [...(units.get(i.unit) ?? []), i])

    for (const unit of this.book.blocked.keys()) {
      const stillBusy = (units.get(unit) ?? []).some((i) => i.refs.some((r) => busy.has(r)))
      if (!stillBusy) this.out.push(envelope('intent.unblocked', this.now, [], { unit }))
    }
    if (!runtime || this.book.runtimeBroken) return

    const openUnits = new Set([...this.book.open.values()].map((l) => l.started.unit))
    const startedRepos = new Set<string>()
    let running = this.working()
    const today = this.now.slice(0, 10)
    const counts = this.book.runsByDay.get(today) ?? new Map<string, number>()

    for (const [unit, intents] of units) {
      if (openUnits.has(unit)) continue
      const busyRef = intents.flatMap((i) => i.refs).find((r) => busy.has(r))
      if (busyRef) {
        this.blocked(unit, intents[0]!.url ?? unit, busy.get(busyRef)!)
        continue
      }
      const usable: Intent[] = []
      for (const intent of intents) {
        const limit = this.c.dailyLimits[intent.kind]
        const used = counts.get(`${intent.kind}|${intent.url ?? unit}`) ?? 0
        if (limit !== undefined && used >= limit) {
          this.out.push(envelope('intent.skipped', this.now, intent.refs,
            { unit, kind: intent.kind, signals: intent.signals, reason: `it reached ${limit} runs today` }, stableId('skipped', intent.id)))
          this.input.log(`Skipped ${intent.kind} for ${intent.url}: it reached ${limit} runs today`)
          this.say(`Claude skipped ${intent.kind}`, `${intent.url}: it reached ${limit} runs today`)
          continue
        }
        if (!this.c.skills[intent.kind]) {
          this.input.log(`No skill command for the intent kind ${intent.kind}, so ${intent.url ?? unit} waits`)
          continue
        }
        usable.push(intent)
      }
      const kinds = chain([...new Set(usable.map((i) => i.kind))], this.c)
      if (!kinds.length) continue
      const chosen = usable.filter((i) => kinds.includes(i.kind))
      const repo = chosen[0]!.repo
      if (running >= this.c.maxRunning) break
      // Skills fetch into the clone while they set up their worktree, and parallel fetches collide.
      if (repo && startedRepos.has(repo)) continue
      const url = chosen[0]!.url ?? unit
      const mode = kinds.some((k) => this.c.bareCommandKinds.includes(k)) ? 'bare' : 'worker'
      const spec = specFor(kinds, url, this.c)
      const report = chosen.some((i) => verdict.get(i.id)?.level === 'act_and_report')
      let handle: string
      try {
        handle = (await runtime.start({
          spec, workdir: this.c.workdir, mode, title: `${kinds.at(-1)} ${url}`, keep_open: true
        })).handle
      } catch (err) {
        if (err instanceof AdapterError && err.kind === 'invalid') {
          this.broken(`the start for ${url} gave no handle: ${err.message}`)
          return
        }
        this.input.log(`Start failed for ${url}, it stays ready: ${(err as Error).message}`)
        if (err instanceof AdapterError && err.kind === 'unavailable') return
        continue
      }
      const lease = uuid()
      const payload: RunStarted & { report: boolean } = {
        lease, unit, kinds, intents: chosen.map((i) => i.id), signals: chosen.flatMap((i) => i.signals),
        repo, url, reason: chosen.map((i) => i.reason).filter(Boolean).join('; '), spec,
        skills: Object.fromEntries(kinds.map((k) => [k, this.c.skills[k]!])), handle, runtime: this.c.runtimeName, mode, report
      }
      this.out.push(envelope('run.started', this.now, [...new Set([...chosen.flatMap((i) => i.refs), `lease:${lease}`])], payload))
      this.input.log(`Started ${kinds.join(', ')} for ${url}`)
      if (report) this.say(`Claude ${kinds.at(-1)} started`, url)
      running += 1
      if (repo) startedRepos.add(repo)
    }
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
