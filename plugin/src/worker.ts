// The plugin worker: the Guard hook on every agent tool call, and the requests of the inbox panel,
// which it answers through the landing-crew command, because panels have no file or network access.
import { execFile, spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { decide, readSnapshot } from './guard.ts'
import type { Status } from './protocol.ts'

const CLONE = fileURLToPath(new URL('../../', import.meta.url))
const settings = { clone: '', dataDir: '', node: 'node' }
let knownScope: string[] | null = null

const clone = () => settings.clone || CLONE
const dataDir = () => settings.dataDir || clone()
const cli = () => join(clone(), 'bin', 'landing-crew')

function run(args: string[]): Promise<{ ok: boolean; [key: string]: unknown }> {
  return new Promise((resolve) => {
    execFile(settings.node, [cli(), ...args], { env: { ...process.env, LANDING_CREW_DATA: dataDir() }, timeout: 60_000 }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout) as { ok: boolean })
      } catch {
        resolve({ ok: false, error: err ? err.message : 'landing-crew gave no JSON answer' })
      }
    })
  })
}

async function loadSettings(orca: OrcaWorkerApi): Promise<void> {
  const all = (await orca.settings.get()) as Record<string, unknown>
  settings.clone = typeof all.clone === 'string' ? all.clone : ''
  settings.dataDir = typeof all.dataDir === 'string' ? all.dataDir : ''
  settings.node = typeof all.node === 'string' && all.node ? all.node : 'node'
}

export default function activate(orca: OrcaWorkerApi): void {
  // A settings read that fails keeps the defaults, so the hook still decides.
  const ready = loadSettings(orca).catch(() => undefined)
  orca.settings.onDidChange(() => void loadSettings(orca).catch(() => undefined))

  orca.hooks.on('agent.tool.before', async (event) => {
    await ready
    const snapshot = readSnapshot(join(dataDir(), 'state', 'guard-rules.json')) as { scope?: { workspaces?: string[] } } | null
    if (snapshot?.scope?.workspaces) knownScope = snapshot.scope.workspaces
    const decision = decide(event, snapshot, Date.now(), knownScope)
    return decision.deny ? { deny: decision.deny } : undefined
  })

  orca.panels.handle('inbox.status', async () => (await run(['api', 'status'])) as unknown as Status)

  orca.panels.handle('inbox.answer', async ({ id, option }) => {
    const answer = await run(['api', 'answer', JSON.stringify({ id, option, by: 'panel' })])
    if (answer.ok) {
      // Send the answer to its session now, and not on the next tick.
      spawn(settings.node, [cli(), 'tick', '--follow-only'], {
        env: { ...process.env, LANDING_CREW_DATA: dataDir() }, detached: true, stdio: 'ignore'
      }).unref()
    }
    return { ok: answer.ok, ...(typeof answer.error === 'string' ? { error: answer.error } : {}) }
  })
}
