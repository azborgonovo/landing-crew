#!/usr/bin/env node
// The Orca adapter for the AgentRuntime port. A run starts as an Orca orchestration worker, which
// reports a structured outcome, or for a bare-command skill as a plain agent terminal. A plain
// shell terminal in the work folder acts as the coordinator that receives the workers' mail.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { exec, Failure, serve, stateDir } from '../shared/io.ts'

interface Options {
  outcome_pattern: string
  outcome_model: string
  outcome_prompt_file: string
}

type Json = Record<string, any>

const DIR = stateDir('orca')
const COORDINATOR_FILE = join(DIR, 'coordinator.json')
const OUTCOME_CACHE = join(DIR, 'outcomes.json')
const RUNS_FILE = join(DIR, 'runs.json')
const SESSIONS_DIR = join(DIR, 'sessions')

interface RunRecord { workdir: string; spec: string }

const runs = (): Record<string, RunRecord> =>
  existsSync(RUNS_FILE) ? (JSON.parse(readFileSync(RUNS_FILE, 'utf8')) as Record<string, RunRecord>) : {}

function remember(handle: string, run: RunRecord): string {
  writeFileSync(RUNS_FILE, JSON.stringify({ ...runs(), [handle]: run }))
  return handle
}

/** Runs `orca … --json`. Returns the parsed answer, or the error answer that Orca printed. */
async function orca(args: string[], input?: string): Promise<Json> {
  const r = await exec('orca', [...args, '--json'], { timeoutMs: 120_000, ...(input !== undefined ? { input } : {}) })
  try {
    return JSON.parse(r.stdout) as Json
  } catch {
    if (r.code === 127) throw new Failure('unavailable', 'orca is not installed or not on the PATH')
    throw new Failure('unavailable', `orca ${args.slice(0, 2).join(' ')} gave no JSON (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`)
  }
}

async function ready(): Promise<void> {
  const status = await orca(['status'])
  const reachable = status.result?.runtime?.reachable
  if (reachable === undefined) throw new Failure('invalid', 'orca status has no .result.runtime.reachable')
  if (reachable !== true) throw new Failure('unavailable', 'the Orca runtime is not reachable')
}

/** The coordinator terminal in the work folder: the one in the state file, or a new one. */
async function coordinator(workdir: string): Promise<string> {
  if (existsSync(COORDINATOR_FILE)) {
    const saved = JSON.parse(readFileSync(COORDINATOR_FILE, 'utf8')) as { handle: string; workdir: string }
    if (saved.workdir === workdir) {
      const show = await orca(['terminal', 'show', '--terminal', saved.handle])
      const t = show.result?.terminal
      if (t && t.connected !== false && t.exitCause == null) return saved.handle
    }
  }
  const created = await orca(['terminal', 'create', '--worktree', `path:${workdir}`, '--title', 'landing-crew coordinator'])
  const handle = created.result?.terminal?.handle
  if (typeof handle !== 'string') throw new Failure('invalid', `orca terminal create gave no handle: ${JSON.stringify(created).slice(0, 300)}`)
  writeFileSync(COORDINATOR_FILE, JSON.stringify({ handle, workdir }))
  return handle
}

const savedCoordinator = (): string | null =>
  existsSync(COORDINATOR_FILE) ? (JSON.parse(readFileSync(COORDINATOR_FILE, 'utf8')) as { handle: string }).handle : null

/** Moves the work folder to the latest origin/main, so each skill starts from current instructions. */
async function refresh(workdir: string): Promise<void> {
  const fetch = await exec('git', ['-C', workdir, 'fetch', '-q', 'origin', 'main'], { timeoutMs: 60_000 })
  if (fetch.code === 0) await exec('git', ['-C', workdir, 'checkout', '-q', '--detach', 'origin/main'], { timeoutMs: 60_000 })
  else process.stderr.write(`Could not move ${workdir} to origin/main\n`)
}

