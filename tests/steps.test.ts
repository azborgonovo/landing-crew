import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { defaults, enabledKinds } from '../src/config/index.ts'
import { checkIntent, stableId, type Envelope, type Instant, type Step } from '../src/core/index.ts'
import { buildModel, projectUnits, type DeliveryConfig, type Planned } from '../src/delivery/index.ts'
import { plan, stepErrors, stepSignalKinds } from '../src/steps/index.ts'
import { at, change, deliveryConfig, recv, runFinished, runStarted, lateStepsOn, stepsWith } from './helpers.ts'
import { scenarios, type Scenario } from './scenarios.ts'

const EXPECTED = fileURLToPath(new URL('./fixtures/scenario-plans.json', import.meta.url))
const CONFIGS = { 'the default steps': defaults.steps, 'the default steps with the late steps on': lateStepsOn }

/** What a plan must keep: the intent ids, kinds and signals, the events, and the next step of each unit. */
const planShape = (p: Planned) => ({
  intents: p.intents.map((i) => ({ id: i.id, kind: i.kind, signals: i.signals })),
  events: p.events,
  next: Object.fromEntries(p.next)
})

const planScenarioWith = (scenario: Scenario, steps: Record<string, Step>) =>
  plan(scenario.events, scenario.now, { delivery: deliveryConfig({ ...scenario.config, enabledKinds: enabledKinds(steps), signalKinds: stepSignalKinds(steps) }), steps })

// UPDATE_EXPECTED=1 writes the current plans as the expected ones. Read the diff of the file before you commit it.
describe('Scenario tests', () => {
  const actual = Object.fromEntries(Object.entries(CONFIGS).map(([label, steps]) => [label,
    Object.fromEntries((Object.entries(scenarios) as [string, Scenario][]).map(([name, s]) => [name, planShape(planScenarioWith(s, steps))]))]))
  if (process.env.UPDATE_EXPECTED) writeFileSync(EXPECTED, `${JSON.stringify(actual, null, 1)}\n`)
  const expected = JSON.parse(readFileSync(EXPECTED, 'utf8')) as typeof actual
  for (const [label, plans] of Object.entries(actual)) {
    describe(label, () => {
      for (const [name, planned] of Object.entries(plans)) test(name, () => assert.deepEqual(planned, expected[label]?.[name]))
    })
  }
})

describe('Scenario coverage', () => {
  test('the scenarios plan every intent kind of a signal step', () => {
    const planned = new Set(Object.values(scenarios as Record<string, Scenario>)
      .flatMap((s) => planScenarioWith(s, defaults.steps).intents.map((i) => i.kind)))
    for (const kind of ['review', 'rebase', 'fix-ci', 'address-comments', 'triage']) assert.ok(planned.has(kind), kind)
  })

  test('the scenarios plan every intent kind of a state step', () => {
    const planned = new Set(Object.values(scenarios as Record<string, Scenario>)
      .flatMap((s) => planScenarioWith(s, lateStepsOn).intents.map((i) => i.kind)))
    for (const kind of ['verify', 'release', 'announce', 'close', 'open-regression']) assert.ok(planned.has(kind), kind)
  })
})

/** A step of your own on an alert of a service of your group. */
const alertStep: Step = {
  description: 'When a high alert fires on a service of my group, investigate it.',
  on: { signal: 'alert.fired' },
  where: { 'signal.data.repo': { matches: '^gitlab\\.example/my-group/' }, 'signal.data.severity': { in: ['high', 'critical'] } },
  target: 'unit',
  run: '/investigate {signal.data.url}',
  session: 'alone',
  autonomy: { start: 'ask' },
  show: { text: 'alert {signal.data.title}' }
}
const ALERT = 'alert:alerts.example/1'
const alert = (data: Record<string, unknown>, options: Parameters<typeof recv>[2] = {}) =>
  recv('alert.fired', { repo: 'gitlab.example/my-group/app', severity: 'high', url: 'https://alerts.example/1', title: 'High error rate', ...data },
    { refs: [ALERT], received: at(1), ...options })

const planWith = (events: Envelope[], steps: Record<string, Step>, now: Instant = at(10), delivery: DeliveryConfig = deliveryConfig()) =>
  plan(events, now, { delivery: { ...delivery, signalKinds: stepSignalKinds(steps) }, steps })

const alertConfig = deliveryConfig({ signalKinds: ['alert.fired'] })

