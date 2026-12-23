import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { callApi, CALLS } from '../src/api/index.ts'
import { judge } from '../src/autonomy/index.ts'
import { defaults } from '../src/config/index.ts'
import { checkCard, checkUnitView, envelope, stableId, type Envelope, type Intent, type UnitView } from '../src/core/index.ts'
import { Store } from '../src/store/index.ts'
import { registerProjections } from '../src/wiring/index.ts'
import { at, change, leaseReleased, policy, recv, runFinished, runStarted, tempDir } from './helpers.ts'

const c = change()

async function storeWith(events: Envelope[]): Promise<Store> {
  const store = new Store(tempDir())
  registerProjections(store, { ...structuredClone(defaults), adapters: {} }, () => at(10))
  await store.withLock(() => {
    store.append(events)
    store.saveProjections(events)
  })
  return store
}

function withCard(): { events: Envelope[]; id: string } {
  const intent: Intent = { id: stableId('intent', 'merge'), kind: 'merge', unit: c.ref, repo: c.repo, url: c.url, refs: [c.ref], signals: ['s'], caused_by: null, reason: 'ready' }
  const opened = judge([intent], [], at(0), policy()).events
  const id = (opened.find((e) => e.type === 'decision.opened')!.payload as { card: { id: string } }).card.id
  return { events: [recv('change.opened', { change: c }), ...opened, runStarted('l1', c.ref, ['rebase'], [])], id }
}

describe('Engine API contract tests', () => {
  test('each_call_matches_schema', async () => {
    const { events } = withCard()
    const store = await storeWith(events)
    const status = await callApi(store, 'status')
    assert.equal(status.ok, true)
    const s = status as unknown as { units: unknown[]; decisions: unknown[]; runs: { lease: string }[]; health: unknown; last_tick: unknown }
    for (const u of s.units) assert.deepEqual(checkUnitView(u), [])
    for (const d of s.decisions) assert.deepEqual(checkCard(d), [])
    assert.deepEqual(s.runs.map((r) => r.lease), ['l1'])
    assert.deepEqual(s.health, { runtime_broken: null })
    for (const call of ['list_units', 'list_decisions', 'list_runs'] as const) assert.equal((await callApi(store, call)).ok, true, call)
  })

  test('every listed call answers', async () => {
    const store = await storeWith([])
    for (const call of CALLS) {
      const answer = await callApi(store, call, {})
      assert.ok('ok' in answer, call)
    }
    assert.match((await callApi(store, 'teleport') as { error: string }).error, /unknown call teleport/)
  })
})

