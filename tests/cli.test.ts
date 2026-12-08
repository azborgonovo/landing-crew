import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { showStatus, untrackedSessions } from '../src/cli/index.ts'
import type { RunView } from '../src/core/index.ts'
import { FakeRuntime } from './helpers.ts'

const status = (over: Record<string, unknown> = {}) =>
  ({ ok: true as const, units: [], decisions: [], runs: [], health: { runtime_broken: null }, last_tick: null, ...over })

describe('Status command unit tests', () => {
  test('an untracked session shows in the sessions table', () => {
    const text = showStatus(status({ untracked: [{ title: 'Old review', idle_min: 12 }] }), 30)
    assert.match(text, /-\s+Old review\s+untracked\s+not tracked, a tick closes it after 30 min without output\s+no output for 12 min/)
    assert.doesNotMatch(text, /No open sessions/)
  })

  test('no runs and no untracked sessions show no open sessions', () => {
    assert.match(showStatus(status(), 30), /No open sessions/)
  })

  test('the runtime keeps the handles of the open runs', async () => {
    const runtime = new FakeRuntime()
    runtime.untracked = [{ title: 'Old review', idle_min: 12 }]
    const runs = [{ handle: 'h1' }] as RunView[]
    assert.deepEqual(await untrackedSessions(runtime, '/work/automations', runs), runtime.untracked)
    assert.deepEqual(runtime.ops('strays').map((o) => o.args), [['/work/automations', ['h1']]])
  })

  test('a runtime that does not answer shows no untracked sessions', async () => {
    const runtime = new FakeRuntime()
    runtime.strays = async () => { throw new Error('down') }
    assert.deepEqual(await untrackedSessions(runtime, '/work/automations', []), [])
  })
})
