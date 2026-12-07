// Blast classes, the trust ledger and precedent: what decides how far the tool may act alone.
import { ms, minutes, type Envelope, type Instant, type Intent, type RunFinished, type RunStarted, type VerdictLevel } from '../core/index.ts'

export interface ActionRule {
  tool: string
  pattern?: string
  path?: string
  class: number
  reason: string
}

export interface AutonomyPolicy {
  classes: Record<string, number>
  startLevels: Record<string, string>
  promoteAfter: number
  precedentDays: number
  decisionExpiryMin: number
  actionRules: ActionRule[]
  /** The skill command of each kind, the third part of a trust key. */
  skills: Record<string, string>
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

/** The class of an intent. A rebase of a branch that other people push to rewrites shared history. */
export function classOf(intent: Intent, policy: AutonomyPolicy): number | undefined {
  if (intent.kind === 'rebase' && intent.facts?.shared_branch) return 4
  return policy.classes[intent.kind]
}

export const trustKey = (kind: string, repo: string | null, skill: string): string => `${kind}|${repo ?? '-'}|${skill}`

export function startLevel(kind: string, cls: number, policy: AutonomyPolicy): VerdictLevel {
  const configured = policy.startLevels[kind]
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
      const cls = policy.classes[kind]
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

export type ActionVerdict = 'allow' | 'ask' | 'deny'

export interface Action {
  tool: string
  command?: string
  path?: string
}

/** The class of one tool call, from the first action rule that matches it. Unmatched calls are class 1. */
export function classifyAction(action: Action, policy: AutonomyPolicy): { cls: number; reason: string } {
  for (const rule of policy.actionRules) {
    if (!new RegExp(`^(${rule.tool})$`).test(action.tool)) continue
    if (rule.pattern !== undefined && !new RegExp(rule.pattern).test(action.command ?? '')) continue
    if (rule.path !== undefined && !new RegExp(rule.path).test(action.path ?? '')) continue
    return { cls: rule.class, reason: rule.reason }
  }
  return { cls: 1, reason: 'local action' }
}

/** A tool call of class 4 or more stops for a decision. */
export const verdictForClass = (cls: number): ActionVerdict => (cls >= 4 ? 'ask' : 'allow')

export function judgeAction(action: Action, policy: AutonomyPolicy): ActionVerdict {
  return verdictForClass(classifyAction(action, policy).cls)
}