describe('Steps behavior tests', () => {
  test('a step of your own on an alert plans one intent on the signal unit', () => {
    const out = planWith([alert({})], { 'investigate-alert': alertStep })
    assert.equal(out.intents.length, 1)
    const intent = out.intents[0]!
    assert.deepEqual(checkIntent(intent), [])
    assert.deepEqual([intent.kind, intent.unit, intent.refs, intent.reason], ['investigate-alert', ALERT, [ALERT], 'alert High error rate'])
    assert.deepEqual(intent.vars, { 'signal.data.url': 'https://alerts.example/1' })
    assert.equal(out.next.get(ALERT), 'investigate-alert')
  })

  test('the in and matches operators of the step decide which alerts count', () => {
    const steps = { 'investigate-alert': alertStep }
    assert.equal(planWith([alert({ severity: 'low' })], steps).intents.length, 0)
    assert.equal(planWith([alert({ repo: 'gitlab.example/other-group/app' })], steps).intents.length, 0)
    assert.equal(planWith([alert({ severity: 'critical' })], steps).intents.length, 1)
  })

  test('a step of your own does not plan again after its run started', () => {
    const fired = alert({}, { id: 'a-1' })
    const intent = planWith([fired], { 'investigate-alert': alertStep }).intents[0]!
    const started = runStarted('l1', ALERT, ['investigate-alert'], intent.signals, { at: at(2), refs: intent.refs })
    assert.deepEqual(planWith([fired, started], { 'investigate-alert': alertStep }).intents, [])
  })

  test('a step of your own does not trigger on a signal that a run caused, unless its where names signal.caused', () => {
    const caused = alert({}, { causedBy: 'lease-1' })
    assert.deepEqual(planWith([caused], { 'investigate-alert': alertStep }).intents, [])
    const any = { ...alertStep, where: { ...alertStep.where, 'signal.caused': { in: [true, false] } } }
    assert.equal(planWith([caused], { 'investigate-alert': any }).intents.length, 1)
  })

  test('a baseline signal triggers no step', () => {
    assert.deepEqual(planWith([alert({}, { baseline: true })], { 'investigate-alert': alertStep }).intents, [])
  })

  test('all pending signals of one step on one target fold into one intent', () => {
    const out = planWith([alert({}, { id: 'a-1' }), alert({}, { id: 'a-2', received: at(2) })], { 'investigate-alert': alertStep })
    assert.deepEqual(out.intents.map((i) => i.signals), [['a-1', 'a-2']])
  })

  test('two steps on the same signal each plan their own intent', () => {
    const other = { ...alertStep, run: '/page-me {url}' }
    const out = planWith([alert({})], { 'investigate-alert': alertStep, 'page-me': other })
    assert.deepEqual(out.intents.map((i) => i.kind), ['investigate-alert', 'page-me'])
  })

  test('a step with no run notifies you of its skip when its show.notify has planned, and not without it', () => {
    const { run: _run, autonomy: _autonomy, ...watch } = alertStep
    const notices = (step: Step) => planWith([alert({})], { 'watch-alert': step }).events.filter((e) => e.type === 'notice.requested').map((e) => e.payload)
    assert.deepEqual(notices({ ...watch, show: { text: 'alert {signal.data.title}', notify: ['planned'] } }),
      [{ title: 'Claude skipped watch-alert', text: `${ALERT}: alert High error rate` }])
    assert.deepEqual(notices(watch as Step), [])
  })

  test('a step with a run notifies you once when it plans an intent, when its show.notify has planned', () => {
    const noticesOf = (events: Envelope[]) => events.filter((e) => e.type === 'notice.requested')
    const steps = { 'investigate-alert': { ...alertStep, show: { ...alertStep.show, notify: ['planned' as const] } } }
    const fired = alert({}, { id: 'a-1' })
    const first = planWith([fired], steps)
    assert.deepEqual(noticesOf(first.events).map((e) => e.payload), [{ title: 'Claude plans investigate-alert', text: `${ALERT}: alert High error rate` }])
    assert.deepEqual(noticesOf(planWith([fired, ...first.events], steps, at(11)).events), [])
    assert.deepEqual(noticesOf(planWith([alert({})], { 'investigate-alert': alertStep }).events), [])
  })

  test('a step names its intent and the next step of its unit with show.label, with its template filled', () => {
    const labelled = { ...alertStep, show: { ...alertStep.show, label: 'Alert: {signal.data.title}' } }
    const fired = alert({})
    const out = planWith([fired], { 'investigate-alert': labelled })
    assert.equal(out.intents[0]!.label, 'Alert: High error rate')
    assert.deepEqual(checkIntent(out.intents[0]), [])
    const view = projectUnits(buildModel([fired], alertConfig), at(10), alertConfig, out).find((u) => u.id === ALERT)!
    assert.equal(view.label, 'Alert: High error rate')
    const plain = planWith([fired], { 'investigate-alert': alertStep })
    assert.equal(plain.intents[0]!.label, undefined)
    assert.equal(projectUnits(buildModel([fired], alertConfig), at(10), alertConfig, plain).find((u) => u.id === ALERT)!.label, 'investigate-alert')
  })

  test('a step words the decision card of its intent with show.card, with its templates filled', () => {
    const worded = { ...alertStep, show: { ...alertStep.show, card: { question: 'Investigate {signal.data.title}?', cost: 'a session on {signal.data.repo}' } } }
    const out = planWith([alert({})], { 'investigate-alert': worded })
    assert.deepEqual(out.intents[0]!.card, { question: 'Investigate High error rate?', cost: 'a session on gitlab.example/my-group/app' })
    assert.deepEqual(checkIntent(out.intents[0]), [])
    assert.equal(planWith([alert({})], { 'investigate-alert': alertStep }).intents[0]!.card, undefined)
  })

  test('a disabled step plans nothing', () => {
    assert.deepEqual(planWith([alert({})], { 'investigate-alert': { ...alertStep, enabled: false } }).intents, [])
  })

  test('a step with no run records its signals as skipped, and sends no notification', () => {
    const { run: _run, autonomy: _autonomy, ...notify } = alertStep
    const out = planWith([alert({}, { id: 'a-1' })], { 'tell-me': notify })
    assert.deepEqual(out.intents, [])
    const skip = out.events.find((e) => e.type === 'unit.trigger_skipped')!
    assert.deepEqual(skip.payload, { unit: ALERT, signals: ['a-1'], reason: 'alert High error rate', step: 'tell-me' })
    assert.ok(!out.events.some((e) => e.type === 'notice.requested'))
    assert.deepEqual(planWith([alert({}, { id: 'a-1' }), ...out.events], { 'tell-me': notify }).events, [])
  })

  test('two steps of your own that skip the same signals write two events with two ids', () => {
    const { run: _run, autonomy: _autonomy, ...notify } = alertStep
    const steps = { 'tell-me': notify, 'tell-me-too': notify }
    const out = planWith([alert({}, { id: 'a-1' })], steps, at(10), deliveryConfig({ ownSteps: ['tell-me', 'tell-me-too'] }))
    const ids = out.events.filter((e) => e.type === 'unit.trigger_skipped').map((e) => e.id)
    assert.equal(ids.length, 2)
    assert.notEqual(ids[0], ids[1])
  })

  test('a skip by a default step keeps the id of its unit and signals', () => {
    const c = change()
    const ci = recv('ci.failed', { change: c, pipeline: 9, failed_jobs: ['lint'], cause: 'shared' }, { id: 'ci-1', received: at(1) })
    const out = planWith([recv('change.opened', { change: c }), ci], defaults.steps, at(10), deliveryConfig({ ownSteps: ['my-step'] }))
    const skip = out.events.find((e) => e.type === 'unit.trigger_skipped')!
    assert.equal((skip.payload as { step: string }).step, 'fix-ci-shared')
    assert.equal(skip.id, stableId('skip', c.ref, 'ci-1'))
  })

  test('a step with askWhen marks its intent when the conditions hold', () => {
    const asking = { ...alertStep, autonomy: { start: 'auto' as const, askWhen: { 'signal.data.severity': 'critical' } } }
    const steps = { 'investigate-alert': asking }
    assert.equal(planWith([alert({})], steps).intents[0]!.facts, undefined)
    assert.deepEqual(planWith([alert({ severity: 'critical' })], steps).intents[0]!.facts, { ask: true })
  })

  describe('the change target', () => {
    const c = change()
    const smoke: Step = {
      description: 'When a deploy to staging succeeds, run the smoke test.',
      on: { signal: 'deploy.succeeded' }, where: { 'signal.data.env': 'staging', 'target.mine': true }, target: 'change',
      run: '/smoke-test {url} {signal.data.env}', session: 'alone', autonomy: { start: 'auto' }
    }
    const staging = (id: string, min: number) =>
      recv('deploy.succeeded', { change: c, env: 'staging', sha: 'd1' }, { id, received: at(min), refs: [c.ref, 'deploy:staging@d1'] })

    test('a step on a change plans an intent with the refs and the URL of the change', () => {
      const out = planWith([recv('change.opened', { change: c }), staging('d-1', 1)], { smoke })
      assert.deepEqual(out.intents.map((i) => [i.kind, i.url, i.refs, i.signals, i.vars]),
        [['smoke', c.url, [c.ref, `branch:${c.repo}@${c.branch}`], ['d-1'], { 'signal.data.env': 'staging' }]])
    })

    test('a path that the signal does not have does not match', () => {
      const prod = recv('deploy.succeeded', { change: c, sha: 'd1' }, { received: at(1), refs: [c.ref] })
      assert.deepEqual(planWith([recv('change.opened', { change: c }), prod], { smoke }).intents, [])
    })

    test('the not operator matches every other value', () => {
      const notProd = { ...smoke, where: { 'signal.data.env': { not: 'production' } } }
      assert.equal(planWith([staging('d-1', 1)], { smoke: notProd }).intents.length, 1)
    })

    test('latest: only the latest signal of the kind on the target counts', () => {
      const latest = { ...smoke, on: { signal: 'deploy.succeeded', latest: true } }
      const prod = recv('deploy.succeeded', { change: c, env: 'production', sha: 'd2' }, { received: at(2), refs: [c.ref] })
      assert.deepEqual(planWith([staging('d-1', 1), staging('d-2', 2)], { smoke: latest }).intents.map((i) => i.signals), [['d-2']])
      assert.deepEqual(planWith([staging('d-1', 1), prod], { smoke: latest }).intents, [])
    })

    test('freshSinceRun: a signal older than the last run on the target does not count', () => {
      const fresh = { ...smoke, on: { signal: 'deploy.succeeded', freshSinceRun: true } }
      const run = runStarted('l1', c.ref, ['other'], [], { at: at(5), refs: [c.ref] })
      assert.deepEqual(planWith([staging('d-1', 1), run], { smoke: fresh }).intents, [])
      assert.deepEqual(planWith([staging('d-1', 1), run, staging('d-2', 6)], { smoke: fresh }).intents.map((i) => i.signals), [['d-2']])
      const elsewhere = runStarted('l2', c.ref, ['other'], [], { at: at(5), refs: ['change:gitlab.example/my-group/app#9'] })
      assert.equal(planWith([staging('d-1', 1), elsewhere], { smoke: fresh }).intents.length, 1)
    })

    describe('freshSinceRun: a signal that a run deferred', () => {
      const fresh = { ...smoke, on: { signal: 'deploy.succeeded', freshSinceRun: true } }
      const onUnit: Step = { ...fresh, target: 'unit', where: { 'signal.data.env': 'staging' } }
      const deferredBy = (url: string) => runStarted('l1', c.ref, ['other'], [], { at: at(5), refs: [c.ref], url, deferred: ['d-1'] })

      test('stays pending on a change when the run worked on another URL', () => {
        const out = planWith([staging('d-1', 1), deferredBy('https://tracker.example/browse/PROJ-7')], { smoke: fresh })
        assert.deepEqual(out.intents.map((i) => i.signals), [['d-1']])
      })

      test('does not count on a change when the run worked on that change', () => {
        assert.deepEqual(planWith([staging('d-1', 1), deferredBy(c.url)], { smoke: fresh }).intents, [])
      })

      test('stays pending on the unit when the run worked on the same URL', () => {
        const out = planWith([staging('d-1', 1), deferredBy(c.url)], { smoke: onUnit })
        assert.deepEqual(out.intents.map((i) => i.signals), [['d-1']])
      })

      test('does not count when a later run did not defer it', () => {
        const later = runStarted('l2', c.ref, ['other'], [], { at: at(6), refs: [c.ref], url: c.url })
        assert.deepEqual(planWith([staging('d-1', 1), deferredBy(c.url), later], { smoke: onUnit }).intents, [])
      })
    })

    describe('latestDecides: the latest pending signal decides for all pending signals', () => {
      const decides: Step = {
        description: 'When the latest deploy went to staging, smoke-test every pending deploy.',
        on: { signal: 'deploy.succeeded', latestDecides: true }, where: { 'signal.data.env': 'staging', 'target.mine': true }, target: 'change',
        run: '/smoke-test {url}', autonomy: { start: 'auto' }
      }
      const prod = (id: string, min: number) => recv('deploy.succeeded', { change: c, env: 'production', sha: 'd2' }, { id, received: at(min), refs: [c.ref] })

      test('when the conditions hold on the latest signal, all pending signals fold into one intent', () => {
        const out = planWith([prod('d-1', 1), staging('d-2', 2)], { decides })
        assert.deepEqual(out.intents.map((i) => [i.kind, i.signals]), [['decides', ['d-1', 'd-2']]])
      })

      test('when they do not hold, the step skips all pending signals with a fixed reason', () => {
        const out = planWith([staging('d-1', 1), prod('d-2', 2)], { decides })
        assert.deepEqual(out.intents, [])
        assert.deepEqual(out.events.filter((e) => e.type === 'unit.trigger_skipped').map((e) => e.payload),
          [{ unit: c.ref, signals: ['d-1', 'd-2'], reason: 'decides: the latest signal does not meet the conditions', step: 'decides' }])
        assert.deepEqual(planWith([staging('d-1', 1), prod('d-2', 2), ...out.events], { decides }).events.filter((e) => e.type === 'unit.trigger_skipped'), [])
      })

      test('a condition on the target or the unit that does not hold plans and skips nothing', () => {
        const theirs = change({ n: 9, mine: false })
        const other = recv('deploy.succeeded', { change: theirs, env: 'production' }, { received: at(1), refs: [theirs.ref] })
        const out = planWith([other], { decides })
        assert.deepEqual([out.intents, out.events.filter((e) => e.type === 'unit.trigger_skipped')], [[], []])
      })
    })

    test('supersededBy: a planned intent of another step replaces the step on the same target', () => {
      const replaced = { ...smoke, on: { signal: 'deploy.succeeded', supersededBy: ['first'] } }
      const first = { ...smoke, run: '/first {url}' }
      assert.deepEqual(planWith([staging('d-1', 1)], { smoke: replaced, first }).intents.map((i) => i.kind), ['first'])
      assert.deepEqual(planWith([staging('d-1', 1)], { smoke: replaced, first: { ...first, enabled: false } }).intents.map((i) => i.kind), ['smoke'])
    })
  })
})

