import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { checkIntent, checkUnitView, envelope, type Envelope } from '../src/core/index.ts'
import { buildModel, plan, projectUnits, unitState } from '../src/delivery/index.ts'
import { at, change, deliveryConfig, recv, runFinished, runStarted } from './helpers.ts'

const cfg = deliveryConfig()
const stateOf = (events: Envelope[], unit: string, now = at(10_000), config = cfg) =>
  unitState(buildModel(events, config).units.get(unit)!, now, config)

const merged = (c: ReturnType<typeof change>, min = 1) =>
  recv('change.merged', { change: c, sha: `sha${c.ref.slice(-1)}`, merged_at: at(min) }, { received: at(min) })
const deployed = (c: ReturnType<typeof change>, min = 2) =>
  recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { received: at(min), at: at(min), refs: [c.ref, 'deploy:production@d1'] })

describe('Delivery unit tests', () => {
  test('merged_requires_all_mrs', () => {
    const a = change({ n: 1, branch: 'PROJ-1-a' })
    const b = change({ n: 2, branch: 'PROJ-1-b' })
    const events = [recv('change.opened', { change: a }), recv('change.opened', { change: b }), merged(a)]
    assert.equal(stateOf(events, 'item:jira/PROJ-1').state, 'IN_REVIEW')
  })

  test('deployed_requires_every_service', () => {
    const a = change({ n: 1, branch: 'PROJ-2-a' })
    const b = change({ n: 1, repo: 'gitlab.example/my-group/api', branch: 'PROJ-2-b' })
    const events = [merged(a), merged(b), deployed(a)]
    assert.equal(stateOf(events, 'item:jira/PROJ-2').state, 'MERGED')
    assert.equal(stateOf([...events, deployed(b, 3)], 'item:jira/PROJ-2').state, 'DEPLOYED')
  })

  test('verifying_without_traffic', () => {
    const c = change()
    const events = [merged(c), deployed(c), runStarted('l1', c.ref, ['verify'], [], { at: at(70) }),
      runFinished('l1', 'succeeded', 'traffic: none', at(80))]
    assert.equal(stateOf(events, c.ref).state, 'VERIFYING')
    const units = projectUnits(events, at(100), cfg)
    assert.equal(units[0]!.next_intent, 'wait')
  })

  test('release_tracked_apart_from_deploy', () => {
    const c = change({ branch: 'PROJ-3' })
    const flags = deliveryConfig({ flags: true })
    const events = [merged(c), deployed(c), runStarted('l1', 'item:jira/PROJ-3', ['verify'], [], { at: at(70) }),
      runFinished('l1', 'succeeded', 'all criteria hold', at(80)),
      recv('flag.changed', { state: 'off' }, { refs: ['item:jira/PROJ-3'], received: at(81) })]
    assert.equal(stateOf(events, 'item:jira/PROJ-3', at(100), flags).state, 'VERIFIED')
    assert.deepEqual(plan(events, at(100), flags).intents.map((i) => i.kind), ['release'])
  })

  test('regressed_after_close', () => {
    const c = change({ branch: 'PROJ-4' })
    const closed = [merged(c), deployed(c), runStarted('l1', 'item:jira/PROJ-4', ['verify'], [], { at: at(70) }),
      runFinished('l1', 'succeeded', 'ok', at(80)), recv('announce.posted', {}, { refs: ['item:jira/PROJ-4'], received: at(81) })]
    assert.equal(stateOf(closed, 'item:jira/PROJ-4', at(80 + 1440 + 1)).state, 'CLOSED')
    const events = [...closed, recv('regression.detected', { fingerprint: 'e1' }, { refs: ['item:jira/PROJ-4'], received: at(3000) })]
    const st = stateOf(events, 'item:jira/PROJ-4', at(3001))
    assert.equal(st.state, 'REGRESSED')
    assert.equal(st.mark, 'regressed after close')
    assert.deepEqual(plan(events, at(3001), cfg).intents.map((i) => i.kind), ['open-regression'])
  })

  test('revert_after_deployed', () => {
    const c = change()
    const events = [merged(c), deployed(c), recv('change.reverted', { change: c }, { received: at(5) })]
    assert.notEqual(stateOf(events, c.ref).state, 'DEPLOYED')
  })

  test('plan_is_pure', () => {
    const c = change()
    const events = [recv('change.opened', { change: c }),
      recv('ci.failed', { change: c, pipeline: 9, failed_jobs: ['lint'], cause: 'own' }, { received: at(1) })]
    assert.equal(JSON.stringify(plan(events, at(5), cfg)), JSON.stringify(plan(events, at(5), cfg)))
  })
})

