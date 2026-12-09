// What every adapter program shares: one JSON request on stdin, one JSON answer on stdout, the
// error shape, and running a product CLI. LANDING_CREW_BIN_<NAME> replaces a CLI, for tests.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'

export type ErrorKind = 'auth' | 'unavailable' | 'invalid'

export class Failure extends Error {
  kind: ErrorKind
  constructor(kind: ErrorKind, detail: string) {
    super(detail)
    this.kind = kind
  }
}

type Request = Record<string, unknown>

/** Answers one request with the handler of its `op`. */
export async function serve(ops: Record<string, (request: Request) => Promise<unknown>>): Promise<void> {
  let answer: unknown
  let code = 0
  try {
    const input = await text(process.stdin)
    let request: Request
    try {
      request = JSON.parse(input || '{}') as Request
    } catch {
      throw new Failure('invalid', 'the request is not JSON')
    }
    const handler = Object.hasOwn(ops, String(request.op)) ? ops[String(request.op)] : undefined
    if (!handler) throw new Failure('invalid', `unknown op ${String(request.op)}`)
    answer = await handler(request)
  } catch (err) {
    const kind = err instanceof Failure ? err.kind : 'unavailable'
    answer = { error: { kind, detail: (err as Error).message } }
    code = 1
  }
  process.stdout.write(JSON.stringify(answer))
  process.exitCode = code
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs a CLI. A replacement that ends in .ts or .js runs on this Node. */
export function exec(name: string, args: string[], options: { input?: string; timeoutMs?: number; cwd?: string } = {}): Promise<ExecResult> {
  const override = process.env[`LANDING_CREW_BIN_${name.toUpperCase()}`]
  const program = override ?? name
  const script = /\.(ts|mts|js|mjs)$/.test(program)
  return new Promise((resolve) => {
    const child = spawn(script ? process.execPath : program, script ? [program, ...args] : args, {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(options.cwd ? { cwd: options.cwd } : {})
    })
    let stdout = ''
    let stderr = ''
    const timer = options.timeoutMs ? setTimeout(() => child.kill(), options.timeoutMs) : null
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({ code: 127, stdout, stderr: `${name}: ${e.message}` })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(options.input ?? '')
  })
}

/** Splits text that holds JSON values one after another, as `glab api --paginate` prints pages. */
export function parseJsonStream(text: string): unknown[] {
  const values: unknown[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      if (depth === 0) start = i
    } else if (ch === '[' || ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === ']' || ch === '}') {
      depth--
      if (depth === 0) values.push(JSON.parse(text.slice(start, i + 1)))
    }
  }
  return values
}

export const utc = (value: unknown, fallback: string): string => {
  const ms = typeof value === 'string' || typeof value === 'number' ? Date.parse(String(value)) : NaN
  return Number.isNaN(ms) ? fallback : new Date(ms).toISOString()
}

/** The folder where an adapter keeps its own files, such as a terminal handle. */
export function stateDir(adapter: string): string {
  const dir = join(process.env.LANDING_CREW_ADAPTER_STATE ?? join(process.cwd(), 'state', 'adapters'), adapter)
  mkdirSync(dir, { recursive: true })
  return dir
}
