// The landing-crew command. Every command except tick, close-finished and tail goes through the
// Engine API, so it reads no Store file itself. Status also asks the runtime for untracked sessions.
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { callApi, type ApiAnswer } from '../api/index.ts'
import { CODE_DIR, dataDir, loadConfig, LOCAL_FILE, withToolPath, type Config } from '../config/index.ts'
import type { DecisionCard, RunView, UnitView } from '../core/index.ts'
import { tick } from '../loop/index.ts'
import type { RuntimePort, UntrackedSession } from '../ports/index.ts'
import { buildEngine } from '../wiring/index.ts'
import { importDispatcherConfig } from './import.ts'

const USAGE = `Usage: landing-crew <command>

  tick [--follow-only]         Run one tick: read signals, plan, and start or follow sessions.
  status [--json] [--all]      Show the units, the decisions and the sessions.
  decisions                    Show the open decision cards.
  answer <card> <option>       Answer a decision card.
  allow <guard-call>           Allow one tool call that the guard stopped. Type it in the session as ! landing-crew allow <guard-call>.
  pause <unit> | resume <unit> Stop or restart the planning for one unit.
  retry <unit>                 Plan the verify step of a deployed unit again, on the next tick.
  stop <lease>                 Stop one session on the next tick.
  close-finished               Close the finished sessions now.
  tail <lease> [lines]         Print the end of one session.
  api <call> [json]            Call the Engine API and print its JSON answer.
  install [--check | --print]  Install the clock job, check the tools, or print the job.
  repair-runtime               Start sessions again after a runtime failure was fixed.
  import-dispatcher <folder>   Write ${LOCAL_FILE} from an agent-dispatcher clone.`

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)))
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ')).join('\n')
}

