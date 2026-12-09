import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { showStatus, unitId, untrackedSessions } from '../src/cli/index.ts'
import type { RunView, UnitView } from '../src/core/index.ts'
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

  test('a run that needs you shows its question, and a held-back unit shows the reason', () => {
    const run = { lease: 'l1234567', unit: 'u1', kinds: ['fix-ci'], url: null, reason: '', status: 'needs_input', question: 'Push the fix?', started_at: new Date().toISOString() }
    const unit = { id: 'u2', urls: [], state: 'IN_REVIEW', goal: 'DEPLOYED', next_intent: 'rebase', paused: false, mark: null, stuck_since: null,
      blocked: { reason: 'app has uncommitted changes', since: new Date().toISOString() } }
    const text = showStatus(status({ runs: [run], units: [unit] }), 30)
    assert.match(text, /needs_input: Push the fix\?/)
    assert.match(text, /held back: app has uncommitted changes/)
  })

  test('a unit is found by its id, or by the name that status prints', () => {
    const units = [
      { id: 'change:gitlab.example/my-group/app#12', urls: ['https://gitlab.example/my-group/app/-/merge_requests/12'] },
      { id: 'item:jira/PROJ-7', urls: ['https://gitlab.example/my-group/web/-/merge_requests/3', 'https://tracker.example/browse/PROJ-7'] }
    ] as UnitView[]
    assert.equal(unitId(units, 'app!12'), 'change:gitlab.example/my-group/app#12')
    assert.equal(unitId(units, 'PROJ-7'), 'item:jira/PROJ-7')
    assert.equal(unitId(units, 'web!3'), 'item:jira/PROJ-7')
    assert.equal(unitId(units, 'item:jira/PROJ-7'), 'item:jira/PROJ-7')
    assert.equal(unitId(units, 'other!1'), 'other!1')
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
