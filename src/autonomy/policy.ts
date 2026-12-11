// Blast classes, the trust ledger and precedent: what decides how far the tool may act alone.
import { ms, minutes, type Envelope, type Instant, type Intent, type RunFinished, type RunStarted, type VerdictLevel, type ActionRule, type Step } from '../core/index.ts'

export interface AutonomyPolicy {
  /** Each step gives the class and start level of its kind, and its run is the third part of a trust key. */
  steps: Record<string, Step>
  promoteAfter: number
  precedentDays: number
  decisionExpiryMin: number
  actionRules: ActionRule[]
  guardTtlSec: number
  /** The workspace folders whose agents the Guard covers. */
  guardScope: string[]
}

/** From the least to the most autonomy. */
export const LEVELS: VerdictLevel[] = ['propose', 'act_and_report', 'act']

/** The highest level of a class: 1 acts silently, 2 and 3 act and report, 4 to 7 propose. */
export function capFor(cls: number): VerdictLevel {
  return cls <= 1 ? 'act' : cls <= 3 ? 'act_and_report' : 'propose'
}

const lower = (a: VerdictLevel, b: VerdictLevel): VerdictLevel => (LEVELS.indexOf(a) <= LEVELS.indexOf(b) ? a : b)
const up = (l: VerdictLevel, cap: VerdictLevel): VerdictLevel => lower(LEVELS[Math.min(LEVELS.indexOf(l) + 1, 2)]!, cap)
const down = (l: VerdictLevel): VerdictLevel => LEVELS[Math.max(LEVELS.indexOf(l) - 1, 0)]!

/** The class of an intent: the class of `autonomy.raise` when it holds, else the class of its step. */
export function classOf(intent: Intent, policy: AutonomyPolicy): number | undefined {
  const autonomy = policy.steps[intent.kind]?.autonomy
  if (intent.facts?.raised && autonomy?.raise) return autonomy.raise.class
  return autonomy?.class
}

export const trustKey = (kind: string, repo: string | null, skill: string): string => `${kind}|${repo ?? '-'}|${skill}`

/** The skill of a kind in a trust key: the run of its step. */
export const skillOf = (kind: string, policy: AutonomyPolicy): string => policy.steps[kind]?.run ?? ''

export function startLevel(kind: string, cls: number, policy: AutonomyPolicy): VerdictLevel {
  const configured = policy.steps[kind]?.autonomy?.start
  const level = LEVELS.includes(configured as VerdictLevel) ? (configured as VerdictLevel) : 'propose'
  return lower(level, capFor(cls))
}

/**
 * The trust level of each (kind, repository, skill), from the run outcomes in order.
 * promoteAfter clean outcomes in a row move it up one level, up to the class cap.
 * One failed outcome above class 2 moves it down one level.
 */
export function trustLedger(events: Envelope[], policy: AutonomyPolicy): Map<string, VerdictLevel> {
  const started = new Map<string, RunStarted>()
  const ledger = new Map<string, { level: VerdictLevel; streak: number }>()
  for (const e of events) {
    if (e.type === 'run.started') {
      const p = e.payload as RunStarted
      started.set(p.lease, p)
      continue
    }
    if (e.type !== 'run.finished') continue
    const p = e.payload as RunFinished
    const run = started.get(p.lease)
    if (!run) continue
    for (const kind of run.kinds) {
      const cls = policy.steps[kind]?.autonomy?.class
      if (cls === undefined) continue
      const key = trustKey(kind, run.repo, run.skills[kind] ?? '')
      const entry = ledger.get(key) ?? { level: startLevel(kind, cls, policy), streak: 0 }
      if (p.outcome === 'succeeded') {
        entry.streak += 1
        if (entry.streak >= policy.promoteAfter) {
          entry.level = up(entry.level, capFor(cls))
          entry.streak = 0
        }
      } else {
        entry.streak = 0
        if (cls > 2) entry.level = down(entry.level)
      }
      ledger.set(key, entry)
    }
  }
  return new Map([...ledger].map(([k, v]) => [k, v.level]))
}

export interface Precedent {
  decision: string
  at: Instant
}

/** The latest "run" answer for the same kind and repository, within precedentDays. Never for class 5 to 7. */
export function findPrecedent(kind: string, repo: string | null, cls: number, answers: { kind: string; repo: string | null; option: string; at: Instant; decision: string }[],
  now: Instant, policy: AutonomyPolicy): Precedent | null {
  if (cls >= 5) return null
  const match = answers.filter((a) => a.kind === kind && a.repo === repo && a.option === 'run'
    && ms(now) - ms(a.at) <= minutes(policy.precedentDays * 1440)).at(-1)
  return match ? { decision: match.decision, at: match.at } : null
}

/** A tool call of class 4 or more stops for a decision. */
export const verdictForClass = (cls: number): 'allow' | 'ask' => (cls >= 4 ? 'ask' : 'allow')
