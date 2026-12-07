// Runs each input adapter, checks its answer against the port contract, marks the signals that
// the tool's own runs caused, drops duplicates, and turns the rest into signal.received events.
import { checkPoll, envelope, ms, minutes, type Envelope, type Instant, type Signal, type SignalReceived } from '../core/index.ts'
import type { InputPort, PollAnswer } from '../ports/index.ts'

/** A signal from the tool's own account on a target that a run held this recently counts as caused by that run. */
const CAUSED_BY_WINDOW_MIN = 30
/** The actor that an adapter reports for the account that the tool acts as. */
export const SELF_ACTOR = 'self'

export interface IntakeInput {
  ports: InputPort[]
  events: Envelope[]
  now: Instant
  cursors: Record<string, unknown>
  log: (line: string) => void
}

export interface IntakeResult {
  events: Envelope<SignalReceived>[]
  cursors: Record<string, unknown>
}

interface LeaseWindow { lease: string; refs: Set<string>; from: number; until: number }

function leaseWindows(events: Envelope[]): LeaseWindow[] {
  const windows = new Map<string, LeaseWindow>()
  for (const e of events) {
    const p = e.payload as { lease?: string }
    if (e.type === 'run.started' && p.lease) {
      windows.set(p.lease, { lease: p.lease, refs: new Set(e.refs), from: ms(e.at), until: Infinity })
    } else if (e.type === 'lease.released' && p.lease) {
      const w = windows.get(p.lease)
      if (w) w.until = ms(e.at) + minutes(CAUSED_BY_WINDOW_MIN)
    }
  }
  return [...windows.values()]
}

/** The lease whose run most likely caused the signal, or undefined. */
export function causedBy(signal: Signal, windows: LeaseWindow[]): string | undefined {
  if (signal.actor !== SELF_ACTOR) return undefined
  const at = ms(signal.at)
  return windows.find((w) => at >= w.from && at <= w.until && signal.refs.some((r) => w.refs.has(r)))?.lease
}

export async function intake(input: IntakeInput): Promise<IntakeResult> {
  const known = new Set<string>()
  for (const e of input.events) {
    if (e.type === 'signal.received') known.add((e.payload as SignalReceived).signal.id)
  }
  const windows = leaseWindows(input.events)
  const cursors = { ...input.cursors }
  const out: Envelope<SignalReceived>[] = []

  const answers = await Promise.allSettled(input.ports.map((port) => port.poll(input.cursors[port.name])))
  answers.forEach((answer, i) => {
    const port = input.ports[i]!
    if (answer.status === 'rejected') {
      input.log(`Skipped the ${port.name} adapter for this tick: ${(answer.reason as Error).message}`)
      return
    }
    const problems = checkPoll(answer.value)
    if (problems.length) {
      input.log(`Refused the answer of the ${port.name} adapter, kept its cursor: ${problems.slice(0, 5).join('; ')}`)
      return
    }
    const poll = answer.value as PollAnswer
    const baseline = !(port.name in input.cursors)
    for (const signal of poll.signals) {
      if (known.has(signal.id)) continue
      known.add(signal.id)
      const caused = causedBy(signal, windows)
      const payload: SignalReceived = { signal, baseline, ...(caused ? { caused_by: caused } : {}) }
      out.push(envelope('signal.received', input.now, signal.refs, payload))
    }
    if (baseline && poll.signals.length) {
      input.log(`First run of the ${port.name} adapter: recorded ${poll.signals.length} signals as the baseline`)
    }
    cursors[port.name] = poll.cursor
  })
  return { events: out, cursors }
}