describe('State triggers', () => {
  const c = change({ branch: 'PROJ-50' })
  const unit = 'item:jira/PROJ-50'
  const inProd = [recv('change.merged', { change: c, sha: 's1', merged_at: at(1) }, { received: at(1) }),
    recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { id: 'dep-1', received: at(2), at: at(2), refs: [c.ref] })]
  const myVerify: Step = {
    description: 'When my change is in production, run my own check.',
    on: { state: 'DEPLOYED', for: 30 }, target: 'unit',
    run: '/my-verify {url}', autonomy: { start: 'auto' }, provides: ['verified']
  }
  const steps = stepsWith({ verify: { enabled: false }, 'my-verify': myVerify })
  const delivery = deliveryConfig({ goal: 'VERIFIED', enabledKinds: enabledKinds(steps), provides: { 'my-verify': ['verified'] } })

  test('a step of your own named my-verify provides verified, and the unit reaches VERIFIED', () => {
    const before = planWith(inProd, steps, at(20), delivery)
    assert.deepEqual([before.intents, before.next.get(unit)], [[], 'wait'])
    const planned = planWith(inProd, steps, at(40), delivery)
    assert.deepEqual(planned.intents.map((i) => [i.kind, i.signals, i.reason]), [['my-verify', ['dep-1'], myVerify.description]])
    const ran = [...inProd, runStarted('l1', unit, ['my-verify'], planned.intents[0]!.signals, { at: at(41) }), runFinished('l1', 'succeeded', 'ok', at(50))]
    const after = planWith(ran, steps, at(51), { ...delivery, flags: true })
    assert.equal(after.states.get(unit)!.state, 'VERIFIED')
    assert.deepEqual(after.intents, [])
  })

  test('a state trigger with no run records the evidence of the entry as skipped', () => {
    const { run: _run, autonomy: _autonomy, ...tell } = myVerify
    const out = planWith(inProd, stepsWith({ verify: { enabled: false }, 'tell-me': tell }), at(40), delivery)
    assert.deepEqual(out.intents, [])
    assert.deepEqual(out.events.filter((e) => e.type === 'unit.trigger_skipped').map((e) => e.payload),
      [{ unit, signals: ['dep-1'], reason: tell.description, step: 'tell-me' }])
  })

  test('an entry from baseline evidence never fires, and a later entry does', () => {
    const regression: Step = { description: 'Act on a regression.', on: { state: 'REGRESSED' }, run: '/regression {url}', autonomy: { start: 'auto' } }
    const regressed = (id: string, min: number, baseline = false) =>
      recv('regression.detected', { fingerprint: id }, { id, refs: [unit], received: at(min), baseline })
    const old = [...inProd, regressed('reg-1', 3, true)]
    assert.deepEqual(planWith(old, { regression }, at(4), delivery).intents, [])
    assert.deepEqual(planWith([...old, regressed('reg-2', 5)], { regression }, at(6), delivery).intents.map((i) => i.signals), [['reg-2']])
  })

  test('a state trigger does not fire on a state from the goal of the unit up to CLOSED', () => {
    assert.deepEqual(planWith(inProd, steps, at(40), { ...delivery, goal: 'DEPLOYED' }).intents, [])
  })

  test('a state trigger on the item target fires only for a unit with a work item', () => {
    const onItem = { ...myVerify, target: 'item' as const }
    assert.deepEqual(planWith(inProd, { 'my-verify': onItem }, at(40), delivery).intents, [])
    const item = recv('item.created', { item: { key: 'PROJ-50', url: 'https://tracker.example/browse/PROJ-50', title: 'x' }, triaged: true }, { refs: [unit] })
    assert.deepEqual(planWith([...inProd, item], { 'my-verify': onItem }, at(40), delivery).intents.map((i) => i.url), ['https://tracker.example/browse/PROJ-50'])
  })
})