/** Each worker question must follow the QuestionMessage contract of the AgentRuntime port. */
const QUESTION_RULE =
  'If you need a decision from the developer, ask it with `orca orchestration ask --question "<question>" --options "<default>,<other>"`: give 2 or 3 options, and put the default first.'

async function start(r: Json): Promise<unknown> {
  await ready()
  const workdir = String(r.workdir)
  await refresh(workdir)
  if (r.mode === 'bare') {
    const out = await orca(['agent', 'launch', '--agent', 'claude', '--surface', 'terminal', '--worktree', `path:${workdir}`, '--prompt', String(r.spec)])
    const handle = out.result?.outcome?.handle
    if (out.ok === false) throw new Failure('unavailable', `orca agent launch failed: ${JSON.stringify(out.error ?? out).slice(0, 300)}`)
    if (typeof handle !== 'string') throw new Failure('invalid', `orca agent launch gave no handle: ${JSON.stringify(out).slice(0, 300)}`)
    return { handle: remember(`terminal:${handle}`, { workdir, spec: String(r.spec) }) }
  }
  const from = await coordinator(workdir)
  const out = await orca(['orchestration', 'worker-start', '--from', from, '--worktree', 'current', '--agent', 'claude',
    ...(r.keep_open ? ['--keep-open'] : []), '--task-title', String(r.title).slice(0, 120), '--spec-file', '-'], `${String(r.spec)}\n\n${QUESTION_RULE}`)
  if (out.ok === false) throw new Failure('unavailable', `orca worker-start failed: ${JSON.stringify(out.error ?? out).slice(0, 300)}`)
  const id = out.result?.dispatchId
  if (typeof id !== 'string') throw new Failure('invalid', `orca worker-start gave no dispatchId: ${JSON.stringify(out).slice(0, 300)}`)
  return { handle: remember(`worker:${id}`, { workdir, spec: String(r.spec) }) }
}

/** The coordinator's mail about one worker, newest first. */
async function mail(dispatchId: string): Promise<Json[]> {
  const from = savedCoordinator()
  if (!from) return []
  const out = await orca(['orchestration', 'check', '--terminal', from, '--all'])
  const messages: Json[] = out.result?.messages ?? []
  return messages.filter((m) => m.payload?.dispatchId === dispatchId)
}

const GUARD_CALL = /guard-call[:\s]+([0-9a-f]{16})/i
const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)

function question(m: Json): Json {
  const text = String(m.body ?? m.subject ?? '')
  const options: string[] = Array.isArray(m.payload?.options) ? m.payload.options.map(String) : []
  const call = GUARD_CALL.exec(text)?.[1]
  return {
    id: String(m.id), text,
    message: { question: text, options, default: options[0] ?? '', context: call ? { guard_call: call } : {} }
  }
}

async function pollWorker(id: string): Promise<unknown> {
  const show = await orca(['orchestration', 'worker-show', '--dispatch', id])
  if (show.ok === false) {
    const code = String(show.error?.code ?? '')
    if (/not_found|unknown_dispatch/.test(code)) return forget(`worker:${id}`, { state: 'stopped' })
    return { state: 'unknown' }
  }
  const w = show.result ?? {}
  if (w.state === 'succeeded' || w.state === 'failed') {
    const done = (await mail(id)).find((m) => m.type === 'worker_done')
    return { state: 'done', outcome: w.state, evidence: String(done?.body ?? '') }
  }
  if (w.terminalState === 'released' || w.liveness === 'exited') return forget(`worker:${id}`, { state: 'stopped' })
  const wait = w.observation?.agentWait
  if (wait) return { state: 'needs_input', question: { id: `wait:${hash(JSON.stringify(wait))}`, text: 'a tool waits for you', message: null } }
  if ((w.attention ?? []).includes('input')) {
    const asked = (await mail(id)).find((m) => m.type === 'question')
    if (asked) return { state: 'needs_input', question: question(asked) }
  }
  if (w.activity === 'working') return { state: 'working' }
  const latest = (await mail(id))[0]
  if (latest?.type === 'escalation') {
    return { state: 'needs_input', question: { id: String(latest.id), text: String(latest.body ?? latest.subject ?? ''), message: null } }
  }
  return { state: 'working' }
}

