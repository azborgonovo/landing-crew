// Brings the Orca terminal of a run to the front. The handle of a run is the one that the Orca
// adapter in adapters/orca/main.ts gives: `terminal:<terminal handle>` or `worker:<dispatch id>`.
export type OrcaCall = (args: string[]) => Promise<{ ok?: boolean; result?: any; error?: any }>

export async function terminalOf(handle: string, orca: OrcaCall): Promise<string | null> {
  const [kind, id] = [handle.slice(0, handle.indexOf(':')), handle.slice(handle.indexOf(':') + 1)]
  if (!id) return null
  if (kind === 'terminal') return id
  if (kind !== 'worker') return null
  const show = await orca(['orchestration', 'worker-show', '--dispatch', id])
  const terminal = show.result?.terminal
  return typeof terminal === 'string' && terminal ? terminal : null
}

export async function focusSession(handle: string, orca: OrcaCall): Promise<{ ok: boolean; error?: string }> {
  const terminal = await terminalOf(handle, orca)
  if (!terminal) return { ok: false, error: `no Orca terminal for the session ${handle}` }
  const out = await orca(['terminal', 'switch', '--terminal', terminal])
  if (out.ok === false) {
    const reason = out.error?.message ?? out.error?.code ?? 'no reason given'
    return { ok: false, error: `Orca did not show the terminal of ${handle}: ${reason}` }
  }
  return { ok: true }
}
