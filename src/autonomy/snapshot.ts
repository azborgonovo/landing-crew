// The rules snapshot for the Guard: resolved verdicts only, with no class, trust or precedent in it.
import { ms, minutes, type Envelope, type Instant } from '../core/index.ts'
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

/** An allowed tool call stays allowed this long, so the agent can repeat it after you allow it. */
const GRANT_MIN = 24 * 60

/** Only you approve a guard call. An agent that runs the approval command is stopped, whatever its rules say. */
const SELF_APPROVAL: SnapshotRule = {
  match: { tool: 'Bash', args_pattern: '\\blanding-crew\\b.*\\b(allow|answer)\\b' },
  verdict: 'deny',
  reason: 'only the developer approves a guard call or answers a decision'
}

export function buildSnapshot(events: Envelope[], now: Instant, policy: AutonomyPolicy): Snapshot {
  const grants: SnapshotRule[] = []
  for (const e of events) {
    if (e.type !== 'guard.allowed' || ms(now) - ms(e.at) > minutes(GRANT_MIN)) continue
    const call = String((e.payload as { call: string }).call)
    grants.push({ match: { call }, verdict: 'allow', reason: `you allowed the call ${call}` })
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
    rules: [SELF_APPROVAL, ...grants, ...rules, { match: { tool: '.*' }, verdict: 'allow', reason: 'no rule matched' }]
  }
}
