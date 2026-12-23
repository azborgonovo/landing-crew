import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { defaults, type Config } from '../src/config/index.ts'
import type { Instant, Signal, SignalReceived, Step } from '../src/core/index.ts'
import { SESSION_SCOPE_FILE, tick, type Engine } from '../src/loop/index.ts'
import type { InputPort } from '../src/ports/index.ts'
import { LAST_TICK } from '../src/store/index.ts'
import { buildEngine } from '../src/wiring/index.ts'
import { at, change, FakeRuntime, tempDir } from './helpers.ts'

const CLI = fileURLToPath(new URL('../bin/landing-crew', import.meta.url))
const c = change()

const config = (steps: Record<string, Step> = {}): Config => ({ ...structuredClone(defaults), adapters: {}, steps: { ...structuredClone(defaults.steps), ...steps } })

const signal = (id: string, kind: string, data: Record<string, unknown>, when: Instant): Signal =>
  ({ id, source: 'test', kind, refs: [c.ref], actor: 'someone', at: when, data })

/** An input port that answers each poll with the next batch. */
function script(batches: Signal[][]): InputPort {
  let n = 0
  return { name: 'codeHost', poll: async () => ({ cursor: n, signals: batches[n++] ?? [] }) }
}

function engine(o: { inputs?: InputPort[]; runtime?: FakeRuntime | null; now?: () => Instant; dir?: string; steps?: Record<string, Step> } = {}): Engine {
  const e = buildEngine(config(o.steps), o.dir ?? tempDir())
  return { ...e, inputs: o.inputs ?? [], runtime: o.runtime === undefined ? new FakeRuntime() : o.runtime, notify: null, now: o.now ?? (() => at(0)) }
}

const types = (e: Engine) => e.store.read().map((x) => x.type)

const opened = signal('s0', 'change.opened', { change: c }, at(0))
const needsRebase = (id: string, when: Instant) => signal(id, 'change.needs_rebase', { change: c, sha: 'abc1234', shared: false }, when)

describe('Loop unit tests', () => {
  test('first tick records a baseline and starts nothing', async () => {
    const runtime = new FakeRuntime()
    const e = engine({ inputs: [script([[needsRebase('s1', at(0))]])], runtime })
    await tick(e)
    assert.equal(runtime.ops('start').length, 0)
    assert.deepEqual(JSON.parse(readFileSync(e.store.publishedPath(SESSION_SCOPE_FILE), 'utf8')), { workspaces: e.sessionScope })
    assert.equal(e.store.getMeta(LAST_TICK), at(0))
  })

  test('a signal of a unit step that waits behind a run on a merge request starts its step after that run', async () => {
    const mr = change({ branch: 'PROJ-7-login' })
    const item = { key: 'PROJ-7', url: 'https://tracker.example/browse/PROJ-7', title: 'Login' }
    const runtime = new FakeRuntime()
    let now = at(0)
    const inputs = [script([[], [
      signal('s1', 'change.opened', { change: mr }, at(1)),
      { ...signal('s2', 'item.defined', { item, criteria: 1 }, at(1)), refs: ['item:jira/PROJ-7'] },
      signal('s3', 'review.submitted', { change: mr, threads: 2 }, at(1)),
      signal('s4', 'deploy.succeeded', { change: mr, env: 'staging', sha: 'd1' }, at(1))
    ]])]
    const smoke: Step = {
      description: 'When a deploy to staging succeeds, run the smoke test.', on: { signal: 'deploy.succeeded', freshSinceRun: true },
      where: { 'signal.data.env': 'staging' }, run: '/smoke-test {url}', session: 'alone', autonomy: { start: 'auto' }
    }
    const e = engine({ inputs, runtime, now: () => now, steps: { smoke } })
    for (const min of [0, 5, 10, 15]) {
      now = at(min)
      if (min === 10) runtime.polls.set('h1', { state: 'stopped' })
      await tick(e)
    }
    const specs = runtime.ops('start').map((s) => (s.args[0] as { spec: string }).spec.split('\n')[0])
    assert.deepEqual(specs, [`/address-pr-comments ${mr.url}`, `/smoke-test ${item.url}`])
  })

  test('two_ticks_same_result', async () => {
    const runtime = new FakeRuntime()
    let now = at(0)
    const e = engine({ inputs: [script([[], [opened, needsRebase('s1', at(1))], [needsRebase('s1', at(1))]])], runtime, now: () => now })
    await tick(e)
    now = at(5)
    await tick(e)
    assert.equal(runtime.ops('start').length, 1)
    const after = types(e).length
    now = at(6)
    await tick(e)
    assert.equal(runtime.ops('start').length, 1)
    assert.ok(types(e).length >= after)
  })

  test('late_tick_catches_up', async () => {
    const runtime = new FakeRuntime()
    let now = at(0)
    const e = engine({ inputs: [script([[], [opened, needsRebase('s1', at(1))]])], runtime, now: () => now })
    await tick(e)
    now = at(600)
    await tick(e)
    const spec = (runtime.ops('start')[0]!.args[0] as { spec: string }).spec
    assert.match(spec, /^\/update-branch /)
  })

  test('step_error_stops_tick', async () => {
    const e = engine({ inputs: [script([[opened]])] })
    const broken = { ...e, steps: null as never }
    await assert.rejects(tick(broken))
    assert.equal(e.store.getMeta(LAST_TICK), undefined)
    assert.equal(existsSync(join(e.store.stateDir, 'engine.lock')), false)
  })

  test('configuration errors stop the tick', async () => {
    const e = { ...engine(), configErrors: ['skills.rebase has no {url}'] }
    await assert.rejects(tick(e), /skills.rebase has no \{url\}/)
  })
})

