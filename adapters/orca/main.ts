#!/usr/bin/env node
// The Orca adapter for the AgentRuntime port. Each run is a plain Claude terminal in the work folder,
// so the agent asks its questions in its own session and you answer there.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isObject, isReport, type RunReport } from '../../src/core/index.ts'
import { exec, Failure, serve, stateDir } from '../shared/io.ts'

interface Options {
  outcome_pattern: string
  outcome_model: string
  outcome_prompt_file: string
  /** Empty or absent turns the summary off. */
  outcome_summary_prompt_file?: string
  /** How long background work can hold back a finished run. Absent means no limit. */
  finish_hold_min?: number
}

type Json = Record<string, any>

const DIR = stateDir('orca')
const OUTCOME_CACHE = join(DIR, 'outcomes.json')
const SUMMARY_CACHE = join(DIR, 'summaries.json')
const RUNS_FILE = join(DIR, 'runs.json')
const SESSIONS_DIR = join(DIR, 'sessions')

interface RunRecord { workdir: string; spec: string; report_path?: string }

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

/** Moves the work folder to the latest origin/main, so each skill starts from current instructions. */
async function refresh(workdir: string): Promise<void> {
  const fetch = await exec('git', ['-C', workdir, 'fetch', '-q', 'origin', 'main'], { timeoutMs: 60_000 })
  if (fetch.code === 0) await exec('git', ['-C', workdir, 'checkout', '-q', '--detach', 'origin/main'], { timeoutMs: 60_000 })
  else process.stderr.write(`Could not move ${workdir} to origin/main\n`)
}