async function tail(handle: string, limit: number): Promise<string[]> {
  const out = await orca(['terminal', 'read', '--terminal', handle, '--limit', String(limit)])
  return (out.result?.terminal?.tail ?? []).map(String)
}

/** Claude stops the same way after a question and after a finished task, so a bare run needs this. */
async function bareOutcome(handle: string, o: Options): Promise<unknown> {
  const lines = (await tail(handle, 300)).filter((l) => l.trim() !== '').slice(-60)
  const key = hash(handle + lines.join('\n'))
  if (o.outcome_pattern) {
    const pattern = new RegExp(o.outcome_pattern)
    for (const line of [...lines].reverse()) {
      const m = pattern.exec(line)
      if (m && ['done', 'needs-input', 'failed'].includes(m[1] ?? '')) {
        if (m[1] === 'done') return { state: 'done', outcome: 'succeeded', evidence: line.trim() }
        if (m[1] === 'failed') return { state: 'done', outcome: 'failed', evidence: line.trim() }
        return { state: 'needs_input', question: { id: `idle:${key}`, text: line.trim(), message: null } }
      }
    }
  }
  const cache = existsSync(OUTCOME_CACHE) ? (JSON.parse(readFileSync(OUTCOME_CACHE, 'utf8')) as Record<string, string>) : {}
  let verdict = cache[key]
  if (!verdict) {
    const r = await exec('claude', ['-p', '--model', o.outcome_model, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
      '--disable-slash-commands', '--no-session-persistence', '--system-prompt', readFileSync(o.outcome_prompt_file, 'utf8')],
      { input: lines.join('\n'), timeoutMs: 120_000 })
    // A failed call counts as a question, so a run never closes on a guess.
    verdict = r.code === 0 && r.stdout.trim() === 'DONE' ? 'DONE' : 'INPUT'
    writeFileSync(OUTCOME_CACHE, JSON.stringify(Object.fromEntries([...Object.entries(cache).slice(-200), [key, verdict]])))
  }
  if (verdict === 'DONE') return { state: 'done', outcome: 'succeeded', evidence: lines.at(-1)?.trim() ?? '' }
  return { state: 'needs_input', question: { id: `idle:${key}`, text: lines.at(-1)?.trim() ?? '', message: null } }
}

const isGone = (show: Json): boolean => {
  const t = show.result?.terminal
  // Orca keeps a record of a closed terminal for some time, with an exit cause.
  return show.error?.code === 'terminal_handle_stale' || (!!t && (t.connected === false || t.exitCause != null))
}

const waitsOnTool = (t: Json) => ({ state: 'needs_input', question: { id: `wait:${hash(JSON.stringify(t.agentWait))}`, text: 'a tool waits for you', message: null } })