describe('Loop boundary tests', () => {
  test('lock_held_by_other_process', async () => {
    const e = engine()
    writeFileSync(join(e.store.stateDir, 'engine.lock'), JSON.stringify({ pid: process.ppid, at: at(0) }))
    assert.deepEqual(await tick(e), { status: 'skipped', appended: 0 })
    assert.equal(e.store.getMeta(LAST_TICK), undefined)
  })
})

describe('Loop contract tests', () => {
  test('the engine polls a source of your own, keeps its cursor, and takes its first poll as the baseline', async () => {
    const own = fileURLToPath(new URL('./fixtures/own-source.mjs', import.meta.url))
    const base = config()
    const off = Object.fromEntries(Object.entries(base.sources).map(([name, s]) => [name, { ...s, enabled: false }]))
    const e = {
      ...buildEngine({
        ...base,
        sources: { ...off, alerts: { program: own, options: { base_url: 'https://alerts.example' } } },
        steps: { ...base.steps, 'investigate-alert': { description: 'Investigate an alert.', on: { signal: 'alert.fired' } } }
      }, tempDir()),
      runtime: null, notify: null
    }
    await tick({ ...e, now: () => at(0) })
    await tick({ ...e, now: () => at(5) })
    const received = e.store.read().filter((x) => x.type === 'signal.received').map((x) => x.payload as SignalReceived)
    assert.deepEqual(received.map((r) => [r.signal.id, r.baseline]), [['alerts:1', true], ['alerts:2', false]])
    const data = received[1]!.signal.data as { since: unknown; options: unknown; kinds: string[] }
    assert.deepEqual(data.since, { n: 1 })
    assert.deepEqual(data.options, { base_url: 'https://alerts.example' })
    assert.ok(data.kinds.includes('alert.fired'))
    assert.deepEqual(e.store.getMeta('cursors'), { alerts: { n: 2 } })
  })

  test('tick_command_contract', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'landing-crew.local.json'), JSON.stringify({
      sources: { codeHost: { enabled: false }, tracker: { enabled: false }, workstation: { enabled: false } }, adapters: { runtime: '', notify: '' }
    }))
    const env = { ...process.env, LANDING_CREW_DATA: dir }
    const ticked = spawnSync(process.execPath, [CLI, 'tick'], { env, encoding: 'utf8' })
    assert.equal(ticked.status, 0, ticked.stderr)
    const status = spawnSync(process.execPath, [CLI, 'api', 'status'], { env, encoding: 'utf8' })
    assert.equal(status.status, 0, status.stderr)
    assert.equal(JSON.parse(status.stdout).ok, true)
    assert.ok(readFileSync(join(dir, 'state', 'meta', `${LAST_TICK}.json`), 'utf8'))
    const bad = spawnSync(process.execPath, [CLI, 'nonsense'], { env, encoding: 'utf8' })
    assert.equal(bad.status, 2)
  })
})