/** Makes the folder of the report file. If the file is in the work folder, its top folder there goes into the git exclude file. */
async function prepareReport(workdir: string, path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true })
  const top = relative(workdir, path).split(/[\\/]/)[0]
  if (!top || top === '..' || isAbsolute(top)) return
  // In a linked worktree the exclude file is in the common git folder, which only git can tell.
  const git = await exec('git', ['-C', workdir, 'rev-parse', '--git-path', 'info/exclude'], { timeoutMs: 60_000 })
  if (git.code !== 0) return void process.stderr.write(`Could not find the git exclude file of ${workdir}\n`)
  const file = resolve(workdir, git.stdout.trim())
  const entry = `${top}/`
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (text.split(/\r?\n/).includes(entry)) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${entry}\n`)
}

async function start(r: Json): Promise<unknown> {
  await ready()
  const workdir = String(r.workdir)
  await refresh(workdir)
  const reportPath = typeof r.report_path === 'string' && r.report_path ? r.report_path : null
  if (reportPath) await prepareReport(workdir, reportPath)
  const out = await orca(['agent', 'launch', '--agent', 'claude', '--surface', 'terminal', '--worktree', `path:${workdir}`, '--prompt', String(r.spec)])
  const handle = out.result?.outcome?.handle
  if (out.ok === false) throw new Failure('unavailable', `orca agent launch failed: ${JSON.stringify(out.error ?? out).slice(0, 300)}`)
  if (typeof handle !== 'string') throw new Failure('invalid', `orca agent launch gave no handle: ${JSON.stringify(out).slice(0, 300)}`)
  const report = reportPath ? { report_path: reportPath } : {}
  return { handle: remember(`terminal:${handle}`, { workdir, spec: String(r.spec), ...report }) }
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** A `worker:` handle is an Orca orchestration worker that an older version started. It runs until it closes. */
async function pollWorker(id: string): Promise<unknown> {
  const show = await orca(['orchestration', 'worker-show', '--dispatch', id])
  if (show.ok === false) {
    const code = String(show.error?.code ?? '')
    if (/not_found|unknown_dispatch/.test(code)) return forget(`worker:${id}`, { state: 'stopped' })
    return { state: 'unknown' }
  }
  const w = show.result ?? {}
  if (w.state === 'succeeded' || w.state === 'failed') return { state: 'done', outcome: w.state, evidence: '' }
  if (w.terminalState === 'released' || w.liveness === 'exited') return forget(`worker:${id}`, { state: 'stopped' })
  const wait = w.observation?.agentWait
  if (wait) return { state: 'needs_input', question: { id: `wait:${hash(JSON.stringify(wait))}`, text: 'a tool waits for you' } }
  if ((w.attention ?? []).includes('input')) return { state: 'needs_input', question: { id: 'worker-input', text: 'the agent asks you a question' } }
  return { state: 'working' }
}

async function tail(handle: string, limit: number): Promise<string[]> {
  const out = await orca(['terminal', 'read', '--terminal', handle, '--limit', String(limit)])
  return (out.result?.terminal?.tail ?? []).map(String)
}

/** Lines of Claude's screen that are not part of what the agent said: rules, the prompt, and the footer. */
const CHROME = /^\s*([─━]+|❯.*|⏵.*|\?\s+for shortcuts.*|esc to interrupt.*|✻ .*)$/

const RECAP = '※ recap:'

/** The lines of one block on the screen: its first line and the indented lines under it. */
function block(lines: string[], from: number): string[] {
  const out = [lines[from]!]
  for (const l of lines.slice(from + 1)) {
    if (!/^\s/.test(l) || /^\s*⎿/.test(l)) break
    out.push(l)
  }
  return out
}

/** Claude shows a recap some minutes after it stops, so a recap alone is not a new question. */
function withoutRecap(lines: string[]): string[] {
  const at = lines.findLastIndex((l) => l.startsWith(RECAP))
  return at < 0 ? lines : [...lines.slice(0, at), ...lines.slice(at + block(lines, at).length)]
}

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 300 ? `${flat.slice(0, 299)}…` : flat
}

/** What the agent in a terminal last said, for a person: Claude's recap, else its last saved message, else its last message on the screen. */
function lastWords(lines: string[], saved: string | null): string {
  const recap = lines.findLastIndex((l) => l.startsWith(RECAP))
  const message = lines.findLastIndex((l) => l.startsWith('⏺ ') && !l.startsWith('⏺ Agent "'))
  if (recap > message) {
    return block(lines, recap).join(' ').slice(RECAP.length).replace(/\(turn off recaps in \/config\)\s*$/, '')
  }
  if (saved) return saved
  return message >= 0 ? block(lines, message).join(' ').replace(/^⏺\s*/, '') : (lines.at(-1) ?? '')
}

/** Text without links and Markdown marks, for one line in the panel. */
const plain = (text: string): string =>
  text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<?https?:\/\/[^\s<>]*[^\s<>.,;:!?)]>?/g, '').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim()

const MODEL_FLAGS = ['--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence']

const askModel = (o: Options, promptFile: string, input: string, timeoutMs: number) =>
  exec('claude', ['-p', '--model', o.outcome_model, ...MODEL_FLAGS, '--system-prompt', readFileSync(promptFile, 'utf8')], { input, timeoutMs })

const readCache = (file: string): Record<string, string> =>
  existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {}

/** Keeps the latest 200 entries, so a cache file does not grow without end. */
const writeCache = (file: string, cache: Record<string, string>, key: string, value: string): void =>
  writeFileSync(file, JSON.stringify(Object.fromEntries([...Object.entries(cache).slice(-200), [key, value]])))

const SUMMARY_MAX = 160

/** What a stopped session did, and what it waits for, in two short sentences. Null when the summary is off or the model gave nothing. */
async function summarize(id: string, context: string, o: Options): Promise<string | null> {
  if (!o.outcome_summary_prompt_file || !context.trim()) return null
  const cache = readCache(SUMMARY_CACHE)
  if (id in cache) return cache[id] || null
  const r = await askModel(o, o.outcome_summary_prompt_file, context, 60_000)
  // A failed call tries again on the next poll. Until then the panel shows the question itself.
  if (r.code !== 0) return null
  const summary = plain(r.stdout).replace(/^["'`]+|["'`]+$/g, '').trim()
  const short = summary.length > SUMMARY_MAX ? `${summary.slice(0, SUMMARY_MAX - 1)}…` : summary
  writeCache(SUMMARY_CACHE, cache, id, short)
  return short || null
}

