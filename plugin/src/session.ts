// Brings the Orca terminal of a run to the front. The handle of a run is the one that the Orca
// adapter in adapters/orca/main.ts gives: `terminal:<terminal handle>` or `worker:<dispatch id>`.
export type OrcaCall = (args: string[]) => Promise<{ ok?: boolean; result?: any; error?: any }>

type Lookup = { terminal: string } | { error: string }

const reason = (out: { error?: any }): string => out.error?.message ?? out.error?.code ?? 'no reason given'

export async function terminalOf(handle: string, orca: OrcaCall): Promise<Lookup> {
  const [kind, id] = [handle.slice(0, handle.indexOf(':')), handle.slice(handle.indexOf(':') + 1)]
  if (kind === 'terminal' && id) return { terminal: id }
  if (kind !== 'worker' || !id) return { error: `no Orca terminal for the session ${handle}` }
  const show = await orca(['orchestration', 'worker-show', '--dispatch', id])
  if (show.ok === false) return { error: `Orca did not find the session ${handle}: ${reason(show)}` }
  const terminal = show.result?.terminal
  return typeof terminal === 'string' && terminal ? { terminal } : { error: `no Orca terminal for the session ${handle}` }
}

const GONE = new Set(['terminal_exited', 'terminal_handle_stale'])

export async function focusSession(handle: string, orca: OrcaCall): Promise<{ ok: boolean; closed?: boolean; error?: string }> {
  const found = await terminalOf(handle, orca)
  if ('error' in found) return { ok: false, error: found.error }
  const out = await orca(['terminal', 'switch', '--terminal', found.terminal])
  if (out.ok === false && GONE.has(out.error?.code)) return { ok: false, closed: true, error: 'The session of this run is closed.' }
  if (out.ok === false) return { ok: false, error: `Orca did not show the terminal of ${handle}: ${reason(out)}` }
  return { ok: true }
}

/** Whether Orca still has an open terminal for each handle, or null when Orca does not answer. */
export async function openSessions(handles: string[], orca: OrcaCall): Promise<Record<string, boolean> | null> {
  if (handles.length === 0) return {}
  const [workers, terminals] = await Promise.all([orca(['orchestration', 'worker-list']), orca(['terminal', 'list'])])
  if (workers.ok === false || terminals.ok === false || terminals.result?.truncated) return null
  const terminalOfWorker = new Map<string, string>(
    (workers.result?.workers ?? []).map((w: { dispatchId: string; terminal: string }) => [w.dispatchId, w.terminal])
  )
  const open = new Set<string>(
    (terminals.result?.terminals ?? []).filter((t: { connected?: boolean }) => t.connected !== false).map((t: { handle: string }) => t.handle)
  )
  return Object.fromEntries(handles.map((handle) => {
    const id = handle.slice(handle.indexOf(':') + 1)
    const terminal = handle.startsWith('worker:') ? terminalOfWorker.get(id) : handle.startsWith('terminal:') ? id : undefined
    return [handle, terminal !== undefined && open.has(terminal)]
  }))
}