describe('Delivery contract tests', () => {
  test('intent_matches_schema', () => {
    const c = change()
    const events = [recv('change.opened', { change: c }),
      recv('change.needs_rebase', { change: c, sha: 'abc', shared: false }),
      recv('review.submitted', { change: c, reason: 'review', threads: 2 })]
    const intents = plan(events, at(5), cfg).intents
    assert.ok(intents.length > 0)
    for (const intent of intents) {
      assert.deepEqual(checkIntent(intent), [])
      const text = JSON.stringify(intent)
      assert.doesNotMatch(text, /class|trust|\/update-branch|\/address-pr-comments/)
    }
  })

  test('unit_view_matches_schema', () => {
    const c = change()
    const views = projectUnits([recv('change.opened', { change: c }), merged(change({ n: 2 }))], at(5), cfg)
    assert.equal(views.length, 2)
    for (const v of views) assert.deepEqual(checkUnitView(v), [])
  })

  test('unit_events_use_envelope', () => {
    const out = plan([recv('change.opened', { change: change() })], at(5), cfg)
    const event = out.events.find((e) => e.type.startsWith('unit.'))!
    assert.equal(event.type, 'unit.state_changed')
    assert.deepEqual(Object.keys(event).sort(), ['at', 'id', 'payload', 'refs', 'type'])
  })
})

describe('Delivery boundary tests', () => {
  test('unknown_event_type_ignored', () => {
    const events = [recv('change.opened', { change: change() })]
    const before = plan(events, at(5), cfg)
    const after = plan([...events, { id: '00000000-0000-4000-8000-000000000000', type: 'something.new', at: at(1), refs: [], payload: {} }], at(5), cfg)
    assert.deepEqual(after, before)
  })

  test('mr_without_tracker_key', () => {
    const c = change({ branch: 'fix-typo', title: 'Fix a typo' })
    const model = buildModel([recv('change.opened', { change: c })], cfg)
    assert.deepEqual([...model.units.keys()], [c.ref])
  })
})