describe('The default signal steps', () => {
  const planScenario = (name: keyof typeof scenarios, patch: Record<string, Partial<Step>>) =>
    plan(scenarios[name].events, scenarios[name].now, { delivery: deliveryConfig(), steps: stepsWith(patch) })

  test('triage plans from its trigger and conditions', () => {
    assert.deepEqual(planScenario('a work item that is triaged', {}).intents, [])
    assert.deepEqual(planScenario('a work item that is triaged', { triage: { where: { 'signal.data.triaged': true } } }).intents.map((i) => i.kind), ['triage'])
  })

  test('rebase plans from its trigger and conditions, and a shared branch asks first', () => {
    const name = 'a rebase and a failed pipeline at once'
    assert.deepEqual(planScenario(name, {}).intents.map((i) => [i.kind, i.reason, i.facts]), [['rebase', 'needs rebase at abc1234', undefined]])
    const comment = 'a rebase, a comment and its pipeline'
    assert.deepEqual(planScenario(comment, {}).intents.map((i) => i.kind), ['rebase', 'address-comments'])
    assert.deepEqual(planScenario(comment, { rebase: { where: { 'target.mine': false } } }).intents.map((i) => i.kind), ['address-comments'])
    const shared = planScenario('every signal step on one item at once', {}).intents.find((i) => i.kind === 'rebase')!
    assert.deepEqual(shared.facts, { ask: true })
  })

  test('fix-ci plans from its trigger and conditions, and a planned rebase replaces it', () => {
    const name = 'a rebase and a failed pipeline at once'
    assert.deepEqual(planScenario(name, {}).intents.map((i) => i.kind), ['rebase'])
    assert.deepEqual(planScenario(name, { rebase: { enabled: false } }).intents.map((i) => [i.kind, i.reason]), [['fix-ci', 'pipeline 9 failed: lint']])
    assert.deepEqual(planScenario('a failed pipeline of your own change', { 'fix-ci': { where: { 'signal.data.cause': 'shared' } } }).intents, [])
  })

  test('fix-ci-none records a failure with no failed job in the code as skipped, with no notification', () => {
    const name = 'a pipeline with no failed job in the code'
    const skips = (patch: Record<string, Partial<Step>>) => planScenario(name, patch).events.filter((e) => e.type !== 'unit.state_changed')
    assert.deepEqual(skips({}).map((e) => [e.type, (e.payload as { step?: string; reason?: string }).step, (e.payload as { reason?: string }).reason]),
      [['unit.trigger_skipped', 'fix-ci-none', 'fix-ci: no job failed in the code']])
    assert.deepEqual(skips({ 'fix-ci-none': { enabled: false } }), [])
  })

  test('address-comments folds the pending reviews when the latest one leaves threads, and skips them when not', () => {
    const name = 'a rebase, a comment and its pipeline'
    const comments = (patch: Record<string, Partial<Step>>) => planScenario(name, patch).intents.filter((i) => i.kind === 'address-comments')
    assert.equal(comments({}).length, 1)
    const where = { ...defaults.steps['address-comments']!.where, 'signal.data.threads': { not: 2 } }
    assert.deepEqual(comments({ 'address-comments': { where } }), [])
    assert.deepEqual(planScenario(name, { 'address-comments': { where } }).events.filter((e) => e.type === 'unit.trigger_skipped')
      .map((e) => (e.payload as { step: string }).step), ['address-comments'])
  })

  test('fix-ci-shared skips a failure that the target branch has too and notifies you, with its own enabled', () => {
    const name = 'a pipeline that the target branch fails too'
    const shown = (patch: Record<string, Partial<Step>>) => planScenario(name, patch).events.filter((e) => e.type !== 'unit.state_changed')
      .map((e) => [e.type, (e.payload as { step?: string; title?: string }).step ?? (e.payload as { title: string }).title])
    const skipped = [['unit.trigger_skipped', 'fix-ci-shared'], ['notice.requested', 'Claude skipped fix-ci-shared']]
    assert.deepEqual(shown({}), skipped)
    assert.deepEqual(shown({ 'fix-ci': { enabled: false } }), skipped)
    assert.deepEqual(shown({ 'fix-ci-shared': { enabled: false } }), [])
    assert.deepEqual(shown({ 'fix-ci-shared': { show: { notify: [] } } }), [skipped[0]])
  })

  test('review-bot-unmatched skips the notes of the review bot and notifies you', () => {
    const name = 'a review bot with no summary note'
    const shown = (patch: Record<string, Partial<Step>>) => planScenario(name, patch).events.filter((e) => e.type !== 'unit.state_changed')
      .map((e) => [e.type, (e.payload as { step?: string; title?: string }).step ?? (e.payload as { title: string }).title])
    assert.deepEqual(shown({}), [['unit.trigger_skipped', 'review-bot-unmatched'], ['notice.requested', 'Claude skipped review-bot-unmatched']])
    assert.deepEqual(shown({ 'review-bot-unmatched': { where: { 'target.mine': false } } }), [])
  })

  test('a step with no description and no show.text plans with its id as the reason', () => {
    const planned = planScenario('a review request', { review: { description: undefined, show: { text: undefined } } as unknown as Partial<Step> })
    assert.deepEqual(planned.intents.map((i) => i.reason), ['review'])
  })

  test('review plans from its trigger and conditions', () => {
    assert.deepEqual(planScenario('a review request', {}).intents.map((i) => i.kind), ['review'])
    assert.deepEqual(planScenario('a review request', { review: { where: { 'unit.role': 'author' } } }).intents, [])
  })
})

