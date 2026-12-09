// The Guard: decides each tool call of an agent from the rules snapshot, with no awaited call, so
// it answers well within Orca's 2 seconds. It fails closed: a call in scope with no usable snapshot is denied.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { matchSnapshot, snapshotProblem, type Snapshot } from './match.ts'

export interface ToolEvent {
  agent?: string
  workspaceId: string | null
  terminalId?: string
  tool: string
  input: unknown
}

/** Orca refuses a deny reason that is longer than this. */
export const MAX_REASON = 500

/** `allowCommand` is the command that the developer types, with the guard-call after it. */
export function askReason(rule: string, call: string, allowCommand: string): string {
  const say = (why: string, command: string) =>
    `landing-crew guard: this call needs the approval of the developer (${why}). Do not try another way. ` +
    `Explain the call in this session, ask the developer to type \`! ${command} ${call}\`, then end your turn. ` +
    'Repeat the exact same call only after the developer approved it.'
  const full = say(rule, allowCommand)
  if (full.length <= MAX_REASON) return full
  const short = say(rule, 'landing-crew allow')
  return short.length <= MAX_REASON ? short : say(rule.slice(0, rule.length - (short.length - MAX_REASON) - 1) + '…', 'landing-crew allow')
}

export const callHash = (tool: string, input: unknown): string =>
  createHash('sha256').update(`${tool}\n${JSON.stringify(input ?? null)}`).digest('hex').slice(0, 16)

export const workspacePath = (workspaceId: string | null): string => (workspaceId ?? '').split('::').pop() ?? ''

export const inScope = (path: string, scope: string[]): boolean =>
  scope.some((root) => path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`))

export function readSnapshot(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export interface Decision {
  deny?: string
}

/**
 * Decides one call. `knownScope` is the scope of the last snapshot that could be read: with no
 * usable snapshot, calls in that scope are denied. With no known scope the call passes, because a
 * tick writes the snapshot before it starts any run.
 */
export function decide(event: ToolEvent, snapshot: unknown, nowMs: number, knownScope: string[] | null, allowCommand = 'landing-crew allow'): Decision {
  const path = workspacePath(event.workspaceId)
  const problem = snapshotProblem(snapshot, nowMs)
  const readable = snapshot as Partial<Snapshot> | null
  const scope = readable?.scope?.workspaces ?? knownScope
  if (!scope || !inScope(path, scope)) return {}
  if (problem) return { deny: `landing-crew guard: ${problem}` }
  const input = (event.input ?? {}) as Record<string, unknown>
  const call = callHash(event.tool, event.input)
  const result = matchSnapshot(snapshot as Snapshot, {
    tool: event.tool,
    command: typeof input.command === 'string' ? input.command : '',
    path: String(input.file_path ?? input.path ?? input.notebook_path ?? ''),
    call
  })
  if (result.verdict === 'allow') return {}
  if (result.verdict === 'ask') return { deny: askReason(result.reason, call, allowCommand) }
  return { deny: result.reason }
}