/** What the summary model reads: the task of the run, and its last turns from the saved session, else the last words on the screen. */
function summaryContext(handle: string, words: string, records: Json[] | null): string {
  const task = runs()[handle]?.spec
  const turns = records ? recentTurns(records) : ''
  return [task ? `Task of the session: ${task}` : '', `Last messages, oldest first:\n\n${turns || `Claude: ${words}`}`].filter(Boolean).join('\n\n')
}

async function asks(id: string, words: string, context: string, o: Options, report?: RunReport): Promise<unknown> {
  const summary = await summarize(id, context, o)
  return { state: 'needs_input', question: { id, text: clip(words), ...(summary ? { summary } : {}) }, ...(report ? { report } : {}) }
}

/** Claude Code already retried, and nothing wakes the session again, so a person must continue it. */
function asksAfterError(handle: string, error: Json, o: Options): Promise<unknown> {
  const fix = error.error === 'authentication_failed' ? 'Run /login in it, then type "continue".' : 'Type "continue" in it to go on.'
  return asks(`error:${hash(handle + String(error.uuid))}`, `The session stopped on an error. ${fix} ${agentText(error)}`, '', o)
}

async function finishes(id: string, outcome: string, evidence: string, context: string, o: Options, report?: RunReport): Promise<unknown> {
  const summary = evidence ? await summarize(id, context, o) : null
  return { state: 'done', outcome, evidence, ...(summary ? { summary } : {}), ...(report ? { report } : {}) }
}

/** Claude stops the same way after a question and after a finished task, so the end of the terminal tells them apart. */
async function bareOutcome(handle: string, records: Json[] | null, work: { runs: boolean; holdsFinish: boolean }, o: Options): Promise<unknown> {
  const screen = (await tail(handle, 300)).filter((l) => l.trim() !== '' && !CHROME.test(l)).slice(-60)
  // The footer and the recap change while the session waits, so the key leaves them out, and one question stays one question.
  const lines = withoutRecap(screen)
  const key = hash(handle + lines.join('\n'))
  const savedMessage = records && lastAgentText(records)
  const ask = (words: string) => asks(`idle:${key}`, words, summaryContext(`terminal:${handle}`, words, records), o)
  // The end of background work wakes the session, so a finish here would close it too early.
  const finish = async (outcome: string, words: string) =>
    work.holdsFinish ? { state: 'working' } : finishes(`done:${key}`, outcome, words, summaryContext(`terminal:${handle}`, words, records), o)
  if (o.outcome_pattern) {
    const pattern = new RegExp(o.outcome_pattern)
    for (const line of [...lines].reverse()) {
      const m = pattern.exec(line)
      if (m && ['done', 'needs-input', 'failed'].includes(m[1] ?? '')) {
        if (m[1] === 'done') return finish('succeeded', line.trim())
        if (m[1] === 'failed') return finish('failed', line.trim())
        return ask(lastWords(screen, savedMessage))
      }
    }
  }
  // The tool output on the screen above a finished report reads to the model as an open problem.
  const input = savedMessage ?? lines.join('\n')
  // A changed prompt can give another verdict, so it starts a new cache entry.
  const verdictKey = hash(handle + readFileSync(o.outcome_prompt_file, 'utf8') + input)
  const cache = readCache(OUTCOME_CACHE)
  // The model can miss a question under a long report.
  let verdict = endsInQuestion(input) ? 'INPUT' : cache[verdictKey]
  if (!verdict) {
    // A failed call counts as a question, so a run never closes on a guess.
    const ask = async () => { const r = await askModel(o, o.outcome_prompt_file, input, 120_000); return r.code === 0 ? r.stdout.trim() : 'FAILED' }
    const first = await ask()
    const clear = first === 'DONE' || first === 'WAIT'
    // The model sometimes calls a finished report a question. Only an INPUT that it gives twice stays, so the next poll can ask again.
    const sure = clear || (first === 'INPUT' && (await ask()) === 'INPUT')
    verdict = clear ? first : 'INPUT'
    if (sure) writeCache(OUTCOME_CACHE, cache, verdictKey, verdict)
  }
  if (verdict === 'WAIT' && work.runs) return { state: 'working' }
  const words = lastWords(screen, savedMessage)
  if (verdict === 'DONE') return finish('succeeded', clip(words))
  return ask(words)
}

