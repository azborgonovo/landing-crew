// The engine side of every port: the interfaces that modules use, and the client that runs an
// adapter program with one JSON request on stdin and one JSON answer on stdout.
import { spawn } from 'node:child_process'
import { AdapterError, type AdapterErrorKind, type RunReport, type Signal } from '../core/index.ts'

export interface PollAnswer {
  cursor: unknown
  signals: Signal[]
}

export interface InputPort {
  name: string
  poll(sinceCursor: unknown): Promise<unknown>
}

/** The runtime starts one agent session in `workdir`, with `spec` as its first prompt. */
export interface RunSpec {
  spec: string
  workdir: string
  title: string
  /** The file where the spec asks the agent to write its report. */
  report_path?: string
}

/** `lost`: the run stopped, but the runtime lost its window, so nobody can answer it. */
export type RunState = 'working' | 'needs_input' | 'done' | 'lost' | 'stopped' | 'unknown'

export interface RunPoll {
  state: RunState
  outcome?: 'succeeded' | 'failed'
  evidence?: string
  /** For done: two short sentences on what the run did, when the runtime gives them. */
  summary?: string
  /** What the run waits on. Its id is stable while the same question waits. You answer it in the session. */
  /** `summary`, when the runtime gives one, says in two short sentences where the work stands and what the run waits for. */
  question?: { id: string; text: string; summary?: string }
  /** The report that the agent wrote, when the runtime read a valid one. */
  report?: RunReport
}

/** An agent session in the work folder that no open run owns. */
export interface StraySession {
  title: string
  text: string
  closed: boolean
}

/** An agent session in the work folder that no open run owns, and the minutes since its last output. */
export interface UntrackedSession {
  title: string
  idle_min: number
}

export interface RuntimePort {
  start(spec: RunSpec): Promise<{ handle: string }>
  poll(handle: string): Promise<RunPoll>
  stop(handle: string): Promise<void>
  transcript(handle: string): Promise<string>
  /** Closes each idle agent session in the work folder that no handle in `keep` owns. */
  sweep(workdir: string, keep: string[], idleMin: number): Promise<StraySession[]>
  /** Lists the agent sessions in the work folder that no handle in `keep` owns, and closes nothing. */
  strays(workdir: string, keep: string[]): Promise<UntrackedSession[]>
}

export interface NotifyPort {
  notify(title: string, text: string): Promise<void>
}

export interface CallOptions {
  timeoutMs: number
  env?: Record<string, string>
}

const ERROR_KINDS: AdapterErrorKind[] = ['auth', 'unavailable', 'invalid']

/** Runs an adapter program once. A `.ts` or `.js` program runs on this Node. */
export function callAdapter(program: string, request: unknown, options: CallOptions): Promise<unknown> {
  const script = /\.(ts|mts|js|mjs)$/.test(program)
  const child = spawn(script ? process.execPath : program, script ? [program] : [], {
    env: { ...process.env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  return new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, options.timeoutMs)
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { err += d.toString() })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new AdapterError('unavailable', `${program}: ${e.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) return reject(new AdapterError('unavailable', `${program} took longer than ${options.timeoutMs} ms`))
      let answer: unknown
      try {
        answer = JSON.parse(out)
      } catch {
        return reject(new AdapterError(code === 0 ? 'invalid' : 'unavailable',
          `${program} gave no JSON answer (exit ${code}): ${(err || out).trim().slice(0, 500)}`))
      }
      const error = (answer as { error?: { kind?: string; detail?: string } }).error
      if (error) {
        const kind = ERROR_KINDS.includes(error.kind as AdapterErrorKind) ? (error.kind as AdapterErrorKind) : 'invalid'
        return reject(new AdapterError(kind, error.detail ?? 'no detail'))
      }
      if (code !== 0) return reject(new AdapterError('invalid', `${program} exited ${code} without an error answer`))
      resolve(answer)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(request))
  })
}

/** `kinds` are the signal kinds that the engine uses, so a source can skip the work for the others. */
export function inputPort(name: string, program: string, options: Record<string, unknown>, call: CallOptions, kinds: string[] = []): InputPort {
  return { name, poll: (since_cursor) => callAdapter(program, { op: 'poll', since_cursor, kinds, options }, call) }
}

export function runtimePort(program: string, options: Record<string, unknown>, call: CallOptions): RuntimePort {
  const ask = (request: Record<string, unknown>) => callAdapter(program, { ...request, options }, call)
  return {
    start: async (spec) => (await ask({ op: 'start', ...spec })) as { handle: string },
    poll: async (handle) => (await ask({ op: 'poll', handle })) as RunPoll,
    stop: async (handle) => void (await ask({ op: 'stop', handle })),
    transcript: async (handle) => ((await ask({ op: 'transcript', handle })) as { text: string }).text,
    sweep: async (workdir, keep, idle_min) => ((await ask({ op: 'sweep', workdir, keep, idle_min })) as { sessions: StraySession[] }).sessions,
    strays: async (workdir, keep) => ((await ask({ op: 'strays', workdir, keep })) as { sessions: UntrackedSession[] }).sessions
  }
}

export function notifyPort(program: string, call: CallOptions): NotifyPort {
  return { notify: async (title, text) => void (await callAdapter(program, { op: 'notify', title, text }, call)) }
}
