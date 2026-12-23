// The waits of the units, folded from the event log. Dispatch and Delivery read the same waits.
import type { Envelope, Instant } from './types.ts'

/** Work of a unit that cannot start: it waits for the open runs in `leases`, or for your own work when that is empty. */
export interface Wait {
  reason: string
  since: Instant
  leases: string[]
  /** The URL that your own work holds back. An older event has none. */
  url: string | null
  notified: boolean
}

export function foldWait(waits: Map<string, Wait>, e: Envelope): void {
  const p = e.payload as { unit?: string; lease?: string; leases?: string[]; reason?: string; since?: Instant; url?: string }
  const unit = String(p.unit)
  switch (e.type) {
    case 'intent.blocked':
      // An older event names its one run in `lease`.
      waits.set(unit, { reason: p.reason ?? '', since: p.since ?? e.at, leases: p.leases ?? (p.lease ? [p.lease] : []), url: p.url ?? null, notified: false })
      break
    case 'intent.blocked_notified': { const w = waits.get(unit); if (w) w.notified = true; break }
    case 'intent.unblocked': waits.delete(unit); break
    case 'lease.released':
      for (const [id, w] of waits) {
        if (!w.leases.includes(String(p.lease))) continue
        w.leases = w.leases.filter((l) => l !== p.lease)
        if (!w.leases.length) waits.delete(id)
      }
      break
  }
}
