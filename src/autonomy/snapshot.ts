// The rules snapshot for the Guard: resolved verdicts only, with no class, trust or precedent in it.
import { ms, minutes, type DecisionCard, type Envelope, type Instant } from '../core/index.ts'
import { readDecisions } from './judge.ts'
import { verdictForClass, type AutonomyPolicy } from './policy.ts'

export interface SnapshotRule {
  match: { tool?: string; args_pattern?: string; path_pattern?: string; call?: string }
  verdict: 'allow' | 'ask' | 'deny'
  reason: string
}

export interface Snapshot {
  version: 1
  generated_at: Instant
  ttl_s: number
  scope: { workspaces: string[] }
  rules: SnapshotRule[]
}

const APPROVE = /^(approve|allow|yes|run|go)$/i
/** An approved tool call stays allowed this long, so the agent can repeat it after the answer. */
const GRANT_MIN = 24 * 60

export function buildSnapshot(events: Envelope[], now: Instant, policy: AutonomyPolicy): Snapshot {
  const d = readDecisions(events)
  const grants: SnapshotRule[] = []
  for (const [id, outcome] of d.outcomes) {
    const card = d.cards.get(id) as (DecisionCard & { guard_call?: string }) | undefined
    const call = card?.source === 'run' ? guardCall(events, card) : undefined
    if (!call || !APPROVE.test(outcome.option) || ms(now) - ms(outcome.at) > minutes(GRANT_MIN)) continue
    grants.push({ match: { call }, verdict: 'allow', reason: `approved in decision ${id}` })
  }
  const rules: SnapshotRule[] = policy.actionRules.map((rule) => ({
    match: {
      tool: rule.tool,
      ...(rule.pattern !== undefined ? { args_pattern: rule.pattern } : {}),
      ...(rule.path !== undefined ? { path_pattern: rule.path } : {})
    },
    verdict: verdictForClass(rule.class),
    reason: rule.reason
  }))
  return {
    version: 1,
    generated_at: now,
    ttl_s: policy.guardTtlSec,
    scope: { workspaces: policy.guardScope },
    rules: [...grants, ...rules, { match: { tool: '.*' }, verdict: 'allow', reason: 'no rule matched' }]
  }
}

function guardCall(events: Envelope[], card: DecisionCard): string | undefined {
  for (const e of events) {
    if (e.type !== 'run.needs_input') continue
    const p = e.payload as { lease: string; question_id: string; question?: { context?: Record<string, unknown> } }
    if (p.lease === card.lease && p.question_id === card.question_id) {
      const call = p.question?.context?.guard_call
      return typeof call === 'string' ? call : undefined
    }
  }
  return undefined
}
