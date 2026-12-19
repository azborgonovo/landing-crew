import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { checkIntent, checkUnitView, envelope, type Envelope, type Instant } from '../src/core/index.ts'
import { buildModel, isUsed, projectUnits, unitState, type DeliveryConfig } from '../src/delivery/index.ts'
import { plan as planSteps } from '../src/steps/index.ts'
import { at, change, deliveryConfig, recv, runFinished, runStarted, lateStepsOn, stepsWith } from './helpers.ts'
import { deployed, merged, scenarios, type ScenarioName } from './scenarios.ts'

const cfg = deliveryConfig()
const alertCfg = deliveryConfig({ signalKinds: ['alert.fired'] })
const steps = lateStepsOn
const configOf = (name: ScenarioName): DeliveryConfig => deliveryConfig((scenarios[name] as { config?: Partial<DeliveryConfig> }).config)
const plan = (events: Envelope[], now: Instant, config = cfg) => planSteps(events, now, { delivery: config, steps })
const views = (events: Envelope[], now: Instant, config = cfg) => projectUnits(buildModel(events, config), now, config, plan(events, now, config))
/** The plan of a scenario at its time. */
const planOf = (name: ScenarioName) => plan(scenarios[name].events, scenarios[name].now, configOf(name))
const stateOf = (events: Envelope[], unit: string, now = at(10_000), config = cfg) =>
  unitState(buildModel(events, config).units.get(unit)!, now, config)
const kinds = (out: { intents: { kind: string }[] }) => out.intents.map((i) => i.kind)

describe('Delivery unit tests', () => {
  test('merged_requires_all_mrs', () => {
    assert.equal(stateOf(scenarios['an item with one of two MRs merged'].events, 'item:jira/PROJ-1').state, 'IN_REVIEW')
  })

  test('deployed_requires_every_service', () => {
    assert.equal(stateOf(scenarios['an item with one of two services deployed'].events, 'item:jira/PROJ-2').state, 'MERGED')
    assert.equal(stateOf(scenarios['an item with every service deployed'].events, 'item:jira/PROJ-2').state, 'DEPLOYED')
  })

  test('verifying_without_traffic', () => {
    const { events, now } = scenarios['a verify run that found no traffic']
    assert.equal(stateOf(events, change().ref).state, 'VERIFYING')
    assert.equal(views(events, now)[0]!.next_intent, 'wait')
  })

  const verifyReported = (evidence: string, facts?: Record<string, string>) => [
    merged(change()), deployed(change()), runStarted('l1', change().ref, ['verify'], [], { at: at(70) }),
    envelope('run.finished', at(80), ['lease:l1'], { lease: 'l1', outcome: 'succeeded', evidence, report: { status: 'succeeded', ...(facts ? { facts } : {}) } })
  ]

  test('a verify run whose report has the fact traffic none keeps the unit at VERIFYING', () => {
    const st = stateOf(verifyReported('Production had no requests on the change.', { traffic: 'none' }), change().ref)
    assert.deepEqual([st.state, st.mark], ['VERIFYING', 'no traffic yet'])
  })

  test('a verify run whose report has another traffic fact passes VERIFYING, whatever the words of its evidence', () => {
    assert.notEqual(stateOf(verifyReported('No traffic errors.', { traffic: 'some' }), change().ref).state, 'VERIFYING')
  })

  test('a verify run whose report has no traffic fact keeps the unit at VERIFYING if its evidence says no traffic', () => {
    const st = stateOf(verifyReported('Production saw no traffic on the change.'), change().ref)
    assert.deepEqual([st.state, st.mark], ['VERIFYING', 'no traffic yet'])
    assert.notEqual(stateOf(verifyReported('Checked 3 criteria.'), change().ref).state, 'VERIFYING')
  })

  test('a verify run with no report keeps the unit at VERIFYING if its evidence says no traffic', () => {
    const events = [
      merged(change()), deployed(change()), runStarted('l1', change().ref, ['verify'], [], { at: at(70) }),
      runFinished('l1', 'succeeded', 'traffic: none', at(80))
    ]
    assert.equal(stateOf(events, change().ref).state, 'VERIFYING')
  })

  test('release_tracked_apart_from_deploy', () => {
    const name = 'a verified unit with its feature flag off'
    assert.equal(stateOf(scenarios[name].events, 'item:jira/PROJ-3', scenarios[name].now, configOf(name)).state, 'VERIFIED')
    assert.deepEqual(kinds(planOf(name)), ['release'])
  })

  test('regressed_after_close', () => {
    const closed = scenarios['a closed unit']
    assert.equal(stateOf(closed.events, 'item:jira/PROJ-4', closed.now).state, 'CLOSED')
    const { events, now } = scenarios['a regression after close']
    const st = stateOf(events, 'item:jira/PROJ-4', now)
    assert.equal(st.state, 'REGRESSED')
    assert.equal(st.mark, 'regressed after close')
    assert.deepEqual(kinds(planOf('a regression after close')), ['open-regression'])
  })

  test('revert_after_deployed', () => {
    assert.notEqual(stateOf(scenarios['a revert after the deploy'].events, change().ref).state, 'DEPLOYED')
  })

  test('plan_is_pure', () => {
    const { events, now } = scenarios['a failed pipeline of your own change']
    assert.equal(JSON.stringify(plan(events, now)), JSON.stringify(plan(events, now)))
  })
})