/**
 * The report that the agent wrote to the report path of its run, or null when the file is missing or
 * not valid, or when you typed in the session or it started work after it, because then it describes an earlier stop.
 */
function readReport(handle: string, records: Json[], workStarts: number[]): RunReport | null {
  const path = runs()[handle]?.report_path
  if (!path || !existsSync(path)) return null
  let report: unknown
  try { report = JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
  const writtenAt = statSync(path).mtimeMs
  return isReport(report) && !typedSince(records, writtenAt) && !workStarts.some((t) => t > writtenAt) ? report : null
}

const typedSince = (records: Json[], atMs: number): boolean =>
  records.some((r) => userText(r) !== null && Date.parse(String(r.timestamp)) > atMs)

function fromReport(handle: string, report: RunReport, records: Json[] | null, o: Options): Promise<unknown> {
  if (report.status === 'needs_input') {
    const question = report.question!
    return asks(`report:${hash(handle + question)}`, question, summaryContext(handle, question, records), o, report)
  }
  const said = clip((records ? lastAgentText(records) : null) ?? '')
  return finishes(`report:${hash(handle + report.status + said)}`, report.status, said, summaryContext(handle, said, records), o, report)
}

const isGone = (show: Json): boolean => {
  const t = show.result?.terminal
  // Orca keeps a record of a closed terminal for some time, with an exit cause.
  return show.error?.code === 'terminal_handle_stale' || (!!t && (t.connected === false || t.exitCause != null))
}

const waitIdle = (handle: string): Promise<Json> =>
  orca(['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '1500'])

const waitsOnTool = (t: Json) => ({ state: 'needs_input', question: { id: `wait:${hash(JSON.stringify(t.agentWait))}`, text: 'a tool waits for you' } })

/** The state of a session that ended its turn. A reported question always wins. */
async function idleState(handle: string, o: Options, records = savedRecords(`terminal:${handle}`)): Promise<unknown> {
  const run = `terminal:${handle}`
  const workStarts = runningWork(records ?? [])
  const report = readReport(run, records ?? [], workStarts)
  if (report?.status === 'needs_input') return fromReport(run, report, records, o)
  const runs = workStarts.length > 0
  const last = lastSaid(records ?? [])
  if (last?.isApiErrorMessage === true) {
    // Claude Code continues the session itself when a usage limit resets.
    return runs || last.apiError === 'usage_limit_reached' ? { state: 'working' } : asksAfterError(handle, last, o)
  }
  const idleMs = Date.now() - Date.parse(String(records?.findLast((r) => r.timestamp)?.timestamp))
  // A server that the agent left running must not keep a finished run open without end.
  const holdsFinish = runs && !(idleMs >= (o.finish_hold_min ?? Infinity) * 60_000)
  if (!report || (last && endsInQuestion(agentText(last) ?? ''))) return bareOutcome(handle, records, { runs, holdsFinish }, o)
  return holdsFinish ? { state: 'working' } : fromReport(run, report, records, o)
}

async function pollTerminal(handle: string, o: Options): Promise<unknown> {
  const show = await orca(['terminal', 'show', '--terminal', handle])
  if (isGone(show)) return forget(`terminal:${handle}`, { state: 'stopped' })
  const t = show.result?.terminal
  if (!t) return { state: 'unknown' }
  // A terminal whose tab the user closed still runs, so it keeps its state and waits for the user like any other.
  if (t.agentWait != null) return waitsOnTool(t)
  const wait = await waitIdle(handle)
  if (wait.ok !== false) return idleState(handle, o)
  switch (wait.error?.code) {
    // A redraw of the screen also counts as activity, so a question stays while the saved session shows no new turn.
    // A finished session stays `working`, because the activity can be a reply that you type, and an idle one closes.
    case 'timeout': {
      const records = savedRecords(`terminal:${handle}`)
      const state = turnEnded(records ?? []) ? await idleState(handle, o, records) : null
      return isObject(state) && state.state === 'needs_input' ? state : { state: 'working' }
    }
    case 'terminal_handle_stale': return forget(`terminal:${handle}`, { state: 'stopped' })
    default: return { state: 'unknown' }
  }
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
  for (const file of sessionFiles(handle, run)) {
    mkdirSync(SESSIONS_DIR, { recursive: true })
    renameSync(file, join(SESSIONS_DIR, basename(file)))
    const folder = file.slice(0, -'.jsonl'.length)
    if (existsSync(folder)) renameSync(folder, join(SESSIONS_DIR, basename(folder)))
  }
  if (run.report_path) rmSync(run.report_path, { force: true })
  delete all[handle]
  writeFileSync(RUNS_FILE, JSON.stringify(all))
  return answer
}

/** Claude saves the command `/name` of a plugin as `/plugin:name`. */
const withoutPlugin = (prompt: string): string => prompt.replace(/^\/[\w-]+:/, '/')

/** The saved Claude sessions of a run, found by their first prompt. */
function sessionFiles(handle: string, run: RunRecord): string[] {
  const project = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', run.workdir.replace(/[^A-Za-z0-9]/g, '-'))
  const [kind, id] = split(handle)
  // A worker's first prompt is Orca's brief, which names its dispatch.
  const brief = new RegExp(`--dispatch-id ${id.replace(/[^\w-]/g, '')}(?![\\w-])`)
  const mine = (prompt: string) => (kind === 'worker' ? brief.test(prompt) : prompt === run.spec || withoutPlugin(prompt) === run.spec)
  const files = existsSync(project) ? readdirSync(project).filter((f) => f.endsWith('.jsonl')).map((f) => join(project, f)) : []
  return files.filter((f) => {
    const prompt = firstPrompt(f)
    return prompt !== null && mine(prompt)
  })
}

const SAVED_TAIL_BYTES = 4 * 1024 * 1024

/** The records of the newest saved session of a run, oldest first, or null. */
function savedRecords(handle: string): Json[] | null {
  const run = runs()[handle]
  if (!run) return null
  const file = sessionFiles(handle, run).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).at(-1)
  if (!file) return null
  const size = statSync(file).size
  const start = Math.max(0, size - SAVED_TAIL_BYTES)
  const fd = openSync(file, 'r')
  const buffer = Buffer.alloc(size - start)
  readSync(fd, buffer, 0, buffer.length, start)
  closeSync(fd)
  const records: Json[] = []
  // A read that starts inside the file cuts its first line, which then does not parse.
  for (const line of buffer.toString('utf8').split('\n')) {
    try { records.push(JSON.parse(line) as Json) } catch { continue }
  }
  return records
}

/** True when Claude Code recorded the end of a turn, and neither you nor the agent wrote anything after it. */
const turnEnded = (records: Json[]): boolean =>
  records.findLast((r) => r.type === 'user' || r.type === 'assistant' || r.subtype === 'turn_duration')?.subtype === 'turn_duration'

/** What the agent said in one record of its main thread, or null. */
function agentText(record: Json): string | null {
  if (record.type !== 'assistant' || record.isSidechain === true || !Array.isArray(record.message?.content)) return null
  return (record.message.content as Json[]).filter((c) => c.type === 'text').map((c) => String(c.text)).join('\n').trim() || null
}

/** What the user typed in one record, or null for tool results, commands, and text that Claude Code adds. */
function userText(record: Json): string | null {
  const content = record.message?.content
  if (record.type !== 'user' || record.isMeta === true || record.isSidechain === true || typeof content !== 'string') return null
  return /^\s*<(command-|local-command|system-reminder|task-notification)/.test(content) ? null : content.trim() || null
}

const lastAgentText = (records: Json[]): string | null =>
  records.map(agentText).findLast((t) => t !== null) ?? null

/** True when the last line of the text ends in a question mark, with or without Markdown marks after it. */
const endsInQuestion = (text: string): boolean => /\?[\s*_`"')\]]*$/.test(text)

/** The last record in which the agent or the user said something. An API error is a record of the agent. */
const lastSaid = (records: Json[]): Json | undefined => records.findLast((r) => agentText(r) !== null || userText(r) !== null)

/** The start times of the background commands, monitors and subagents that the session started, and that did not end yet. */
function runningWork(records: Json[]): number[] {
  const running = new Map<string, number>()
  for (const record of records) {
    const result = record.toolUseResult
    const monitor = typeof result?.persistent === 'boolean' ? result.taskId : undefined
    const started = result?.backgroundTaskId ?? monitor ?? (result?.isAsync === true ? result.agentId : result?.resumedAgentId)
    if (started) running.set(String(started), Date.parse(String(record.timestamp)))
    if (result?.task_id) running.delete(String(result.task_id))
    const notice = record.content ?? record.attachment?.prompt ?? record.message?.content
    if (typeof notice !== 'string') continue
    for (const part of notice.split('<task-notification>').slice(1)) {
      // A monitor also sends a notification for each event, with no status, while it still runs.
      if (part.includes('<status>')) running.delete(/<task-id>([^<]*)<\/task-id>/.exec(part)?.[1] ?? '')
    }
  }
  return [...running.values()]
}

const TURNS_CHARS = 6000

/** The last turns of the session, oldest first, as many as fit in TURNS_CHARS. The last turn always fits, cut at its start. */
function recentTurns(records: Json[]): string {
  const turns: string[] = []
  let size = 0
  for (const record of [...records].reverse()) {
    const agent = agentText(record)
    const user = agent === null ? userText(record) : null
    if (agent === null && user === null) continue
    const turn = agent !== null ? `Claude: ${agent}` : `User: ${user}`
    if (turns.length && size + turn.length > TURNS_CHARS) break
    turns.unshift(turn.slice(-TURNS_CHARS))
    size += turn.length
  }
  return turns.join('\n\n')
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
  const [list, workers] = await Promise.all([orca(['terminal', 'list', '--worktree', `path:${workdir}`]), orca(['orchestration', 'worker-list'])])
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
      if ((await waitIdle(handle)).ok === false) continue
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

await serve({
  start: (r) => start(r),
  poll: async (r) => {
    const [kind, id] = split(String(r.handle))
    return kind === 'worker' ? pollWorker(id) : pollTerminal(id, (r.options ?? {}) as Options)
  },
  stop: (r) => stop(String(r.handle)),
  transcript: (r) => transcript(String(r.handle)),
  strays: async (r) => ({ sessions: (await untracked(String(r.workdir), (r.keep as string[] | undefined) ?? [])).map(({ title, idle_min }) => ({ title, idle_min })) }),
  sweep: (r) => sweep(String(r.workdir), (r.keep as string[] | undefined) ?? [], Number(r.idle_min)),
  ready: async () => { await ready(); return { ok: true } }
})