describe('Delivery behavior tests', () => {
  test('item_reaches_closed', () => {
    const c = change({ branch: 'PROJ-5' })
    const unit = 'item:jira/PROJ-5'
    const steps: [Envelope[], number, string][] = [
      [[recv('item.created', { item: { key: 'PROJ-5', url: 'https://jira.example/browse/PROJ-5', title: 'x' }, triaged: true }, { refs: [unit] }),
        recv('item.defined', { item: { key: 'PROJ-5' }, criteria: 2 }, { refs: [unit] })], 0, 'DEFINED'],
      [[recv('change.opened', { change: c })], 1, 'IN_REVIEW'],
      [[merged(c, 2)], 2, 'MERGED'],
      [[deployed(c, 3)], 3, 'DEPLOYED'],
      [[runStarted('l1', unit, ['verify'], [], { at: at(70) })], 70, 'VERIFYING'],
      [[runFinished('l1', 'succeeded', 'all criteria hold', at(80))], 80, 'RELEASED'],
      [[recv('announce.posted', {}, { refs: [unit], received: at(90) })], 90, 'ANNOUNCED'],
      [[], 80 + 1440 + 1, 'CLOSED']
    ]
    const events: Envelope[] = []
    for (const [added, min, expected] of steps) {
      events.push(...added)
      assert.equal(stateOf(events, unit, at(min)).state, expected, `at minute ${min}`)
    }
  })

  // The cases of tests/delivery.test.zsh in agent-dispatcher, replayed as events.
  describe('delivery_watcher_parity', () => {
    const verifyCfg = deliveryConfig({ goal: 'VERIFIED' })
    test('a merged MR that reaches production starts a verify session after the delay', () => {
      const c = change()
      const events = [merged(c), deployed(c, 10)]
      assert.deepEqual(plan(events, at(30), verifyCfg).intents, [])
      assert.deepEqual(plan(events, at(71), verifyCfg).intents.map((i) => i.kind), ['verify'])
    })

    test('without a verify skill the MR in production sends one notification and plans nothing', () => {
      const c = change()
      const deployCfg = deliveryConfig({ goal: 'DEPLOYED' })
      const first = plan([merged(c), deployed(c, 10)], at(11), deployCfg)
      assert.deepEqual(first.intents, [])
      assert.equal(first.events.filter((e) => e.type === 'notice.requested').length, 1)
      const second = plan([merged(c), deployed(c, 10), ...first.events], at(12), deployCfg)
      assert.equal(second.events.length, 0)
    })

    test('a project with no production deploy is not followed and is not stuck', () => {
      const c = change()
      const events = [merged(c), recv('deploy.unavailable', { change: c, env: 'production' })]
      const out = plan(events, at(5000), verifyCfg)
      assert.deepEqual(out.intents, [])
      assert.equal(out.events.filter((e) => e.type === 'unit.stuck_digest').length, 0)
    })

    test('MRs stuck before production go into one notification per day', () => {
      const a = change({ n: 1 })
      const b = change({ n: 2 })
      const events = [merged(a), merged(b)]
      const first = plan(events, at(2881), verifyCfg)
      assert.equal(first.events.filter((e) => e.type === 'notice.requested').length, 1)
      const later = plan([...events, ...first.events], at(2900), verifyCfg)
      assert.equal(later.events.filter((e) => e.type === 'notice.requested').length, 0)
    })

    test('a retry plans the verify step again after a failed verify run, once', () => {
      const c = change()
      const signals = (out: { intents: { signals: string[] }[] }) => out.intents[0]!.signals
      const before = [merged(c), deployed(c, 10)]
      const first = plan(before, at(71), verifyCfg)
      const failed = [...before, runStarted('l1', c.ref, ['verify'], signals(first), { at: at(72) }), runFinished('l1', 'failed', '', at(80))]
      assert.equal(stateOf(failed, c.ref, at(90), verifyCfg).mark, 'verify failed')
      assert.deepEqual(plan(failed, at(90), verifyCfg).intents, [])
      const retried = [...failed, envelope('unit.retried', at(100), [], { unit: c.ref })]
      assert.deepEqual(stateOf(retried, c.ref, at(101), verifyCfg), { state: 'DEPLOYED', mark: null, since: at(10) })
      const again = plan(retried, at(101), verifyCfg)
      assert.deepEqual(again.intents.map((i) => i.kind), ['verify'])
      const started = [...retried, runStarted('l2', c.ref, ['verify'], signals(again), { at: at(102) })]
      assert.equal(stateOf(started, c.ref, at(103), verifyCfg).state, 'VERIFYING')
      assert.deepEqual(plan([...started, runFinished('l2', 'failed', '', at(110))], at(111), verifyCfg).intents, [])
    })

    test('a retry plans the verify step of a unit that was in production at the first run', () => {
      const c = change()
      const events = [merged(c), recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { baseline: true, at: at(2) }),
        envelope('unit.retried', at(400), [], { unit: c.ref })]
      assert.deepEqual(plan(events, at(500), verifyCfg).intents.map((i) => i.kind), ['verify'])
    })

    test('an MR already in production at the first run starts no verify session', () => {
      const c = change()
      const events = [merged(c), recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { baseline: true, at: at(2) })]
      assert.deepEqual(plan(events, at(500), verifyCfg).intents, [])
    })
  })

  test('a rebase replaces the pipeline fix, and a shared failure is skipped with a notice', () => {
    const c = change()
    const rebase = recv('change.needs_rebase', { change: c, sha: 'abc1234', shared: false }, { received: at(1) })
    const ci = recv('ci.failed', { change: c, pipeline: 9, failed_jobs: ['lint'], cause: 'own' }, { received: at(1) })
    assert.deepEqual(plan([recv('change.opened', { change: c }), rebase, ci], at(2), cfg).intents.map((i) => i.kind), ['rebase'])
    const shared = recv('ci.failed', { change: c, pipeline: 10, failed_jobs: ['lint'], cause: 'shared' }, { received: at(3) })
    const out = plan([recv('change.opened', { change: c }), shared], at(4), cfg)
    assert.deepEqual(out.intents, [])
    assert.ok(out.events.some((e) => e.type === 'unit.trigger_skipped'))
    assert.ok(out.events.some((e) => e.type === 'notice.requested'))
  })

  test('baseline signals start no work', () => {
    const c = change()
    const events = [recv('change.opened', { change: c }, { baseline: true }),
      recv('ci.failed', { change: c, pipeline: 9, failed_jobs: ['lint'], cause: 'own' }, { baseline: true }),
      recv('review.requested', { change: change({ n: 3, mine: false }) }, { baseline: true })]
    assert.deepEqual(plan(events, at(5), cfg).intents, [])
  })

  test('a started run consumes its signals, and a later failure starts a new fix', () => {
    const c = change()
    const ci = recv('ci.failed', { change: c, pipeline: 9, failed_jobs: ['lint'], cause: 'own' }, { received: at(1) })
    const first = plan([recv('change.opened', { change: c }), ci], at(2), cfg).intents[0]!
    const started = runStarted('l1', first.unit, ['fix-ci'], first.signals, { at: at(3), refs: first.refs })
    assert.deepEqual(plan([recv('change.opened', { change: c }), ci, started], at(4), cfg).intents, [])
    const again = recv('ci.failed', { change: c, pipeline: 11, failed_jobs: ['lint'], cause: 'own' }, { received: at(20) })
    assert.deepEqual(plan([recv('change.opened', { change: c }), ci, started, again], at(21), cfg).intents.map((i) => i.kind), ['fix-ci'])
  })

  test('a paused unit plans nothing', () => {
    const c = change()
    const events = [recv('change.opened', { change: c }), recv('change.needs_rebase', { change: c, sha: 'a', shared: false }),
      { id: '00000000-0000-4000-8000-000000000001', type: 'unit.paused', at: at(0), refs: [], payload: { unit: c.ref } }]
    assert.deepEqual(plan(events, at(1), cfg).intents, [])
  })

  test('a review request plans one review, and comments without unresolved threads are skipped', () => {
    const theirs = change({ n: 7, mine: false })
    assert.deepEqual(plan([recv('review.requested', { change: theirs })], at(1), cfg).intents.map((i) => i.kind), ['review'])
    const c = change()
    const out = plan([recv('change.opened', { change: c }), recv('review.submitted', { change: c, reason: 'review', threads: 0 })], at(1), cfg)
    assert.deepEqual(out.intents, [])
    assert.ok(out.events.some((e) => e.type === 'unit.trigger_skipped'))
  })
})
