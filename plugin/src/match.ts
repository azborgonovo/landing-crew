// Matches one tool call against the rules snapshot that the engine writes. The first matching rule
// wins. This file holds no classes, trust or precedent: the engine resolves those into the rules.

export interface SnapshotRule {
  match: { tool?: string; args_pattern?: string; path_pattern?: string; call?: string }
  verdict: 'allow' | 'ask' | 'deny'
  reason: string
}

export interface Snapshot {
  version: number
  generated_at: string
  ttl_s: number
  scope?: { workspaces?: string[] }
  rules: SnapshotRule[]
}

export interface ToolCall {
  tool: string
  command: string
  path: string
  /** A short hash of the tool and its input, so an approval can name one exact call. */
  call: string
}

export function matchSnapshot(snapshot: Snapshot, call: ToolCall): { verdict: SnapshotRule['verdict']; reason: string } {
  for (const rule of snapshot.rules) {
    const m = rule.match
    if (m.call !== undefined && m.call !== call.call) continue
    if (m.tool !== undefined && !new RegExp(`^(${m.tool})$`).test(call.tool)) continue
    if (m.args_pattern !== undefined && !new RegExp(m.args_pattern).test(call.command)) continue
    if (m.path_pattern !== undefined && !new RegExp(m.path_pattern).test(call.path)) continue
    return { verdict: rule.verdict, reason: rule.reason }
  }
  return { verdict: 'deny', reason: 'no rule in the guard snapshot matched' }
}

/** Why the snapshot cannot be used, or null when it can. */
export function snapshotProblem(snapshot: unknown, nowMs: number): string | null {
  const s = snapshot as Partial<Snapshot> | null
  if (!s || typeof s !== 'object') return 'the guard snapshot is missing or unreadable'
  if (s.version !== 1) return `the guard snapshot has the unknown version ${String(s.version)}`
  if (typeof s.generated_at !== 'string' || typeof s.ttl_s !== 'number' || !Array.isArray(s.rules)) return 'the guard snapshot has a bad shape'
  if (nowMs - Date.parse(s.generated_at) > s.ttl_s * 1000) return 'the guard snapshot is older than its ttl: the landing-crew clock is not running'
  return null
}
