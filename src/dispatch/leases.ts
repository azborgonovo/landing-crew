// The lease records, folded from the event log: one open lease per unit at most.
import { maxTime, ms, utcDay, type Envelope, type Instant, type RunFinished, type RunNeedsInput, type RunReport, type RunStarted, type RunView } from '../core/index.ts'

export interface Lease {
  started: RunStarted
  startedAt: Instant
  needsInput: { id: string; at: Instant; text: string; summary: string | null; report: RunReport | null }[]
  finished: { outcome: string; evidence: string; summary: string | null; at: Instant; review: boolean; report: RunReport | null } | null
  /** When you marked a finished run of a review kind complete. */
  completedAt: Instant | null
  /** The last time the run was seen at work after it finished or asked. */
  resumedAt: Instant | null
  unknownSince: Instant | null
  notified: Set<string>
  stopRequested: boolean
  /** You asked to close the finished run. Work after that drops the request. */
  closeRequested: boolean
  closeFailed: boolean
}

export interface LeaseBook {
  open: Map<string, Lease>
  /** UTC day → `kind|change` → runs started that day. */
  runsByDay: Map<string, Map<string, number>>
  /** The URL of a run, or its unit → the start of the last run on it, in milliseconds. */
  lastRunAt: Map<string, number>
  /** The units that wait: for their open run, or else for your own work on the branch. */
  blocked: Map<string, { since: Instant; notified: boolean; reason: string }>
  runtimeBroken: string | null
}

/** What an intent or a run works on: its URL, or its unit when it has none. */
export const targetOf = (x: { url: string | null; unit: string }): string => x.url ?? x.unit

export function readLeases(events: Envelope[]): LeaseBook {
  const book: LeaseBook = { open: new Map(), runsByDay: new Map(), lastRunAt: new Map(), blocked: new Map(), runtimeBroken: null }
  for (const e of events) {
    const p = e.payload as Record<string, unknown>
    const lease = book.open.get(String(p.lease))
    switch (e.type) {
      case 'run.started': {
        const started = p as unknown as RunStarted
        book.open.set(started.lease, {
          started, startedAt: e.at, needsInput: [], finished: null, completedAt: null, resumedAt: null,
          unknownSince: null, notified: new Set(), stopRequested: false, closeRequested: false, closeFailed: false
        })
        const day = utcDay(e.at)
        const counts = book.runsByDay.get(day) ?? new Map<string, number>()
        for (const kind of started.kinds) {
          const key = `${kind}|${targetOf(started)}`
          counts.set(key, (counts.get(key) ?? 0) + 1)
        }
        book.runsByDay.set(day, counts)
        book.lastRunAt.set(targetOf(started), ms(e.at))
        book.blocked.delete(started.unit)
        break
      }
      case 'run.needs_input': {
        const n = p as unknown as RunNeedsInput
        lease?.needsInput.push({ id: n.question_id, at: e.at, text: n.text, summary: n.summary ?? null, report: n.report ?? null })
        break
      }
      case 'run.finished': {
        const f = p as unknown as RunFinished
        if (lease) lease.finished = { outcome: f.outcome, evidence: f.evidence, summary: f.summary ?? f.report?.summary ?? null, at: e.at, review: f.review === true, report: f.report ?? null }
        break
      }
      case 'run.resumed': if (lease) { lease.resumedAt = e.at; lease.closeRequested = false; lease.notified.delete('timeout') } break
      case 'run.completed': if (lease) lease.completedAt = e.at; break
      case 'run.unknown': if (lease) lease.unknownSince = e.at; break
      case 'run.known': if (lease) { lease.unknownSince = null; lease.notified.delete('unknown') } break
      case 'run.notified': lease?.notified.add(String(p.what)); break
      case 'run.stop_requested': if (lease) lease.stopRequested = true; break
      case 'run.close_requested': if (lease) lease.closeRequested = true; break
      case 'run.close_failed': if (lease) lease.closeFailed = true; break
      case 'lease.released':
        book.open.delete(String(p.lease))
        if (lease) book.blocked.delete(lease.started.unit)
        break
      case 'intent.blocked': book.blocked.set(String(p.unit), { since: e.at, notified: false, reason: String(p.reason ?? '') }); break
      case 'intent.blocked_notified': { const b = book.blocked.get(String(p.unit)); if (b) b.notified = true; break }
      case 'intent.unblocked': book.blocked.delete(String(p.unit)); break
      case 'runtime.broken': book.runtimeBroken = String(p.reason); break
      case 'runtime.repaired': book.runtimeBroken = null; break
    }
  }
  return book
}

/** The time since which the run has had no activity: its finish, its last question, or its last resume. */
export function idleSince(lease: Lease): Instant | null {
  const last = maxTime([lease.finished?.at, lease.needsInput.at(-1)?.at].filter((t): t is Instant => !!t))
  if (!last) return null
  return lease.resumedAt && ms(lease.resumedAt) > ms(last) ? null : last
}

/** The time since which a finished run has rested: its last activity, or when you marked it complete if that came later. */
export function restingSince(lease: Lease): Instant | null {
  const idle = idleSince(lease)
  return idle && lease.completedAt ? maxTime([idle, lease.completedAt]) : idle
}

/** A finished run of a review kind that you did not mark complete yet. */
export function waitsForReview(lease: Lease): boolean {
  return !!lease.finished?.review && lease.finished.outcome === 'succeeded' && !lease.completedAt
}

export function waitsForInput(lease: Lease): boolean {
  const asked = lease.needsInput.at(-1)
  if (!asked) return false
  if (lease.resumedAt && ms(lease.resumedAt) > ms(asked.at)) return false
  return !lease.finished || ms(asked.at) > ms(lease.finished.at)
}

export function runViews(events: Envelope[]): RunView[] {
  const book = readLeases(events)
  return [...book.open.values()].map((l) => {
    const idle = idleSince(l)
    const waiting = waitsForInput(l)
    const status: RunView['status'] = l.unknownSince ? 'unknown'
      : waiting ? 'needs_input'
      : l.finished && idle ? (l.finished.outcome !== 'succeeded' ? 'failed' : waitsForReview(l) ? 'review' : 'finished')
      : 'working'
    const asked = waiting ? l.needsInput.at(-1)! : null
    const report = asked ? asked.report : l.finished && idle ? l.finished.report : null
    return {
      lease: l.started.lease, unit: l.started.unit, kinds: l.started.kinds, label: l.started.label ?? l.started.kinds.join(' + '),
      url: l.started.url, reason: l.started.reason,
      spec: l.started.spec, handle: l.started.handle, runtime: l.started.runtime, started_at: l.startedAt,
      status, status_since: l.unknownSince ?? (status === 'finished' ? restingSince(l) : idle) ?? l.resumedAt ?? l.startedAt, outcome: l.finished?.outcome ?? null,
      question: asked?.text ?? null,
      summary: asked ? asked.summary : l.finished && idle ? l.finished.summary : null,
      evidence: report?.evidence ?? []
    }
  })
}