const age = (at: string): string => {
  const m = Math.floor((Date.now() - Date.parse(at)) / 60_000)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

const target = (url: string | null, fallback: string): string => {
  if (!url) return fallback
  const mr = /\/([^/]+)\/-\/merge_requests\/(\d+)/.exec(url)
  if (mr) return `${mr[1]}!${mr[2]}`
  return url.split('/').pop() ?? url
}

/** The agent sessions in the work folder that no open run owns, or none when the runtime does not answer. */
export async function untrackedSessions(runtime: RuntimePort | null, workdir: string, runs: RunView[]): Promise<UntrackedSession[]> {
  if (!runtime) return []
  try {
    return await runtime.strays(workdir, runs.map((r) => r.handle))
  } catch {
    return []
  }
}

export function showStatus(answer: ApiAnswer, closeAfterIdleMin: number): string {
  if (!answer.ok) return answer.error
  const units = answer.units as UnitView[]
  const decisions = answer.decisions as DecisionCard[]
  const runs = answer.runs as RunView[]
  const untracked = (answer.untracked ?? []) as UntrackedSession[]
  const health = answer.health as { runtime_broken: string | null }
  const parts: string[] = []
  if (health.runtime_broken) parts.push(`Sessions do not start: ${health.runtime_broken}. Fix it, then run: landing-crew repair-runtime\n`)
  parts.push(runs.length || untracked.length
    ? table([['SESSION', 'TARGET', 'KIND', 'STATUS', 'AGE', 'TRIGGER'],
      ...untracked.map((u) => ['-', u.title, 'untracked', `not tracked, a tick closes it after ${closeAfterIdleMin} min without output`,
        `no output for ${u.idle_min} min`, '-']),
      ...runs.map((r) => [r.lease.slice(0, 8), target(r.url, r.unit), r.kinds.join('+'),
        r.question ? `${r.status}: ${(r.summary ?? r.question).slice(0, 80)}` : r.status, age(r.started_at), r.reason || '-'])])
    : 'No open sessions')
  parts.push('')
  parts.push(decisions.length
    ? table([['DECISION', 'QUESTION', 'OPTIONS', 'EXPIRES'],
      ...decisions.map((d) => [d.id.slice(0, 8), d.question.slice(0, 90), `${d.options.join('/')} (default ${d.default})`, d.expires_at.slice(0, 16)])])
    : 'No steps wait to start')
  parts.push('')
  parts.push(units.length
    ? table([['UNIT', 'STATE', 'GOAL', 'NEXT', 'NOTE'],
      ...units.map((u) => [target(u.urls[0] ?? null, u.id), u.state, u.goal, u.next_intent ?? '-',
        [u.paused ? 'paused' : '', u.mark ?? '', u.stuck_since ? `stuck since ${u.stuck_since.slice(0, 16)}` : '',
          u.blocked ? `held back: ${u.blocked.reason}` : ''].filter(Boolean).join(', ') || '-'])])
    : 'No active units')
  if (answer.last_tick) parts.push(`\nLast tick: ${String(answer.last_tick).slice(0, 19)} UTC`)
  return parts.join('\n')
}

/** Finds the card whose id starts with the given prefix, as status prints 8 characters. */
async function cardId(engineDir: string, config: Config, prefix: string): Promise<string> {
  const { store } = buildEngine(config, engineDir)
  const answer = await callApi(store, 'list_decisions')
  if (!answer.ok) return prefix
  const match = (answer.decisions as DecisionCard[]).filter((d) => d.id.startsWith(prefix))
  return match.length === 1 ? match[0]!.id : prefix
}

/** Finds a unit by its id, or by the name that status prints, such as `app!12` or `PROJ-7`. */
export function unitId(units: UnitView[], name: string): string {
  const match = units.filter((u) => u.id === name || u.urls.some((url) => target(url, '') === name))
  return match.length === 1 ? match[0]!.id : name
}

async function leaseId(engineDir: string, config: Config, prefix: string): Promise<string> {
  const { store } = buildEngine(config, engineDir)
  const answer = await callApi(store, 'list_runs')
  if (!answer.ok) return prefix
  const match = (answer.runs as RunView[]).filter((r) => r.lease.startsWith(prefix))
  return match.length === 1 ? match[0]!.lease : prefix
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv
  const dir = dataDir()
  process.env.PATH = withToolPath(process.env.PATH ?? '', dir)
  if (command === 'import-dispatcher') {
    const from = args[0]
    if (!from) return fail('Usage: landing-crew import-dispatcher <agent-dispatcher folder>')
    const file = join(dir, LOCAL_FILE)
    if (existsSync(file)) return fail(`${file} exists. Move it away first, so nothing is overwritten.`)
    writeFileSync(file, `${JSON.stringify(importDispatcherConfig(from), null, 2)}\n`)
    process.stdout.write(`Wrote ${file}. Read it before the first tick.\n`)
    return 0
  }
  if (command === 'install') {
    const r = spawnSync(process.execPath, [join(CODE_DIR, 'adapters/clock/install.ts'), ...args], { stdio: 'inherit' })
    return r.status ?? 1
  }

  const config = loadConfig(dir)
  const engine = buildEngine(config, dir)
  const api = async (call: string, callArgs: Record<string, unknown> = {}) => callApi(engine.store, call, callArgs)
  const done = (answer: ApiAnswer) => {
    if (!answer.ok) return fail(answer.error)
    process.stdout.write('Done. The next tick acts on it.\n')
    return 0
  }

  switch (command) {
    case 'tick': {
      // --follow-only sends answers and follows sessions, and reads no signals and starts nothing.
      await tick(engine, args.includes('--follow-only') ? { followOnly: true, lockWaitMs: 60_000 } : {})
      return 0
    }
    case 'close-finished': {
      // A tick may hold the lock; wait for it, because the person asked for this now.
      await tick(engine, { followOnly: true, closeAfterIdleMin: 0, lockWaitMs: 300_000 })
      return 0
    }
    case 'status': {
      const status = await api('status', { all: args.includes('--all') })
      const answer = status.ok
        ? { ...status, untracked: await untrackedSessions(engine.runtime, engine.dispatch.workdir, status.runs as RunView[]) }
        : status
      if (args.includes('--json')) print(answer)
      else process.stdout.write(`${showStatus(answer, engine.dispatch.closeAfterIdleMin)}\n`)
      return !answer.ok ? 1 : 0
    }
    case 'decisions': {
      const answer = await api('list_decisions')
      print(answer)
      return !answer.ok ? 1 : 0
    }
    case 'answer': {
      if (args.length !== 2) return fail('Usage: landing-crew answer <card> <option>')
      return done(await api('answer', { id: await cardId(dir, config, args[0]!), option: args[1], by: 'cli' }))
    }
    case 'allow': {
      if (args.length !== 1) return fail('Usage: landing-crew allow <guard-call>')
      const answer = await api('allow', { call: args[0] })
      if (!answer.ok) return fail(answer.error)
      // The guard reads the rules file, so write it now and not on the next tick.
      await tick(engine, { followOnly: true, lockWaitMs: 60_000 })
      process.stdout.write(`Allowed the call ${args[0]} for 24 hours. Tell the agent to repeat it.\n`)
      return 0
    }
    case 'pause':
    case 'resume':
    case 'retry': {
      if (args.length !== 1) return fail(`Usage: landing-crew ${command} <unit>`)
      const units = await api('list_units', { all: true })
      const unit = units.ok ? unitId(units.units as UnitView[], args[0]!) : args[0]!
      return done(await api(command, { unit }))
    }
    case 'stop': {
      if (args.length !== 1) return fail('Usage: landing-crew stop <session>')
      return done(await api('stop', { lease: await leaseId(dir, config, args[0]!) }))
    }
    case 'repair-runtime':
      return done(await api('repair_runtime'))
    case 'tail': {
      if (!args[0] || !engine.runtime) return fail('Usage: landing-crew tail <session> [lines]')
      const lease = await leaseId(dir, config, args[0])
      const runs = await api('list_runs')
      const run = !runs.ok ? undefined : (runs.runs as RunView[]).find((r) => r.lease === lease)
      if (!run) return fail(`No open session ${args[0]}`)
      const lines = (await engine.runtime.transcript(run.handle)).split('\n')
      process.stdout.write(`${lines.slice(-Number(args[1] ?? 200)).join('\n')}\n`)
      return 0
    }
    case 'api': {
      if (!args[0]) return fail(USAGE)
      let callArgs: Record<string, unknown> = {}
      try {
        callArgs = args[1] ? (JSON.parse(args[1]) as Record<string, unknown>) : {}
      } catch {
        return fail('The arguments must be one JSON object')
      }
      const answer = await api(args[0], callArgs)
      print(answer)
      return !answer.ok ? 1 : 0
    }
    default:
      return fail(USAGE)
  }
}

function fail(message: string): number {
  process.stderr.write(`${message}\n`)
  return 2
}
