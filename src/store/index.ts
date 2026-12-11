// The append-only event log, the write lock across processes, and the projections.
// Only this module knows the file layout under the data folder.
import {
  appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  rmSync, statSync, writeFileSync, writeSync
} from 'node:fs'
import { join } from 'node:path'
import { checkEnvelope, type Envelope } from '../core/index.ts'

export type Projector = (events: Envelope[]) => unknown

export class LockBusyError extends Error {}

/** The meta key that holds the time of the last tick. */
export const LAST_TICK = 'last_tick'

const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A lock older than this belongs to a process that hung, so the next process takes it. */
const STALE_LOCK_MS = 30 * 60_000

export class Store {
  readonly dir: string
  readonly stateDir: string
  readonly logsDir: string
  private readonly logFile: string
  private readonly lockFile: string
  private readonly projectors = new Map<string, Projector>()
  private held = false
  /** Problems found the last time the log was read, such as a torn last line. */
  warnings: string[] = []

  constructor(dir: string) {
    this.dir = dir
    this.stateDir = join(dir, 'state')
    this.logsDir = join(dir, 'logs')
    this.logFile = join(this.stateDir, 'events.jsonl')
    this.lockFile = join(this.stateDir, 'engine.lock')
    mkdirSync(join(this.stateDir, 'projections'), { recursive: true })
    mkdirSync(join(this.stateDir, 'meta'), { recursive: true })
    mkdirSync(join(this.logsDir, 'transcripts'), { recursive: true })
  }

  /** Appends the events in one write. Refuses the whole batch when one event has a bad envelope. */
  append(events: Envelope[]): void {
    if (!this.held) throw new Error('append needs the write lock')
    if (events.length === 0) return
    for (const event of events) {
      const problems = checkEnvelope(event)
      if (problems.length) throw new Error(`refused event ${event.type}: ${problems.join('; ')}`)
    }
    const fd = openSync(this.logFile, 'a')
    try {
      writeSync(fd, events.map((e) => JSON.stringify(e) + '\n').join(''))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  /** The events in the order they were written. A half-written last line is left out and reported. */
  read(): Envelope[] {
    this.warnings = []
    if (!existsSync(this.logFile)) return []
    const text = readFileSync(this.logFile, 'utf8')
    const lines = text.split('\n')
    const events: Envelope[] = []
    lines.forEach((line, i) => {
      if (line === '') return
      try {
        events.push(JSON.parse(line) as Envelope)
      } catch {
        const last = i >= lines.length - 2
        this.warnings.push(`${last ? 'ignored a half-written last line' : `ignored a bad line ${i + 1}`} in the event log`)
      }
    })
    return events
  }

  /**
   * Runs fn while this process holds the write lock. Waits up to waitMs for another process,
   * then throws LockBusyError.
   */
  async withLock<T>(fn: () => Promise<T> | T, waitMs = 0): Promise<T> {
    const deadline = Date.now() + waitMs
    for (;;) {
      try {
        writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' })
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        if (this.lockIsStale()) {
          rmSync(this.lockFile, { force: true })
          continue
        }
        if (Date.now() >= deadline) throw new LockBusyError('another process holds the engine lock')
        sleep(100)
      }
    }
    this.held = true
    try {
      return await fn()
    } finally {
      this.held = false
      rmSync(this.lockFile, { force: true })
    }
  }

  private lockIsStale(): boolean {
    try {
      const { pid } = JSON.parse(readFileSync(this.lockFile, 'utf8')) as { pid: number }
      return !alive(pid) || Date.now() - statSync(this.lockFile).mtimeMs > STALE_LOCK_MS
    } catch {
      // A lock file without a pid is one that another process is writing at this moment.
      return false
    }
  }

  registerProjection(name: string, projector: Projector): void {
    this.projectors.set(name, projector)
  }

  /** Rebuilds every registered projection from the given events and saves it. */
  saveProjections(events: Envelope[]): void {
    for (const [name, projector] of this.projectors) this.writeJson(join('projections', `${name}.json`), projector(events))
  }

  /** A saved projection, rebuilt from the log alone when its file is missing. */
  projection<T>(name: string): T {
    const file = join(this.stateDir, 'projections', `${name}.json`)
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as T
    const projector = this.projectors.get(name)
    if (!projector) throw new Error(`no projection named ${name}`)
    return projector(this.read()) as T
  }

  /** Small values that are not events, such as the cursor of an adapter. */
  getMeta<T>(key: string): T | undefined {
    const file = join(this.stateDir, 'meta', `${encodeURIComponent(key)}.json`)
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : undefined
  }

  setMeta(key: string, value: unknown): void {
    this.writeJson(join('meta', `${encodeURIComponent(key)}.json`), value)
  }

  /** Writes a file that another process reads, such as the session scope. Readers never see half of it. */
  publish(name: string, value: unknown): string {
    return this.writeJson(name, value)
  }

  publishedPath(name: string): string {
    return join(this.stateDir, name)
  }

  saveTranscript(name: string, text: string): string {
    const file = join(this.logsDir, 'transcripts', `${name.replace(/[^A-Za-z0-9._-]/g, '_')}.txt`)
    writeFileSync(file, text)
    return file
  }

  log(line: string): void {
    const text = `${new Date().toISOString()} ${line}\n`
    appendFileSync(join(this.logsDir, 'landing-crew.log'), text)
    process.stderr.write(text)
  }

  private writeJson(relative: string, value: unknown): string {
    const file = join(this.stateDir, relative)
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
    renameSync(tmp, file)
    return file
  }
}