async function pollTerminal(handle: string, o: Options): Promise<unknown> {
  const show = await orca(['terminal', 'show', '--terminal', handle])
  if (isGone(show)) return forget(`terminal:${handle}`, { state: 'stopped' })
  const t = show.result?.terminal
  if (!t) return { state: 'unknown' }
  // An orphaned terminal runs with no tab, so the user cannot see or answer it.
  if (t.agentWait != null) return t.orphaned === true ? { state: 'lost' } : waitsOnTool(t)
  const wait = await orca(['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '1500'])
  if (wait.ok !== false) return t.orphaned === true ? { state: 'lost' } : bareOutcome(handle, o)
  switch (wait.error?.code) {
    case 'timeout': return { state: 'working' }
    case 'terminal_handle_stale': return forget(`terminal:${handle}`, { state: 'stopped' })
    default: return { state: 'unknown' }
  }
}

async function send(handle: string, text: string, replyTo: unknown): Promise<unknown> {
  const [kind, id] = split(handle)
  if (kind === 'terminal') {
    const out = await orca(['terminal', 'send', '--terminal', id, '--text', text, '--enter'])
    if (out.ok === false) throw new Failure('unavailable', `orca terminal send failed: ${JSON.stringify(out.error).slice(0, 300)}`)
    return { ok: true }
  }
  const from = savedCoordinator()
  const fromArgs = from ? ['--from', from] : []
  const out = typeof replyTo === 'string' && replyTo.startsWith('msg_')
    ? await orca(['orchestration', 'reply', '--id', replyTo, '--body', text, ...fromArgs])
    : await orca(['orchestration', 'send', '--to', `dispatch:${id}`, '--subject', 'landing-crew', '--body', text, ...fromArgs])
  if (out.ok === false) throw new Failure('unavailable', `orca could not deliver the answer: ${JSON.stringify(out.error).slice(0, 300)}`)
  return { ok: true }
}

/** A terminal whose tab Orca lost fails the close with --tab, or passes it and keeps running. */
async function closeTerminal(id: string): Promise<boolean> {
  // Without --tab, Orca keeps the tab and a resumable agent session after the terminal stops.
  const tab = await orca(['terminal', 'close', '--terminal', id, '--tab'])
  if (tab.ok !== false && isGone(await orca(['terminal', 'show', '--terminal', id]))) return true
  await orca(['terminal', 'close', '--terminal', id])
  return isGone(await orca(['terminal', 'show', '--terminal', id]))
}

async function stop(handle: string): Promise<unknown> {
  const [kind, id] = split(handle)
  if (kind === 'terminal') {
    if (!(await closeTerminal(id))) throw new Failure('unavailable', 'the terminal is still open')
    return forget(handle, { ok: true })
  }
  const show = await orca(['orchestration', 'worker-show', '--dispatch', id])
  const settled = ['succeeded', 'failed'].includes(show.result?.state)
  const out = await orca(['orchestration', settled ? 'worker-release' : 'worker-stop', '--dispatch', id])
  if (out.ok === false) throw new Failure('unavailable', `orca could not close the worker: ${JSON.stringify(out.error).slice(0, 300)}`)
  return forget(handle, { ok: true })
}

/**
 * Claude Code saves each session under its configuration folder, and Orca offers the recent sessions
 * of a worktree to resume, even after their terminal closed. So a closed run moves its session away.
 */
function forget<T>(handle: string, answer: T): T {
  const all = runs()
  const run = all[handle]
  if (!run) return answer
  const project = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', run.workdir.replace(/[^A-Za-z0-9]/g, '-'))
  const [kind, id] = split(handle)
  // A worker's first prompt is Orca's brief, which names its dispatch.
  const brief = new RegExp(`--dispatch-id ${id.replace(/[^\w-]/g, '')}(?![\\w-])`)
  const mine = (prompt: string) => (kind === 'worker' ? brief.test(prompt) : prompt === run.spec)
  const files = existsSync(project) ? readdirSync(project).filter((f) => f.endsWith('.jsonl')) : []
  for (const f of files) {
    const prompt = firstPrompt(join(project, f))
    if (prompt === null || !mine(prompt)) continue
    mkdirSync(SESSIONS_DIR, { recursive: true })
    renameSync(join(project, f), join(SESSIONS_DIR, f))
    const folder = join(project, f.slice(0, -'.jsonl'.length))
    if (existsSync(folder)) renameSync(folder, join(SESSIONS_DIR, f.slice(0, -'.jsonl'.length)))
  }
  delete all[handle]
  writeFileSync(RUNS_FILE, JSON.stringify(all))
  return answer
}

/** The first prompt of a saved session, with a slash command written as the user typed it. */
function firstPrompt(file: string): string | null {
  const fd = openSync(file, 'r')
  const buffer = Buffer.alloc(256 * 1024)
  const size = readSync(fd, buffer, 0, buffer.length, 0)
  closeSync(fd)
  for (const line of buffer.subarray(0, size).toString('utf8').split('\n')) {
    let record: Json
    try { record = JSON.parse(line) as Json } catch { continue }
    const content = record.message?.content
    if (record.type !== 'user' || typeof content !== 'string') continue
    if (!content.includes('<command-name>')) return content
    const name = /<command-name>([^<]*)<\/command-name>/.exec(content)?.[1] ?? ''
    const args = /<command-args>([^<]*)<\/command-args>/.exec(content)?.[1] ?? ''
    return [name, args].filter(Boolean).join(' ')
  }
  return null
}

interface Untracked { handle: string; title: string; idle_min: number }

/** The agent terminals in the work folder that no kept run and no Orca worker owns. */
async function untracked(workdir: string, keep: string[]): Promise<Untracked[]> {
  const list = await orca(['terminal', 'list', '--worktree', `path:${workdir}`])
  const workers = await orca(['orchestration', 'worker-list'])
  if (!Array.isArray(list.result?.terminals) || !Array.isArray(workers.result?.workers)) {
    throw new Failure('unavailable', 'orca gave no list of terminals or workers')
  }
  const owned = new Set([...keep, ...workers.result.workers.map((w: Json) => `terminal:${String(w.terminal)}`)])
  return (list.result.terminals as Json[])
    .filter((t) => t.agentIdentity != null && !owned.has(`terminal:${String(t.handle)}`))
    .map((t) => ({ handle: String(t.handle), title: String(t.title ?? t.handle), idle_min: Math.floor((Date.now() - Number(t.lastOutputAt)) / 60_000) }))
}

/** Closes each idle agent terminal in the work folder that no kept run and no Orca worker owns. */
async function sweep(workdir: string, keep: string[], idleMin: number): Promise<unknown> {
  const sessions: { title: string; text: string; closed: boolean }[] = []
  for (const t of await untracked(workdir, keep)) {
    if (t.idle_min < idleMin) continue
    const handle = t.handle
    const show = await orca(['terminal', 'show', '--terminal', handle])
    const s = show.result?.terminal
    if (!s || isGone(show) || (s.agentWait != null && s.orphaned !== true)) continue
    if (s.agentWait == null) {
      const wait = await orca(['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '1500'])
      if (wait.ok === false) continue
    }
    const text = (await tail(handle, 5000)).join('\n')
    sessions.push({ title: t.title, text, closed: await closeTerminal(handle) })
  }
  return { sessions }
}

async function transcript(handle: string): Promise<unknown> {
  const [kind, id] = split(handle)
  if (kind === 'terminal') return { text: (await tail(id, 5000)).join('\n') }
  const out = await orca(['orchestration', 'worker-read', '--dispatch', id, '--limit', '500'])
  const messages: Json[] = out.result?.transcript?.messages ?? []
  if (!messages.length) return { text: JSON.stringify(out.result ?? out, null, 2) }
  const text = messages.map((m) => {
    const body = (m.blocks ?? []).map((b: Json) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n')
    return `## ${m.role}\n${body}`
  }).join('\n\n')
  return { text }
}

function split(handle: string): ['worker' | 'terminal', string] {
  const i = handle.indexOf(':')
  const kind = handle.slice(0, i)
  if (kind !== 'worker' && kind !== 'terminal') throw new Failure('invalid', `unknown handle ${handle}`)
  return [kind, handle.slice(i + 1)]
}

await serve(async (r) => {
  const o = (r.options ?? {}) as Options
  switch (r.op) {
    case 'start': return start(r)
    case 'poll': {
      const [kind, id] = split(String(r.handle))
      return kind === 'worker' ? pollWorker(id) : pollTerminal(id, o)
    }
    case 'send': return send(String(r.handle), String(r.text), r.reply_to)
    case 'stop': return stop(String(r.handle))
    case 'transcript': return transcript(String(r.handle))
    case 'strays': return { sessions: (await untracked(String(r.workdir), (r.keep as string[] | undefined) ?? [])).map(({ title, idle_min }) => ({ title, idle_min })) }
    case 'sweep': return sweep(String(r.workdir), (r.keep as string[] | undefined) ?? [], Number(r.idle_min))
    case 'ready': await ready(); return { ok: true }
    default: throw new Failure('invalid', `unknown op ${String(r.op)}`)
  }
})