describe('Engine API behavior tests', () => {
  test('answer_appends_event', async () => {
    const { events, id } = withCard()
    const store = await storeWith(events)
    assert.deepEqual(await callApi(store, 'answer', { id, option: 'run', by: 'panel' }), { ok: true, event: 'decision.answered' })
    const last = store.read().at(-1)!
    assert.equal(last.type, 'decision.answered')
    assert.deepEqual(last.payload, { id, option: 'run', by: 'panel' })
    assert.deepEqual((await callApi(store, 'list_decisions') as unknown as { decisions: unknown[] }).decisions, [])
  })

  test('answer_on_closed_card', async () => {
    const { events, id } = withCard()
    const store = await storeWith(events)
    await callApi(store, 'answer', { id, option: 'run' })
    const second = await callApi(store, 'answer', { id, option: 'skip' })
    assert.equal(second.ok, false)
    assert.match((second as { error: string }).error, /no open decision/)
    assert.match((await callApi(store, 'answer', { id: 'nope', option: 'run' }) as { error: string }).error, /no open decision nope/)
  })

  test('an option outside the card is refused', async () => {
    const { events, id } = withCard()
    const store = await storeWith(events)
    assert.match((await callApi(store, 'answer', { id, option: 'maybe' }) as { error: string }).error, /option maybe is not one of/)
  })

  test('stop and pause need a known target', async () => {
    const store = await storeWith(withCard().events)
    assert.equal((await callApi(store, 'stop', { lease: 'l1' })).ok, true)
    assert.equal((await callApi(store, 'stop', { lease: 'l9' })).ok, false)
    assert.equal((await callApi(store, 'pause', { unit: 'unit:none' })).ok, false)
  })

  test('complete marks a run that waits for your review, and refuses any other run', async () => {
    const store = await storeWith([recv('change.opened', { change: c }), runStarted('l1', c.ref, ['address-comments'], []), runFinished('l1', 'succeeded', '', at(1), true), runStarted('l2', 'unit:other', ['rebase'], [])])
    assert.deepEqual(await callApi(store, 'complete', { lease: 'l1' }), { ok: true, event: 'run.completed' })
    assert.equal(store.projection<{ lease: string; status: string }[]>('runs').find((r) => r.lease === 'l1')!.status, 'finished')
    assert.match((await callApi(store, 'complete', { lease: 'l1' }) as { error: string }).error, /does not wait for your review/)
    assert.match((await callApi(store, 'complete', { lease: 'l2' }) as { error: string }).error, /its status is working/)
    assert.match((await callApi(store, 'complete', { lease: 'l9' }) as { error: string }).error, /no open run/)
  })

  test('close asks for the close of a completed run, and refuses any other run', async () => {
    const store = await storeWith([recv('change.opened', { change: c }), runStarted('l1', c.ref, ['rebase'], []), runFinished('l1', 'succeeded'),
      runStarted('l2', 'unit:other', ['rebase'], []), runStarted('l3', 'unit:third', ['address-comments'], []), runFinished('l3', 'succeeded', '', at(1), true)])
    assert.deepEqual(await callApi(store, 'close', { lease: 'l1' }), { ok: true, event: 'run.close_requested' })
    assert.deepEqual(store.read().at(-1)!.payload, { lease: 'l1' })
    assert.match((await callApi(store, 'close', { lease: 'l2' }) as { error: string }).error, /its status is working/)
    assert.match((await callApi(store, 'close', { lease: 'l3' }) as { error: string }).error, /its status is review/)
    assert.match((await callApi(store, 'close', { lease: 'l9' }) as { error: string }).error, /no open run/)
  })

  test('status gives each run the work item of its unit', async () => {
    const item = { key: 'PROJ-1', url: 'https://tracker.example/browse/PROJ-1', title: 'A thing' }
    const store = await storeWith([
      recv('item.created', { item, triaged: false }, { refs: ['item:jira/PROJ-1'] }),
      runStarted('l2', 'item:jira/PROJ-1', ['triage'], [], { url: item.url }),
      recv('change.opened', { change: c }),
      runStarted('l1', c.ref, ['rebase'], [], { url: c.url })
    ])
    const runs = (await callApi(store, 'status') as unknown as { runs: { lease: string; item_url: string | null }[] }).runs
    assert.deepEqual(runs.map((r) => [r.lease, r.item_url]), [['l2', item.url], ['l1', null]])
  })

  test('a unit that your own work holds back is listed with the reason', async () => {
    const store = await storeWith([recv('change.opened', { change: c }),
      envelope('intent.blocked', at(1), [], { unit: c.ref, reason: 'app has uncommitted changes' })])
    const units = (await callApi(store, 'status') as unknown as { units: { id: string; blocked: unknown }[] }).units
    const unit = units.find((u) => u.id === c.ref)!
    assert.deepEqual(unit.blocked, { reason: 'app has uncommitted changes', since: at(1) })
    assert.deepEqual(checkUnitView(unit), [])
  })

  test('a unit that waits for an open session is listed with the reason until the session closes', async () => {
    const waiting = [recv('change.opened', { change: c }), runStarted('l1', c.ref, ['address-comments'], [], { url: c.url }),
      envelope('intent.blocked', at(1), [], { unit: c.ref, reason: 'it waits for the open session', leases: ['l1'] })]
    const blocked = async (events: Envelope[]) => {
      const units = (await callApi(await storeWith(events), 'status') as unknown as { units: UnitView[] }).units
      const unit = units.find((u) => u.id === c.ref)!
      assert.deepEqual(checkUnitView(unit), [])
      return unit.blocked
    }
    assert.deepEqual(await blocked(waiting), { reason: 'it waits for the open session', since: at(1) })
    assert.equal(await blocked([...waiting, leaseReleased('l1', at(2))]), null)
    const both = envelope('intent.blocked', at(1), [], { unit: c.ref, reason: 'it waits for the open sessions', leases: ['l1', 'l2'] })
    assert.deepEqual(await blocked([...waiting, both, leaseReleased('l1', at(2))]), { reason: 'it waits for the open sessions', since: at(1) })
    const another = [runStarted('l2', c.ref, ['address-comments'], [], { url: change({ n: 2 }).url, at: at(1) }), leaseReleased('l2', at(2))]
    assert.deepEqual(await blocked([...waiting, ...another]), { reason: 'it waits for the open session', since: at(1) })
  })

  test('retry records the unit only when it is in production', async () => {
    const deployed = [recv('change.merged', { change: c, sha: 'a', merged_at: at(1) }, { received: at(1) }),
      recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { received: at(2), at: at(2), refs: [c.ref, 'deploy:production@d1'] })]
    const store = await storeWith(deployed)
    assert.deepEqual(await callApi(store, 'retry', { unit: c.ref }), { ok: true, event: 'unit.retried' })
    assert.deepEqual(store.read().at(-1)!.payload, { unit: c.ref })
    assert.match((await callApi(store, 'retry', { unit: 'unit:none' }) as { error: string }).error, /no unit unit:none/)
    const inReview = await storeWith([recv('change.opened', { change: c })])
    assert.match((await callApi(inReview, 'retry', { unit: c.ref }) as { error: string }).error, /is at IN_REVIEW/)
  })

  test('status lists every unit with all, and only the active units without it', async () => {
    const quiet = change({ n: 2 })
    const store = await storeWith([recv('change.opened', { change: c }), recv('change.closed', { change: quiet })])
    const ids = async (args: Record<string, unknown>) =>
      ((await callApi(store, 'status', args)) as unknown as { units: { id: string }[] }).units.map((u) => u.id).sort()
    assert.deepEqual(await ids({}), [c.ref])
    assert.deepEqual(await ids({ all: true }), [c.ref, quiet.ref].sort())
  })

  test('no_adapter_calls', async () => {
    const store = await storeWith([])
    const before = process.env.PATH
    process.env.PATH = ''
    try {
      assert.equal((await callApi(store, 'status')).ok, true)
    } finally {
      process.env.PATH = before
    }
  })
})