describe('Delivery contract tests', () => {
  test('intent_matches_schema', () => {
    const intents = planOf('a rebase, a comment and its pipeline').intents
    assert.ok(intents.length > 0)
    for (const intent of intents) {
      assert.deepEqual(checkIntent(intent), [])
      const text = JSON.stringify(intent)
      assert.doesNotMatch(text, /class|trust|\/update-branch|\/address-pr-comments/)
    }
  })

  test('unit_view_matches_schema', () => {
    const { events, now } = scenarios['an MR in review and a merged MR']
    const list = views(events, now)
    assert.equal(list.length, 2)
    for (const v of list) assert.deepEqual(checkUnitView(v), [])
  })

  test('unit_events_use_envelope', () => {
    const out = planOf('an MR with no tracker key')
    const event = out.events.find((e) => e.type.startsWith('unit.'))!
    assert.equal(event.type, 'unit.state_changed')
    assert.deepEqual(Object.keys(event).sort(), ['at', 'id', 'payload', 'refs', 'type'])
  })
})

describe('Delivery boundary tests', () => {
  test('unknown_event_type_ignored', () => {
    const { events, now } = scenarios['an MR with no tracker key']
    const before = plan(events, now)
    const after = plan([...events, { id: '00000000-0000-4000-8000-000000000000', type: 'something.new', at: at(1), refs: [], payload: {} }], now)
    assert.deepEqual(after, before)
  })

  test('mr_without_tracker_key', () => {
    const model = buildModel(scenarios['an MR with no tracker key'].events, cfg)
    assert.deepEqual([...model.units.keys()], [change({ branch: 'fix-typo', title: 'Fix a typo' }).ref])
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

  describe('delivery_watcher', () => {
    const verifyCfg = deliveryConfig({ goal: 'VERIFIED' })
    test('a merged MR that reaches production starts a verify session after the delay', () => {
      const before = scenarios['an MR in production before the verify delay']
      assert.deepEqual(plan(before.events, before.now, verifyCfg).intents, [])
      const after = scenarios['an MR in production after the verify delay']
      assert.deepEqual(kinds(plan(after.events, after.now, verifyCfg)), ['verify'])
    })

    test('without a verify skill the MR in production sends one notification and plans nothing', () => {
      const name = 'an MR in production with no verify step'
      const { events } = scenarios[name]
      const first = planOf(name)
      assert.deepEqual(first.intents, [])
      assert.equal(first.events.filter((e) => e.type === 'notice.requested').length, 1)
      const second = plan([...events, ...first.events], at(12), configOf(name))
      assert.equal(second.events.length, 0)
    })

    test('a project with no production deploy is not followed and is not stuck', () => {
      const out = planOf('a project with no production deploy')
      assert.deepEqual(out.intents, [])
      assert.equal(out.events.filter((e) => e.type === 'unit.stuck_digest').length, 0)
    })

    test('MRs stuck before production go into one notification per day', () => {
      const name = 'two MRs stuck before production'
      const first = planOf(name)
      assert.equal(first.events.filter((e) => e.type === 'notice.requested').length, 1)
      const later = plan([...scenarios[name].events, ...first.events], at(2900), configOf(name))
      assert.equal(later.events.filter((e) => e.type === 'notice.requested').length, 0)
    })

    test('a retry plans the verify step again after a failed verify run, once', () => {
      const c = change()
      const signals = (out: { intents: { signals: string[] }[] }) => out.intents[0]!.signals
      const before = scenarios['an MR in production after the verify delay'].events
      const first = plan(before, at(71), verifyCfg)
      const failed = [...before, runStarted('l1', c.ref, ['verify'], signals(first), { at: at(72) }), runFinished('l1', 'failed', '', at(80))]
      assert.equal(stateOf(failed, c.ref, at(90), verifyCfg).mark, 'verify failed')
      assert.deepEqual(plan(failed, at(90), verifyCfg).intents, [])
      const retried = [...failed, envelope('unit.retried', at(100), [], { unit: c.ref })]
      assert.deepEqual(stateOf(retried, c.ref, at(101), verifyCfg), { state: 'DEPLOYED', mark: null, since: at(10) })
      const again = plan(retried, at(101), verifyCfg)
      assert.deepEqual(kinds(again), ['verify'])
      const started = [...retried, runStarted('l2', c.ref, ['verify'], signals(again), { at: at(102) })]
      assert.equal(stateOf(started, c.ref, at(103), verifyCfg).state, 'VERIFYING')
      assert.deepEqual(plan([...started, runFinished('l2', 'failed', '', at(110))], at(111), verifyCfg).intents, [])
    })

    test('a retry plans the verify step of a unit that was in production at the first run', () => {
      assert.deepEqual(kinds(planOf('a retry of a unit that was in production at the first run')), ['verify'])
    })

    test('an MR already in production at the first run starts no verify session', () => {
      assert.deepEqual(planOf('an MR in production at the first run').intents, [])
    })
  })

  test('a rebase replaces the pipeline fix, and a shared failure is skipped with a notice', () => {
    assert.deepEqual(kinds(planOf('a rebase and a failed pipeline at once')), ['rebase'])
    const out = planOf('a pipeline that the target branch fails too')
    assert.deepEqual(out.intents, [])
    assert.ok(out.events.some((e) => e.type === 'unit.trigger_skipped'))
    assert.ok(out.events.some((e) => e.type === 'notice.requested'))
  })

  test('baseline signals start no work', () => {
    assert.deepEqual(planOf('baseline signals').intents, [])
  })

  test('a started run consumes its signals, and a later failure starts a new fix', () => {
    assert.deepEqual(planOf('a fix run on a failed pipeline').intents, [])
    assert.deepEqual(kinds(planOf('a failed pipeline after a fix run')), ['fix-ci'])
  })

  describe('the evidence that a step provides', () => {
    const c = change()
    const inProd = [merged(c), deployed(c)]
    const ran = (kind: string, outcome: 'succeeded' | 'failed') =>
      [runStarted('l1', c.ref, [kind], [], { at: at(70) }), runFinished('l1', outcome, 'all criteria hold', at(80))]
    const mine = deliveryConfig({ provides: { 'my-verify': ['verified'], announce: ['announced'] } })

    test('a successful run of a step of your own that provides verified moves the unit to VERIFIED', () => {
      assert.equal(stateOf([...inProd, runStarted('l1', c.ref, ['my-verify'], [], { at: at(70) })], c.ref, at(75), mine).state, 'VERIFYING')
      assert.equal(stateOf([...inProd, ...ran('my-verify', 'succeeded')], c.ref, at(90), deliveryConfig({ provides: { 'my-verify': ['verified'] }, flags: true })).state, 'VERIFIED')
      assert.deepEqual(stateOf([...inProd, ...ran('my-verify', 'failed')], c.ref, at(90), mine), { state: 'DEPLOYED', mark: 'verify failed', since: at(2) })
    })

    test('a verify run whose session closed before it finished marks the unit verify failed', () => {
      const lost = [...inProd, runStarted('l1', c.ref, ['my-verify'], [], { at: at(70) }),
        envelope('lease.released', at(80), ['lease:l1'], { lease: 'l1', reason: 'the runtime lost it, so nobody can answer it' })]
      assert.deepEqual(stateOf(lost, c.ref, at(90), mine), { state: 'DEPLOYED', mark: 'verify failed', since: at(2) })
    })

    test('a session that closes after its run finished keeps the outcome of the run', () => {
      const closed = [...inProd, ...ran('my-verify', 'succeeded'), envelope('lease.released', at(85), ['lease:l1'], { lease: 'l1', reason: 'finished' })]
      assert.equal(stateOf(closed, c.ref, at(90), deliveryConfig({ provides: { 'my-verify': ['verified'] }, flags: true })).state, 'VERIFIED')
    })

    test('a run of a step that provides nothing gives no evidence', () => {
      assert.equal(stateOf([...inProd, ...ran('verify', 'succeeded')], c.ref, at(90), mine).state, 'DEPLOYED')
    })

    test('a successful run of a step of your own that provides released moves a VERIFIED unit to RELEASED', () => {
      const releasing = deliveryConfig({ flags: true, enabledKinds: ['announce'], provides: { verify: ['verified'], 'my-release': ['released'], announce: ['announced'] } })
      const verified = [...inProd, ...ran('verify', 'succeeded')]
      assert.equal(stateOf(verified, c.ref, at(90), releasing).state, 'VERIFIED')
      const release = (outcome: 'succeeded' | 'failed') =>
        [...verified, runStarted('l2', c.ref, ['my-release'], [], { at: at(91) }), runFinished('l2', outcome, '', at(92))]
      assert.equal(stateOf(release('failed'), c.ref, at(93), releasing).state, 'VERIFIED')
      assert.deepEqual(stateOf(release('succeeded'), c.ref, at(93), releasing), { state: 'RELEASED', mark: null, since: at(92) })
    })

    test('with an enabled step that provides announced, the unit waits at RELEASED for its run', () => {
      const announcing = deliveryConfig({ enabledKinds: ['my-announce'], provides: { verify: ['verified'], 'my-announce': ['announced'] } })
      assert.equal(stateOf([...inProd, ...ran('verify', 'succeeded')], c.ref, at(90), announcing).state, 'RELEASED')
      const announced = [...inProd, ...ran('verify', 'succeeded'), runStarted('l2', c.ref, ['my-announce'], [], { at: at(91) }), runFinished('l2', 'succeeded', '', at(92))]
      assert.equal(stateOf(announced, c.ref, at(93), announcing).state, 'ANNOUNCED')
      assert.equal(stateOf([...inProd, ...ran('verify', 'succeeded')], c.ref, at(90), deliveryConfig({ enabledKinds: [], provides: { verify: ['verified'], 'my-announce': ['announced'] } })).state, 'ANNOUNCED')
    })
  })

  test('a deploy outside production keeps a merged unit at MERGED', () => {
    assert.equal(stateOf(scenarios['a staging deploy'].events, change().ref).state, 'MERGED')
  })

  test('a production deploy moves a merged unit to DEPLOYED', () => {
    const c = change()
    assert.equal(stateOf([merged(c), deployed(c)], c.ref).state, 'DEPLOYED')
  })

  test('a deploy with no environment counts as production', () => {
    assert.equal(stateOf(scenarios['a deploy with no environment'].events, change().ref).state, 'DEPLOYED')
  })

  test('a signal with no change and no work item makes a signal unit with no intent', () => {
    const { events, now } = scenarios['an alert with no change and no work item']
    const u = buildModel(events, alertCfg).units.get('alert:alerts.example/1')!
    assert.equal(u.role, 'signal')
    assert.deepEqual(u.signals.map((s) => s.signal.id), [events[0]!.payload.signal.id])
    const out = plan(events, now, alertCfg)
    assert.deepEqual(out.intents, [])
    assert.deepEqual(out.events, [])
  })

  test('a signal unit shows with no lifecycle state and no next step', () => {
    const { events, now } = scenarios['an alert with no change and no work item']
    const view = views(events, now, alertCfg).find((v) => v.id === 'alert:alerts.example/1')!
    assert.deepEqual(checkUnitView(view), [])
    assert.equal(view.role, 'signal')
    assert.equal(view.state, 'NONE')
    assert.equal(view.goal, 'NONE')
    assert.equal(view.next_intent, null)
    assert.deepEqual(view.refs, ['alert:alerts.example/1'])
    assert.equal(views(events, at(15 * 1440), alertCfg).length, 0)
  })

  test('a signal of a kind that no enabled step uses, with no change and no work item, makes no unit', () => {
    const { events } = scenarios['an alert with no change and no work item']
    assert.equal(buildModel(events, cfg).units.size, 0)
  })

  describe('a custom signal about a merge request, with no change data', () => {
    const c = change()
    const custom = recv('alert.fired', {}, { id: 'alert-1', refs: [c.ref, 'alert:alerts.example/1'], received: at(1) })
    const opened = recv('change.opened', { change: c }, { received: at(2) })
    const mergedSignal = recv('change.merged', { change: c, sha: 'm1', merged_at: at(3) }, { received: at(3) })

    for (const [order, events] of [
      ['before', [custom, opened, mergedSignal]],
      ['after', [opened, mergedSignal, custom]]
    ] as const) {
      test(`${order} the signals of the merge request leaves the merge request its role and state`, () => {
        const u = buildModel([...events], alertCfg).units.get(c.ref)!
        assert.equal(u.role, 'author')
        assert.equal(unitState(u, at(10), cfg).state, 'MERGED')
        assert.ok(u.signals.some((s) => s.signal.id === 'alert-1'))
      })
    }

    test('after the merge request joined the unit of its work item, the signal joins that unit, on the change', () => {
      const keyed = change({ branch: 'PROJ-12-fix' })
      const alert = recv('alert.fired', {}, { id: 'alert-2', refs: [keyed.ref], received: at(2) })
      const model = buildModel([recv('change.opened', { change: keyed }, { received: at(1) }), alert], alertCfg)
      assert.deepEqual([...model.units.keys()], ['item:jira/PROJ-12'])
      assert.deepEqual(model.units.get('item:jira/PROJ-12')!.signals.map((s) => [s.signal.id, s.change]).at(-1), ['alert-2', keyed.ref])
    })
  })

  test('a paused unit plans nothing', () => {
    assert.deepEqual(planOf('a paused unit that needs a rebase').intents, [])
  })

  describe('the use of a signal counts for each step', () => {
    const c = change()
    const ci = recv('ci.failed', { change: c, pipeline: 9, failed_jobs: ['lint'], cause: 'own' }, { id: 'ci-1', received: at(1) })
    const usedBy = (events: Envelope[], step: string) => isUsed(buildModel([ci, ...events], cfg), step, 'ci-1')

    test('a started run uses its signals for each kind of the run, and for no other step', () => {
      const started = runStarted('l1', c.ref, ['rebase', 'fix-ci'], ['ci-1'])
      assert.deepEqual(['rebase', 'fix-ci', 'triage'].map((s) => usedBy([started], s)), [true, true, false])
    })

    test('a skip event with a step uses its signals for that step only', () => {
      const skip = envelope('unit.trigger_skipped', at(2), [], { unit: c.ref, signals: ['ci-1'], reason: 'r', step: 'fix-ci-shared' })
      assert.deepEqual(['fix-ci-shared', 'fix-ci'].map((s) => usedBy([skip], s)), [true, false])
    })

    test('an older skip event with no step uses its signals for every step', () => {
      const skip = envelope('unit.trigger_skipped', at(2), [], { unit: c.ref, signals: ['ci-1'], reason: 'r' })
      assert.deepEqual(['fix-ci-shared', 'fix-ci', 'my-step'].map((s) => usedBy([skip], s)), [true, true, true])
    })

    test('a skipped intent uses its signals for its kind', () => {
      const skip = envelope('intent.skipped', at(2), [], { unit: c.ref, kind: 'fix-ci', signals: ['ci-1'], reason: 'r' })
      assert.deepEqual(['fix-ci', 'rebase'].map((s) => usedBy([skip], s)), [true, false])
    })

    test('a skip event names the step that skipped the signals', () => {
      const skipsOf = (name: ScenarioName) => planOf(name).events.filter((e) => e.type === 'unit.trigger_skipped')
        .map((e) => (e.payload as { step: string }).step)
      assert.deepEqual(skipsOf('a pipeline that the target branch fails too'), ['fix-ci-shared'])
      assert.deepEqual(skipsOf('a pipeline with no failed job in the code'), ['fix-ci-none'])
      assert.deepEqual(skipsOf('a review with no unresolved threads'), ['address-comments'])
    })
  })

  test('a merge or close of an MR in review closes its review unit, and no review is planned', () => {
    const theirs = change({ n: 7, mine: false })
    const unit = `review:${theirs.ref}`
    const request = recv('review.requested', { change: theirs }, { received: at(0) })
    const ended = [
      merged(theirs, 1),
      recv('change.closed', { change: theirs }, { received: at(1) })
    ]
    for (const end of ended) {
      const events = [request, end]
      assert.equal(stateOf(events, unit, at(2)).state, 'CLOSED')
      assert.deepEqual(kinds(plan(events, at(2))), [])
    }
  })

  test('a new review request after a close reopens the review unit and plans a review', () => {
    const theirs = change({ n: 7, mine: false })
    const events = [
      recv('review.requested', { change: theirs }, { id: 'rr-1', received: at(0) }),
      recv('change.closed', { change: theirs }, { received: at(1) }),
      recv('review.requested', { change: theirs }, { id: 'rr-2', received: at(2) })
    ]
    assert.equal(stateOf(events, `review:${theirs.ref}`, at(3)).state, 'IN_REVIEW')
    assert.deepEqual(kinds(plan(events, at(3))), ['review'])
  })

  test('a merge of an MR that is not yours and has no review request makes no unit', () => {
    const theirs = change({ n: 7, mine: false })
    assert.deepEqual([...buildModel([merged(theirs, 1)], cfg).units.keys()], [])
  })

  test('a review request plans one review, and comments without unresolved threads are skipped', () => {
    assert.deepEqual(kinds(planOf('a review request')), ['review'])
    const out = planOf('a review with no unresolved threads')
    assert.deepEqual(out.intents, [])
    assert.ok(out.events.some((e) => e.type === 'unit.trigger_skipped'))
  })
})
