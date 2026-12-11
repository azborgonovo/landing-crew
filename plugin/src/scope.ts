// The work folders whose agents the engine follows, from the scope file that each tick writes.
import { readFileSync } from 'node:fs'

export const SCOPE_FILE = 'session-scope.json'

export const workspacePath = (workspaceId: string | null): string => (workspaceId ?? '').split('::').pop() ?? ''

export const inScope = (path: string, scope: string[]): boolean =>
  scope.some((root) => path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`))

/** The folders in the scope file, or null when it cannot be read. */
export function readScope(file: string): string[] | null {
  try {
    const workspaces = (JSON.parse(readFileSync(file, 'utf8')) as { workspaces?: unknown }).workspaces
    return Array.isArray(workspaces) && workspaces.every((w) => typeof w === 'string') ? workspaces : null
  } catch {
    return null
  }
}