describe('Steps contract tests', () => {
  test('the default steps have no step error', () => {
    assert.deepEqual(stepErrors(defaults.steps), [])
  })

  test('a state trigger with an unknown state, a bad delay, an unknown field or a change target is an error', () => {
    const steps = {
      typo: { description: 'x', on: { state: 'DEPLOYD' } },
      delay: { description: 'x', on: { state: 'DEPLOYED', for: '1h' } },
      field: { description: 'x', on: { state: 'DEPLOYED', latest: true } },
      both: { description: 'x', on: { state: 'DEPLOYED', signal: 'ci.failed' } },
      onChange: { description: 'x', on: { state: 'DEPLOYED' }, target: 'change' }
    } as unknown as Record<string, Step>
    assert.deepEqual(stepErrors(steps), [
      'steps.typo.on.state DEPLOYD is not a state of a unit',
      'steps.delay.on.for must be a number of minutes',
      'steps.field.on has the unknown field latest',
      'steps.both.on has a signal and a state',
      'steps.onChange.target of a state trigger must be item or unit'
    ])
  })

  test('a step that provides evidence the state machine does not read is an error', () => {
    const steps = { mine: { description: 'x', provides: ['verified', 'deployed'] }, other: { description: 'y', provides: 'verified' } } as unknown as Record<string, Step>
    assert.deepEqual(stepErrors(steps), [
      'steps.mine.provides has deployed, which is not verified or released or announced',
      'steps.other.provides must be a list'
    ])
  })

  test('an unknown path in show.label or show.card is an error', () => {
    const steps = { mine: { description: 'x', show: { label: '{signal.size}', card: { question: 'Run on {url}? {unit.age}', cost: '{target.repo}' } } } } as unknown as Record<string, Step>
    assert.deepEqual(stepErrors(steps), [
      'steps.mine.show.label has the unknown path {signal.size}',
      'steps.mine.show.card.question has the unknown path {unit.age}'
    ])
  })

  test('a notify moment that is not a moment of a step is an error', () => {
    const steps = { mine: { description: 'x', show: { notify: ['planned', 'merged'] } }, other: { description: 'y', show: { notify: 'failed' } } } as unknown as Record<string, Step>
    assert.deepEqual(stepErrors(steps), [
      'steps.mine.show.notify has merged, which is not planned or started or needs_input or finished or failed',
      'steps.other.show.notify must be a list'
    ])
  })

  test('a step with an unknown path, operator target or modifier is an error', () => {
    const bad = {
      description: 'x', target: 'branch', run: '/x {url} {signal.size}',
      on: { signal: 'alert.fired', oldest: true }, where: { 'signal.size': 1, 'signal.data.title': { matches: '(' } }
    } as unknown as Step
    assert.deepEqual(stepErrors({ bad }), [
      'steps.bad.on has the unknown modifier oldest',
      'steps.bad.where has the unknown path signal.size',
      'steps.bad.where.signal.data.title.matches is not a regular expression',
      'steps.bad.target must be change, item or unit',
      'steps.bad.run has the unknown path {signal.size}'
    ])
  })

  test('a step that is not an object, or has no description, is an error', () => {
    const steps = { gone: null, text: 'x', none: {}, empty: { description: ' ' }, number: { description: 3 } } as unknown as Record<string, Step>
    assert.deepEqual(stepErrors(steps), [
      'steps.gone must be an object',
      'steps.text must be an object',
      'steps.none.description must be a non-empty string',
      'steps.empty.description must be a non-empty string',
      'steps.number.description must be a non-empty string'
    ])
  })

  test('a field of a step with the wrong type is an error', () => {
    const bad = {
      description: 'x', enabled: 'false', session: 'shared', order: '10', run: 5,
      show: { text: 5, label: true, keepOpen: 'yes', card: { question: 1 } }
    } as unknown as Step
    assert.deepEqual(stepErrors({ bad }), [
      'steps.bad.enabled must be true or false',
      'steps.bad.session must be chain, alone or bare',
      'steps.bad.order must be a number',
      'steps.bad.run must be a string',
      'steps.bad.show.text must be a string',
      'steps.bad.show.label must be a string',
      'steps.bad.show.card.question must be a string',
      'steps.bad.show.keepOpen must be true or false'
    ])
  })

  test('an autonomy start or daily limit out of its range is an error', () => {
    const steps = {
      text: { description: 'x', autonomy: { start: 'always', dailyLimit: 'two' } },
      range: { description: 'x', autonomy: { start: 'act', dailyLimit: -1 } },
      part: { description: 'x', autonomy: { dailyLimit: null, askWhen: 'shared' } },
      edges: { description: 'x', autonomy: { start: 'ask', dailyLimit: 0, askWhen: {} } }
    } as unknown as Record<string, Step>
    assert.deepEqual(stepErrors(steps), [
      'steps.text.autonomy.start must be auto or ask',
      'steps.text.autonomy.dailyLimit must be an integer of 0 or more',
      'steps.range.autonomy.start must be auto or ask',
      'steps.range.autonomy.dailyLimit must be an integer of 0 or more',
      'steps.part.autonomy.askWhen must be an object',
      'steps.part.autonomy.dailyLimit must be an integer of 0 or more'
    ])
  })

  test('a modifier that is not true or false, or a supersededBy that names no step, is an error', () => {
    const steps = {
      bad: { description: 'x', on: { signal: 'ci.failed', latest: 'true', freshSinceRun: 1, latestDecides: 'yes', supersededBy: ['rebse', 'good'] } },
      good: { description: 'y', on: { signal: 'ci.failed', latest: false, supersededBy: ['bad'] } }
    } as unknown as Record<string, Step>
    assert.deepEqual(stepErrors(steps), [
      'steps.bad.on.latest must be true or false',
      'steps.bad.on.freshSinceRun must be true or false',
      'steps.bad.on.latestDecides must be true or false',
      'steps.bad.on.supersededBy has rebse, which is not a step'
    ])
  })

  test('a condition object that is not exactly one operator is an error', () => {
    const where = {
      'signal.data.a': { nott: 1 },
      'signal.data.b': { in: [1], not: 2 },
      'signal.data.c': {},
      'signal.data.d': { matches: 5 },
      'signal.data.e': { in: 'x' },
      'signal.data.f': { not: { in: [1] } },
      'signal.data.g': [1, 2]
    }
    assert.deepEqual(stepErrors({ bad: { description: 'x', on: { signal: 'alert.fired' }, where } } as unknown as Record<string, Step>), [
      'steps.bad.where.signal.data.a must be one operator: in, not or matches',
      'steps.bad.where.signal.data.b must be one operator: in, not or matches',
      'steps.bad.where.signal.data.c must be one operator: in, not or matches',
      'steps.bad.where.signal.data.d.matches must be a string',
      'steps.bad.where.signal.data.e.in must be a list'
    ])
  })

  test('a path of a signal in a state trigger is an error, because it never has a value there', () => {
    const bad = {
      description: 'x', on: { state: 'DEPLOYED' }, where: { 'signal.data.env': 'prod', 'unit.role': 'author' },
      run: '/x {url} {signal.kind}', autonomy: { start: 'auto', askWhen: { 'signal.caused': true } },
      show: { text: 'at {signal.data.sha}', label: '{unit.state}' }
    } as unknown as Step
    assert.deepEqual(stepErrors({ bad }), [
      'steps.bad.where has the path signal.data.env, which a state trigger does not have',
      'steps.bad.autonomy.askWhen has the path signal.caused, which a state trigger does not have',
      'steps.bad.run has the path {signal.kind}, which a state trigger does not have',
      'steps.bad.show.text has the path {signal.data.sha}, which a state trigger does not have'
    ])
  })

  test('a path of a target in a state trigger is an error, because it never has a value there', () => {
    const bad = {
      description: 'x', on: { state: 'DEPLOYED' }, where: { 'target.mine': true, 'unit.role': 'author' },
      run: '/x {url}', autonomy: { start: 'auto', askWhen: { 'target.open': true } },
      show: { text: 'in {target.repo}' }
    } as unknown as Step
    assert.deepEqual(stepErrors({ bad }), [
      'steps.bad.where has the path target.mine, which a state trigger does not have',
      'steps.bad.autonomy.askWhen has the path target.open, which a state trigger does not have',
      'steps.bad.show.text has the path {target.repo}, which a state trigger does not have'
    ])
  })
})
