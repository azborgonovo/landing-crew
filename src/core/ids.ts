import { createHash, randomUUID } from 'node:crypto'
import type { Envelope, Instant, Intent, Ref } from './types.ts'

export const uuid = (): string => randomUUID()

/** A UUID-shaped id that is the same for the same parts, so a planned thing keeps its id. */
export function stableId(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

export const toInstant = (ms: number): Instant => new Date(ms).toISOString()
export const ms = (at: Instant): number => Date.parse(at)
export const minutes = (n: number): number => n * 60_000

export const maxTime = (times: Instant[]): Instant | null =>
  times.length ? times.reduce((a, b) => (ms(b) > ms(a) ? b : a)) : null

/** The UTC day of a time, such as `2026-12-07`. Daily limits and digests count in UTC days. */
export const utcDay = (at: Instant): string => at.slice(0, 10)

export function envelope<P>(type: string, at: Instant, refs: Ref[], payload: P, id: string = uuid()): Envelope<P> {
  return { id, type, at, refs, payload }
}

/** A notification for the person. The Notify adapter shows the ones that a tick appends. */
export const notice = (at: Instant, title: string, text: string, refs: Ref[] = []): Envelope<{ title: string; text: string }> =>
  envelope('notice.requested', at, refs, { title, text }, stableId('notice', title, text, at))

export const intentSkipped = (intent: Intent, reason: string, at: Instant): Envelope =>
  envelope('intent.skipped', at, intent.refs, { unit: intent.unit, kind: intent.kind, signals: intent.signals, reason }, stableId('skipped', intent.id))
