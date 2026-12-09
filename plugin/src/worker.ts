// The plugin worker: the Guard hook on every agent tool call, and the requests of the inbox panel,
// which it answers through the landing-crew command, because panels have no file or network access.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { decide, inScope, MAX_REASON, readSnapshot, workspacePath } from './guard.ts'
import type { Status } from './protocol.ts'
import { focusSession, openSessions } from './session.ts'
import { watchFolder, type FolderWatch } from './watch.ts'

const CLONE = fileURLToPath(new URL('../../', import.meta.url))
const settings = { clone: '', dataDir: '', node: 'node', orca: 'orca' }
let knownScope: string[] | null = null

const expandHome = (path: string) => path.trim().replace(/^~(?=$|\/)/, homedir())
const clone = () => expandHome(settings.clone) || CLONE
const dataDir = () => expandHome(settings.dataDir) || clone()
const cli = () => join(clone(), 'bin', 'landing-crew')
/** The environment of a landing-crew command: its Orca adapter must find the orca command that this worker uses. */
export function commandEnv(env: NodeJS.ProcessEnv, orca: string, data: string): NodeJS.ProcessEnv {
  const folder = orca.includes('/') ? dirname(orca) : null
  const path = env.PATH ?? ''
  return { ...env, LANDING_CREW_DATA: data, ...(folder && !path.split(delimiter).includes(folder) ? { PATH: path ? `${folder}${delimiter}${path}` : folder } : {}) }
}
const quote = (text: string) => (/^[\w@%+=:,./~-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)
/** The command that the developer types in a session to approve a call that the guard stopped. */
const allowCommand = () =>
  `${resolve(dataDir()) === resolve(clone()) ? '' : `LANDING_CREW_DATA=${quote(dataDir())} `}${quote(cli())} allow`

function folderProblem(): string | null {
  if (existsSync(cli())) return null
  // Orca installs a copy of the plugin folder, so only a plugin loaded with `orca plugin dev load` finds its clone.
  if (!settings.clone.trim()) {
    return 'Set "landing-crew folder" in the settings of the Landing crew plugin to the full path of your landing-crew clone.'
  }
  return `"landing-crew folder" is ${JSON.stringify(settings.clone)}, but ${cli()} does not exist. ` +
    'Set it to the full path of your landing-crew clone.'
}

function run(args: string[]): Promise<{ ok: boolean; [key: string]: unknown }> {
  const problem = folderProblem()
  if (problem) return Promise.resolve({ ok: false, error: problem })
  return new Promise((resolve) => {
    execFile(settings.node, [cli(), ...args], { env: commandEnv(process.env, orcaBin(), dataDir()), timeout: 60_000 }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout) as { ok: boolean })
      } catch {
        resolve({ ok: false, error: err ? err.message : 'landing-crew gave no JSON answer' })
      }
    })
  })
}

/** An agent changes status several times in a row, so the follow-only tick waits until the changes stop. */
export const FOLLOW_DELAY_MS = 1500
let following = false
let followAgain = false
let followTimer: ReturnType<typeof setTimeout> | null = null

/** Runs one follow-only tick at a time. A request during a tick runs one more tick after it. */
function followNow(): void {
  if (following) {
    followAgain = true
    return
  }
  following = true
  const child = spawn(settings.node, [cli(), 'tick', '--follow-only'], {
    env: commandEnv(process.env, orcaBin(), dataDir()), detached: true, stdio: 'ignore'
  })
  const done = () => {
    following = false
    if (followAgain) {
      followAgain = false
      followNow()
    }
  }
  child.once('exit', done)
  child.once('error', done)
  child.unref()
}

function followSoon(): void {
  if (followTimer) clearTimeout(followTimer)
  followTimer = setTimeout(() => {
    followTimer = null
    if (!folderProblem()) followNow()
  }, FOLLOW_DELAY_MS)
}

async function loadSettings(orca: OrcaWorkerApi): Promise<void> {
  const all = (await orca.settings.get()) as Record<string, unknown>
  settings.clone = typeof all.clone === 'string' ? all.clone : ''
  settings.dataDir = typeof all.dataDir === 'string' ? all.dataDir : ''
  settings.node = typeof all.node === 'string' && all.node ? all.node : 'node'
  settings.orca = typeof all.orca === 'string' && all.orca ? expandHome(all.orca) : 'orca'
}

