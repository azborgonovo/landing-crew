#!/usr/bin/env node
// The Workstation adapter: your own work is a signal. It reports when a branch gets or loses
// uncommitted changes in one of your clones, and when an agent terminal opens or closes on it.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { exec, Failure, serve } from '../shared/io.ts'

interface Cursor { v: 1; seq: number; dirty: Record<string, string>; agents: Record<string, string> }

/** Folders under root that hold a git clone, to a depth that covers nested groups. */
function clones(root: string, depth = 4): string[] {
  if (!existsSync(root)) return []
  if (existsSync(join(root, '.git'))) return [root]
  if (depth === 0) return []
  const out: string[] = []
  for (const name of readdirSync(root)) {
    if (name.startsWith('.') || name === 'node_modules') continue
    const dir = join(root, name)
    try {
      if (statSync(dir).isDirectory()) out.push(...clones(dir, depth - 1))
    } catch {
      // A folder that disappears while the adapter reads it holds no clone.
    }
  }
  return out
}

/** `host/path` from an origin URL such as `git@host:group/repo.git` or `https://host/group/repo.git`. */
function repoOf(url: string): string | null {
  const m = /^(?:ssh:\/\/)?(?:[^@/]+@)?([^:/]+)[:/](?:\d+\/)?(.+?)(?:\.git)?\/?$/.exec(url.trim().replace(/^https?:\/\//, ''))
  return m ? `${m[1]}/${m[2]}` : null
}

async function git(args: string[], cwd: string): Promise<string> {
  const r = await exec('git', ['-C', cwd, ...args], { timeoutMs: 30_000 })
  return r.code === 0 ? r.stdout : ''
}

interface Tree { path: string; branch: string; repo: string }

async function worktrees(clone: string): Promise<Tree[]> {
  const repo = repoOf(await git(['remote', 'get-url', 'origin'], clone))
  if (!repo) return []
  const out: Tree[] = []
  let path = ''
  for (const line of (await git(['worktree', 'list', '--porcelain'], clone)).split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9)
    else if (line.startsWith('branch refs/heads/')) out.push({ path, branch: line.slice(18), repo })
  }
  return out
}

/** The worktree paths that have an agent terminal open in Orca, with its idle minutes. Empty without Orca. */
async function agentPaths(): Promise<Map<string, number>> {
  const r = await exec('orca', ['terminal', 'list', '--json'], { timeoutMs: 15_000 })
  const out = new Map<string, number>()
  if (r.code !== 0) return out
  try {
    const terminals = (JSON.parse(r.stdout) as { result?: { terminals?: { agentIdentity?: unknown; worktreePath?: string; lastOutputAt?: number }[] } }).result?.terminals ?? []
    for (const t of terminals) {
      if (!t.agentIdentity || !t.worktreePath) continue
      const idle = Math.floor((Date.now() - (t.lastOutputAt ?? Date.now())) / 60_000)
      out.set(t.worktreePath, Math.min(out.get(t.worktreePath) ?? idle, idle))
    }
  } catch {
    // An answer in an unknown shape reports no agents, as no Orca does.
  }
  return out
}

await serve(async (request) => {
  if (request.op !== 'poll') throw new Failure('invalid', `unknown op ${String(request.op)}`)
  const root = String((request.options as { root?: string }).root ?? '')
  const since = request.since_cursor as Cursor | null | undefined
  const cursor: Cursor = since?.v === 1 ? since : { v: 1, seq: 0, dirty: {}, agents: {} }
  const agents = await agentPaths()
  const dirty: Record<string, string> = {}
  const active: Record<string, string> = {}
  for (const clone of clones(root)) {
    for (const tree of await worktrees(clone)) {
      const ref = `branch:${tree.repo}@${tree.branch}`
      const name = tree.path.split(/[\\/]/).pop()
      if ((await git(['status', '--porcelain', '--untracked-files=no'], tree.path)).trim()) dirty[ref] = `${name} has uncommitted changes`
      // An idle agent still counts, because it can wait for an answer in the middle of a task.
      const idle = agents.get(tree.path)
      if (idle !== undefined) active[ref] = `an agent terminal is open in ${name}, with no output for ${idle} min`
    }
  }
  const at = new Date().toISOString()
  const signals: unknown[] = []
  const emit = (kind: string, ref: string, reason: string) => {
    cursor.seq += 1
    signals.push({ id: `workstation:${cursor.seq}`, source: 'workstation', kind, refs: [ref], actor: 'self', at, data: { reason } })
  }
  for (const [ref, reason] of Object.entries(dirty)) if (!(ref in cursor.dirty)) emit('workspace.dirty', ref, reason)
  for (const ref of Object.keys(cursor.dirty)) if (!(ref in dirty)) emit('workspace.clean', ref, 'no uncommitted changes')
  for (const [ref, reason] of Object.entries(active)) if (!(ref in cursor.agents)) emit('agent.active', ref, reason)
  for (const ref of Object.keys(cursor.agents)) if (!(ref in active)) emit('agent.gone', ref, 'no agent terminal')
  cursor.dirty = dirty
  cursor.agents = active
  return { cursor, signals }
})