// Orca puts its CLI folder on the PATH of its terminals, but not always on the PATH of a plugin worker.
const orcaBin = () =>
  settings.orca === 'orca' && process.env.ORCA_CLI_BIN_DIR ? join(process.env.ORCA_CLI_BIN_DIR, 'orca') : settings.orca

function orcaCommand(args: string[]): Promise<{ ok?: boolean; result?: unknown; error?: unknown }> {
  return new Promise((resolve) => {
    execFile(orcaBin(), [...args, '--json'], { timeout: 30_000 }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout) as { ok?: boolean })
      } catch {
        const missing = (err as { code?: string } | null)?.code === 'ENOENT'
        resolve({
          ok: false,
          error: { message: missing ? `${orcaBin()} does not exist. Set "Orca command" in the settings of the Landing crew plugin.` : (err?.message ?? 'orca gave no JSON answer') }
        })
      }
    })
  })
}

let projections: FolderWatch | null = null

export function deactivate(): void {
  projections?.close()
  if (followTimer) clearTimeout(followTimer)
}

export default function activate(orca: OrcaWorkerApi): void {
  // The engine rewrites its projections on each tick and after each API write, so the open panels reload then.
  const watchProjections = () => {
    projections?.close()
    projections = watchFolder(join(dataDir(), 'state', 'projections'), () => orca.panels.post('inbox.changed', {}))
  }
  // A settings read that fails keeps the defaults, so the hook still decides.
  const ready = loadSettings(orca).catch(() => undefined).then(watchProjections)
  orca.settings.onDidChange(() => void loadSettings(orca).catch(() => undefined).then(watchProjections))

  orca.hooks.on('agent.tool.before', async (event) => {
    await ready
    const snapshot = readSnapshot(join(dataDir(), 'state', 'guard-rules.json')) as { scope?: { workspaces?: string[] } } | null
    if (snapshot?.scope?.workspaces) knownScope = snapshot.scope.workspaces
    const decision = decide(event, snapshot, Date.now(), knownScope, allowCommand())
    return decision.deny ? { deny: decision.deny.slice(0, MAX_REASON) } : undefined
  })

  // The engine sees that a session waits or works again only when it follows the runs.
  orca.events.on('agent.status.changed', async (event) => {
    await ready
    const snapshot = readSnapshot(join(dataDir(), 'state', 'guard-rules.json')) as { scope?: { workspaces?: string[] } } | null
    const scope = snapshot?.scope?.workspaces ?? knownScope
    if (scope && inScope(workspacePath(event.workspaceId), scope)) followSoon()
  })

  orca.panels.handle('inbox.status', async () => {
    await ready
    const status = (await run(['api', 'status'])) as unknown as Status
    const handles = (status.runs ?? []).map((r) => r.handle).filter(Boolean)
    const open = await openSessions(handles, orcaCommand)
    if (open) for (const r of status.runs ?? []) r.session_open = open[r.handle] ?? false
    return status
  })

  orca.panels.handle('inbox.answer', async ({ id, option }) => {
    await ready
    const answer = await run(['api', 'answer', JSON.stringify({ id, option, by: 'panel' })])
    return { ok: answer.ok, ...(typeof answer.error === 'string' ? { error: answer.error } : {}) }
  })

  orca.panels.handle('inbox.resume', async ({ unit }) => {
    await ready
    const answer = await run(['api', 'resume', JSON.stringify({ unit })])
    return { ok: answer.ok, ...(typeof answer.error === 'string' ? { error: answer.error } : {}) }
  })

  orca.panels.handle('inbox.stop', async ({ lease }) => {
    await ready
    const answer = await run(['api', 'stop', JSON.stringify({ lease })])
    if (answer.ok) followNow()
    return { ok: answer.ok, ...(typeof answer.error === 'string' ? { error: answer.error } : {}) }
  })

  orca.panels.handle('inbox.complete', async ({ lease }) => {
    await ready
    const answer = await run(['api', 'complete', JSON.stringify({ lease })])
    return { ok: answer.ok, ...(typeof answer.error === 'string' ? { error: answer.error } : {}) }
  })

  orca.panels.handle('inbox.follow', async () => {
    await ready
    const problem = folderProblem()
    if (problem) return { ok: false, error: problem }
    followNow()
    return { ok: true }
  })

  orca.panels.handle('inbox.focus', async ({ handle }) => {
    await ready
    const result = await focusSession(handle, orcaCommand)
    if (!result.ok) orca.log(`inbox.focus ${handle}: ${result.error}`)
    return result
  })
}
