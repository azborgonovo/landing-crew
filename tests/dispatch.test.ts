import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { defaults } from '../src/config/index.ts'
import { AdapterError, envelope, quietNow, stableId, type Envelope, type Instant, type Intent, type QuietHours, type StepMoment, type Verdict } from '../src/core/index.ts'
import { chain, dispatch, readLeases, runViews, specFor, type DispatchConfig } from '../src/dispatch/index.ts'
import { at, change, dispatchConfig, FakeRuntime, leaseReleased, recv, runCloseRequested, runCompleted, runFinished, runStarted, stepsWith } from './helpers.ts'

const c = change()

function intent(kind: string, over: Partial<Intent> = {}): Intent {
  const signals = over.signals ?? [`sig-${kind}`]
  return {
    id: stableId('intent', kind, over.unit ?? c.ref, ...signals), kind, unit: c.ref, repo: c.repo, url: c.url,
    refs: [c.ref, `branch:${c.repo}@${c.branch}`], signals, caused_by: null, reason: `${kind} reason`, ...over
  }
}

const act = (intents: Intent[], level: Verdict['level'] = 'auto'): Verdict[] =>
  intents.map((i) => ({ intent_id: i.id, level }))

async function run(o: {
  intents?: Intent[]; verdicts?: Verdict[]; events?: Envelope[]; now?: Instant; config?: Partial<DispatchConfig>
  runtime?: FakeRuntime | null; followOnly?: boolean
}) {
  const runtime = o.runtime === undefined ? new FakeRuntime() : o.runtime
  const logs: string[] = []
  const transcripts: string[] = []
  const intents = o.intents ?? []
  const out = await dispatch({
    verdicts: o.verdicts ?? act(intents), intents, events: o.events ?? [], now: o.now ?? at(0),
    config: dispatchConfig(o.config), runtime, log: (l) => logs.push(l), saveTranscript: (name) => transcripts.push(name),
    followOnly: o.followOnly ?? false
  })
  return { out, runtime, logs, transcripts, types: out.map((e) => e.type) }
}

const lease = (out: Envelope[]) => (out.find((e) => e.type === 'run.started')!.payload as { lease: string }).lease

const dirty = (on: typeof c) => recv('workspace.dirty', { reason: 'uncommitted changes' }, { refs: [`branch:${on.repo}@${on.branch}`] })

describe('Dispatch unit tests', () => {
  test('one_lease_per_change', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url })]
    const r = await run({ intents: [intent('fix-ci')], events })
    assert.equal(r.runtime!.ops('start').length, 0)
  })

  test('skip_dirty_branch', async () => {
    const r = await run({ intents: [intent('rebase')], events: [dirty(c)] })
    assert.equal(r.runtime!.ops('start').length, 0)
    assert.deepEqual(r.types, ['intent.blocked'])
    const later = await run({ intents: [intent('rebase')], events: [dirty(c), ...r.out], now: at(31) })
    assert.ok(later.types.includes('intent.blocked_notified'))
  })

  test('lease_released_after_idle', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url }), runFinished('l1', 'succeeded', '', at(1))]
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded' })
    const early = await run({ events, now: at(20), runtime })
    assert.deepEqual(early.types, [])
    const late = await run({ events, now: at(32), runtime })
    assert.deepEqual(late.types, ['lease.released'])
    assert.equal(late.transcripts.length, 1)
    assert.equal(runtime.ops('stop').length, 1)
  })

  test('daily_limit_holds', async () => {
    const day = [1, 2].flatMap((n) => [runStarted(`l${n}`, c.ref, ['fix-ci'], [], { url: c.url, at: at(n) }),
      envelope('lease.released', at(n), [`lease:l${n}`], { lease: `l${n}`, reason: 'finished' })])
    const r = await run({ intents: [intent('fix-ci')], events: day, now: at(10) })
    assert.equal(r.runtime!.ops('start').length, 0)
    assert.ok(r.types.includes('intent.skipped'))
  })

  test('quiet hours hold the named steps, also for work that was planned before, and start the others', async () => {
    const quietHours = [{ from: '20:00', to: '07:00', timezone: 'UTC', steps: ['rebase'], repos: [c.repo] }]
    const specs = async (now: Instant, kinds: string[], windows: QuietHours[] = quietHours) =>
      (await run({ intents: kinds.map((k) => intent(k)), now, config: { quietHours: windows } })).runtime!.ops('start').map((o) => (o.args[0] as { spec: string }).spec.split('\n')[0])
    assert.deepEqual(await specs('2026-12-01T22:00:00.000Z', ['rebase']), [])
    assert.deepEqual(await specs('2026-12-01T22:00:00.000Z', ['rebase', 'address-comments']), [`/address-pr-comments ${c.url}`])
    assert.equal((await specs('2026-12-01T12:00:00.000Z', ['rebase'])).length, 1)
    assert.equal((await specs('2026-12-01T22:00:00.000Z', ['rebase'], [{ ...quietHours[0]!, repos: ['gitlab.example/my-group/web'] }])).length, 1)
  })

  test('a quiet window over midnight belongs to the day it starts on, in its time zone', () => {
    const night = { from: '20:00', to: '07:00', days: ['fri'], timezone: 'Europe/Paris' }
    const quiet = (window: QuietHours, at: string) => quietNow([window], 'r', at).length === 1
    assert.equal(quiet(night, '2026-12-04T18:59:00Z'), false)
    assert.equal(quiet(night, '2026-12-04T19:00:00Z'), true)
    assert.equal(quiet(night, '2026-12-05T05:59:00Z'), true)
    assert.equal(quiet(night, '2026-12-05T06:00:00Z'), false)
    assert.equal(quiet(night, '2026-12-04T05:00:00Z'), false)
    const weekend = { from: '00:00', to: '24:00', days: ['sat', 'sun'], timezone: 'UTC' }
    assert.deepEqual(['2026-12-04T23:59:00Z', '2026-12-05T00:00:00Z', '2026-12-06T23:59:00Z', '2026-12-07T00:00:00Z'].map((at) => quiet(weekend, at)), [false, true, true, false])
  })

  test('no_runtime_waits_ready', async () => {
    const r = await run({ intents: [intent('rebase')], runtime: null })
    assert.deepEqual(r.out, [])
  })

  test('skill_from_configuration', async () => {
    const r = await run({ intents: [intent('rebase')], config: { steps: stepsWith({ rebase: { run: '/my-rebase {url} now' } }) } })
    const spec = (r.runtime!.ops('start')[0]!.args[0] as { spec: string }).spec
    assert.match(spec, new RegExp(`^/my-rebase ${c.url} now`))
  })

  test('chained kinds share one session in order', async () => {
    const r = await run({ intents: [intent('fix-ci'), intent('rebase')] })
    const spec = (r.runtime!.ops('start')[0]!.args[0] as { spec: string }).spec
    assert.match(spec, /^Run `\/update-branch .*`, then run `\/fix-failing-pipeline .*`\./)
  })

  describe('two changes of one unit', () => {
    const other = change({ repo: 'gitlab.example/my-group/web', n: 2 })
    const unit = 'item:jira/PROJ-7'
    const item = 'https://tracker.example/browse/PROJ-7'
    const onOther = { unit, repo: other.repo, url: other.url, refs: [other.ref, `branch:${other.repo}@${other.branch}`] }
    const first = (id: string) => intent('address-comments', { unit, signals: [id] })
    const second = (id: string) => intent('address-comments', { ...onOther, signals: [id] })
    const whole = (id: string, url = item) => intent('verify', { unit, signals: [id], url, refs: [c.ref, other.ref, unit] })
    const ended = (id: string, url: string, min: number) =>
      [runStarted(id, unit, ['address-comments'], [], { url, at: at(min) }), leaseReleased(id, at(min + 1))]
    const inReview = (id: string, url: string) =>
      [runStarted(id, unit, ['address-comments'], [], { url }), runFinished(id, 'succeeded', '', at(1), true)]
    const urls = (out: Envelope[]) => out.filter((e) => e.type === 'run.started').map((e) => (e.payload as { url: string }).url)
    const specs = (runtime: FakeRuntime | null) => runtime!.ops('start').map((s) => (s.args[0] as { spec: string }).spec)

    test('each change gets a session of its own in the same tick, with only its own steps', async () => {
      const r = await run({ intents: [first('a'), intent('fix-ci', { ...onOther, signals: ['b'] }), second('c')] })
      assert.deepEqual(specs(r.runtime), [`/address-pr-comments ${c.url}`,
        `Run \`/fix-failing-pipeline ${other.url}\`, then run \`/address-pr-comments ${other.url}\`.`])
      assert.equal(readLeases(r.out).open.size, 2)
    })

    test('a change starts while the session of the other change is at work, or waits for your review', async () => {
      for (const open of [[runStarted('l1', unit, ['address-comments'], [], { url: c.url })], inReview('l1', c.url)]) {
        const r = await run({ intents: [first('a2'), second('b')], events: open, now: at(5) })
        assert.deepEqual(urls(r.out), [other.url])
        assert.ok(!r.types.includes('intent.blocked'))
      }
    })

    test('two changes in one repository start in two ticks', async () => {
      const near = intent('address-comments', { unit, signals: ['n'], url: change({ n: 3 }).url })
      const r = await run({ intents: [first('a'), near] })
      assert.deepEqual(urls(r.out), [c.url])
      assert.deepEqual(urls((await run({ intents: [near], events: r.out, now: at(5) })).out), [near.url])
    })

    test('with one free slot, the change that never ran goes before a change with new work', async () => {
      const r = await run({ intents: [first('a2'), second('b')], events: ended('l1', c.url, 0), now: at(5), config: { maxRunning: 1 } })
      assert.deepEqual(urls(r.out), [other.url])
    })

    test('with one free slot, the change whose last run is the oldest goes first', async () => {
      const events = [...ended('l1', c.url, 0), ...ended('l2', other.url, 5), ...ended('l3', c.url, 10)]
      const r = await run({ intents: [first('a3'), second('b2')], events, now: at(15), config: { maxRunning: 1 } })
      assert.deepEqual(urls(r.out), [other.url])
    })

    test('a run names the signals of the unit that it defers, also those of a step that asks first', async () => {
      const asks = intent('triage', { unit, signals: ['t'], url: item })
      const alone = intent('review', { unit, signals: ['v'] })
      const intents = [first('a'), alone, second('b'), asks]
      const r = await run({ intents, verdicts: [...act([first('a'), alone, second('b')]), ...act([asks], 'ask')] })
      const started = r.out.find((e) => e.type === 'run.started')!.payload as { signals: string[]; deferred: string[] }
      assert.deepEqual([started.signals, started.deferred], [['a'], ['v', 'b', 't']])
    })

    test('a failed start on one change does not stop the other change', async () => {
      const runtime = new FakeRuntime()
      runtime.startErrors.set(c.url, new Error('no worktree'))
      const r = await run({ intents: [first('a'), second('b')], runtime })
      assert.deepEqual(urls(r.out), [other.url])
      assert.match(r.logs[0]!, new RegExp(`Start failed for ${c.url}, it stays ready: no worktree`))
    })

    test('your own work on the branch of one change holds back only that change', async () => {
      const r = await run({ intents: [first('a'), second('b')], events: [dirty(c)] })
      assert.deepEqual(urls(r.out), [other.url])
      assert.deepEqual(r.out.filter((e) => e.type === 'intent.blocked').map((e) => e.payload), [{ unit, reason: 'uncommitted changes', url: c.url }])
      const later = await run({ intents: [first('a')], events: [dirty(c), ...r.out], now: at(31) })
      assert.deepEqual(later.out.filter((e) => e.type === 'notice.requested').map((e) => (e.payload as { text: string }).text), [`${c.url}: uncommitted changes`])
      assert.ok(later.types.includes('intent.blocked_notified'))
    })

    test('the uncommitted work of a session on its own branch holds nothing back', async () => {
      const events = [runStarted('l1', unit, ['address-comments'], [], { url: c.url }), dirty(c)]
      const r = await run({ intents: [first('a2'), second('b')], events, now: at(5) })
      assert.deepEqual(urls(r.out), [other.url])
      assert.ok(!r.types.includes('intent.blocked'))
    })

    describe('a step on the whole unit', () => {
      const reason = `${item} waits for the open session on ${c.url}`

      test('waits for every open session on a change, says so once, and sends no notification', async () => {
        const both = [...inReview('l1', c.url), ...inReview('l2', other.url)]
        const runtime = new FakeRuntime()
        for (const h of ['h-l1', 'h-l2']) runtime.polls.set(h, { state: 'done', outcome: 'succeeded' })
        const r = await run({ intents: [whole('w')], events: both, runtime, now: at(5) })
        const text = `${item} waits for the open sessions on ${c.url} and ${other.url}`
        assert.deepEqual(r.out.map((e) => [e.type, e.payload]), [['intent.blocked', { unit, reason: text, leases: ['l1', 'l2'] }]])
        assert.deepEqual(r.logs, [`Waiting to run: ${text}`])
        const later = await run({ intents: [whole('w')], events: [...both, ...r.out], runtime, now: at(60) })
        assert.deepEqual([later.types, later.logs], [[], []])
      })

      test('runs alone: the changes wait for its session', async () => {
        const events = [runStarted('l1', unit, ['verify'], [], { url: item })]
        const r = await run({ intents: [first('a'), second('b')], events, now: at(5) })
        assert.deepEqual(r.out.map((e) => [e.type, e.payload]), [['intent.blocked',
          { unit, reason: `${c.url} and ${other.url} wait for the open session on ${item}`, leases: ['l1'] }]])
      })

      test('that goes first keeps the changes back in the same tick, and waits when a change goes first', async () => {
        assert.deepEqual(urls((await run({ intents: [whole('w'), first('a')] })).out), [item])
        const r = await run({ intents: [first('a'), whole('w')] })
        assert.deepEqual(urls(r.out), [c.url])
        assert.equal((r.out.find((e) => e.type === 'intent.blocked')!.payload as { reason: string }).reason, reason)
      })

      test('chains onto the only change of the unit, and never onto one of two changes', async () => {
        const single = { ...whole('w', c.url), refs: [c.ref] }
        assert.match(specs((await run({ intents: [first('a'), single] })).runtime)[0]!, /address-pr-comments .*verify /)
        const r = await run({ intents: [first('a'), whole('w', c.url), second('b')] })
        assert.deepEqual(specs(r.runtime), [`/address-pr-comments ${c.url}`, `/address-pr-comments ${other.url}`])
      })

      test('says that it waits for a change that gives it its URL, but not for another step on the whole unit', async () => {
        const r = await run({ intents: [whole('w', c.url), first('a2')], events: inReview('l1', c.url), now: at(5) })
        assert.deepEqual(r.out.filter((e) => e.type === 'intent.blocked').map((e) => e.payload),
          [{ unit, reason: `verify on ${c.url} waits for the open session on ${c.url}`, leases: ['l1'] }])
        const again = await run({ intents: [whole('w2')], events: [runStarted('l1', unit, ['verify'], [], { url: item })], now: at(5) })
        assert.deepEqual(again.types, [])
      })

      test('keeps the start of its wait when one of the sessions closes, or another one starts', async () => {
        const waits = envelope('intent.blocked', at(5), [], { unit, reason: 'both', leases: ['l1', 'l2'] })
        const events = [...inReview('l1', c.url), ...inReview('l2', other.url), waits, leaseReleased('l1', at(50))]
        const r = await run({ intents: [whole('w')], events, now: at(60) })
        const blocked = readLeases([...events, ...r.out]).blocked.get(unit)!
        assert.deepEqual([blocked.since, blocked.leases, blocked.reason], [at(5), ['l2'], `${item} waits for the open session on ${other.url}`])
      })

      test('ends a wait that names its session in the field `lease`, as an older version wrote it', () => {
        const old = envelope('intent.blocked', at(5), [], { unit, reason, lease: 'l1' })
        assert.equal(readLeases([...inReview('l1', c.url), old, leaseReleased('l1', at(9))]).blocked.size, 0)
      })

      test('that has left the configuration still counts as one on the whole unit', async () => {
        const events = [runStarted('l1', unit, ['gone'], [], { url: item })]
        assert.deepEqual(urls((await run({ intents: [first('a')], events, now: at(5) })).out), [])
      })

      test('stops its wait when it has no more work, or when the last session closes', async () => {
        const waiting = [...inReview('l1', c.url), envelope('intent.blocked', at(5), [], { unit, reason, leases: ['l1'] })]
        assert.deepEqual((await run({ events: waiting, now: at(10) })).types.filter((t) => t.startsWith('intent.')), ['intent.unblocked'])
        const released = leaseReleased('l1', at(9))
        assert.deepEqual(urls((await run({ intents: [whole('w')], events: [...waiting, released], now: at(10) })).out), [item])
        assert.equal(readLeases([...waiting, released]).blocked.size, 0)
      })

      test('does not start, or say that it waits, in the tick that closes the session', async () => {
        const closed = new FakeRuntime()
        closed.polls.set('h-l1', { state: 'stopped' })
        const r = await run({ intents: [whole('w')], events: inReview('l1', c.url), runtime: closed, now: at(5) })
        assert.deepEqual(r.types, ['run.stopped', 'lease.released'])
      })
    })

    test('a session that starts or closes does not restart the wait for your own work on another branch', async () => {
      const held = envelope('intent.blocked', at(0), [], { unit, reason: 'uncommitted changes' })
      const events = [dirty(c), held, ...ended('l2', other.url, 5)]
      assert.equal(readLeases(events).blocked.get(unit)?.since, at(0))
    })

    test('your own work on the branch starts its own wait after a wait for a session', async () => {
      const events = [...inReview('l1', item), envelope('intent.blocked', at(5), [], { unit, reason: 'x', leases: ['l1'] }), dirty(other), leaseReleased('l1', at(60))]
      const r = await run({ intents: [second('b')], events, now: at(60) })
      assert.deepEqual(r.out.map((e) => [e.type, e.payload]), [['intent.blocked', { unit, reason: 'uncommitted changes', url: other.url }]])
    })

    test('your own work that moves to the branch of the other change starts a wait of its own', async () => {
      const held = [dirty(c), envelope('intent.blocked', at(0), [], { unit, reason: 'an open agent', url: c.url }),
        envelope('intent.blocked_notified', at(31), [], { unit })]
      const same = await run({ intents: [second('b'), first('a')], events: [...held, dirty(other)], now: at(40) })
      assert.deepEqual(same.types, [])
      const clean = recv('workspace.clean', {}, { refs: [`branch:${c.repo}@${c.branch}`] })
      const moved = await run({ intents: [second('b')], events: [...held, dirty(other), clean], now: at(45) })
      assert.deepEqual(moved.out.map((e) => [e.type, e.payload]), [['intent.blocked', { unit, reason: 'uncommitted changes', url: other.url }]])
      const later = await run({ intents: [second('b')], events: [...held, dirty(other), clean, ...moved.out], now: at(76) })
      assert.ok(later.types.includes('intent.blocked_notified'))
    })
  })

  test('a step of your own sorts into the chain by its order', async () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url}', session: 'chain', order: 15 } })
    assert.deepEqual(chain(['address-comments', 'fix-ci', 'my-step', 'rebase'], dispatchConfig({ steps })), ['rebase', 'my-step', 'fix-ci', 'address-comments'])
  })

  test('a step of your own with session alone never chains', async () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url}', session: 'alone', order: 15 } })
    const config = dispatchConfig({ steps })
    assert.deepEqual(chain(['fix-ci', 'my-step', 'rebase'], config), ['rebase'])
    assert.deepEqual(chain(['fix-ci', 'my-step'], config), ['my-step'])
    const r = await run({ intents: [intent('my-step'), intent('fix-ci')], config: { steps } })
    assert.equal((r.runtime!.ops('start')[0]!.args[0] as { spec: string }).spec, `/my-step ${c.url}`)
  })

  test('a prompt gets {url} and each path of its intent from vars, and keeps any other placeholder', async () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url} {signal.data.env} {signal.data.other}', session: 'alone' } })
    const r = await run({ intents: [intent('my-step', { vars: { 'signal.data.env': 'staging' } })], config: { steps } })
    assert.equal((r.runtime!.ops('start')[0]!.args[0] as { spec: string }).spec, `/my-step ${c.url} staging {signal.data.other}`)
  })

  test('a value of a signal in a prompt has each backtick replaced with a single quote, so it cannot close a code span of a chain', async () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url} {signal.data.title}', order: 15 } })
    const r = await run({ intents: [intent('my-step', { vars: { 'signal.data.title': 'Fix `npm ci`' } }), intent('fix-ci')], config: { steps } })
    assert.equal((r.runtime!.ops('start')[0]!.args[0] as { spec: string }).spec,
      `Run \`/my-step ${c.url} Fix 'npm ci'\`, then run \`/fix-failing-pipeline ${c.url}\`.`)
  })

  test('the url in a prompt keeps its backticks', () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url}' } })
    assert.equal(specFor(['my-step'], 'https://x.example/`a`', dispatchConfig({ steps })), '/my-step https://x.example/`a`')
  })

  test('a run takes the label of each intent, or its kind, in the order of the chain', async () => {
    const r = await run({ intents: [intent('fix-ci'), intent('rebase', { label: 'Rebase onto main' })] })
    const started = r.out.find((e) => e.type === 'run.started')!
    assert.equal((started.payload as { label: string }).label, 'Rebase onto main + fix-ci')
    assert.equal(runViews([started])[0]!.label, 'Rebase onto main + fix-ci')
    assert.equal(runViews([runStarted('l1', c.ref, ['rebase', 'fix-ci'], [])])[0]!.label, 'rebase + fix-ci')
  })

  test('a review starts alone, with its bare slash command as the first prompt', async () => {
    const review = intent('review', { unit: `review:${c.ref}` })
    const r = await run({ intents: [review] })
    assert.deepEqual(r.runtime!.ops('start')[0]!.args[0], {
      spec: `/pr-review ${c.url} comments-only`, workdir: dispatchConfig().workdir, title: `review ${c.url}`
    })
  })

  test('with a report folder, the spec asks for a report at a file of the run, and the start gets that file', async () => {
    const r = await run({ intents: [intent('fix-ci')], config: { reportDir: '/data/reports' } })
    const start = r.runtime!.ops('start')[0]!.args[0] as { spec: string; report_path: string }
    assert.equal(start.report_path, join('/data/reports', `${lease(r.out)}.json`))
    assert.ok(start.spec.startsWith(`/fix-failing-pipeline ${c.url}\n\n`))
    const sentence = start.spec.slice(start.spec.indexOf('\n\n') + 2)
    assert.ok(sentence.includes(start.report_path))
    assert.match(sentence, /"status".*"question".*"evidence".*"facts"/)
    assert.doesNotMatch(sentence, /"summary"/)
    assert.doesNotMatch(sentence, /orca|claude|gitlab|jira/i)
    assert.equal((r.out.find((e) => e.type === 'run.started')!.payload as { spec: string }).spec, start.spec)
  })

  test('with a report folder, a bare run keeps its slash command alone, and gets no report file', async () => {
    const review = intent('review', { unit: `review:${c.ref}` })
    const r = await run({ intents: [review], config: { reportDir: '/data/reports' } })
    assert.deepEqual(r.runtime!.ops('start')[0]!.args[0], {
      spec: `/pr-review ${c.url} comments-only`, workdir: dispatchConfig().workdir, title: `review ${c.url}`
    })
  })

  test('without a report folder, the spec asks for no report', async () => {
    const r = await run({ intents: [intent('fix-ci')] })
    assert.deepEqual(r.runtime!.ops('start')[0]!.args[0], {
      spec: `/fix-failing-pipeline ${c.url}`, workdir: dispatchConfig().workdir, title: `fix-ci ${c.url}`
    })
  })

  test('unmapped_intent_not_started', async () => {
    const r = await run({ intents: [intent('teleport')] })
    assert.equal(r.runtime!.ops('start').length, 0)
    assert.match(r.logs[0]!, /No skill command for the intent kind teleport/)
  })

  test('ask_verdict_starts_nothing', async () => {
    const i = intent('rebase')
    const r = await run({ intents: [i], verdicts: act([i], 'ask') })
    assert.equal(r.runtime!.ops('start').length, 0)
  })

  test('max_running_holds', async () => {
    const units = [1, 2].map((n) => change({ n, repo: `gitlab.example/g/r${n}` }))
    const events = units.map((u, n) => runStarted(`l${n}`, u.ref, ['rebase'], []))
    const r = await run({ intents: [intent('rebase')], events, config: { maxRunning: 2 } })
    assert.equal(r.runtime!.ops('start').length, 0)
  })
})

describe('Dispatch contract tests', () => {
  test('runtime_answers_map_to_events', async () => {
    const base = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const cases: [Parameters<FakeRuntime['polls']['set']>[1], string[]][] = [
      [{ state: 'working' }, []],
      [{ state: 'stopped' }, ['run.stopped', 'lease.released', 'notice.requested']],
      [{ state: 'unknown' }, ['run.unknown']],
      [{ state: 'done', outcome: 'failed', evidence: 'tests fail' }, ['run.finished', 'notice.requested']],
      [{ state: 'needs_input', question: { id: 'q1', text: 'Push?' } }, ['run.needs_input', 'notice.requested']]
    ]
    for (const [poll, types] of cases) {
      const runtime = new FakeRuntime()
      runtime.polls.set('h-l1', poll)
      assert.deepEqual((await run({ events: base, runtime })).types, types, poll.state)
    }
  })

  test('a session closed after it finished or while it waited for you releases its lease without a notice', async () => {
    const started = runStarted('l1', c.ref, ['address-comments'], [], { url: c.url })
    const asked = envelope('run.needs_input', at(1), ['lease:l1'], { lease: 'l1', unit: c.ref, url: c.url, question_id: 'q1', text: 'Push?' })
    const cases: [Envelope[], string][] = [
      [[started, runFinished('l1', 'succeeded', '', at(1))], 'after it finished'],
      [[started, asked], 'while it waited for you']
    ]
    for (const [events, when] of cases) {
      const runtime = new FakeRuntime()
      runtime.polls.set('h-l1', { state: 'stopped' })
      const r = await run({ events, runtime })
      assert.deepEqual(r.types, ['run.stopped', 'lease.released'], when)
      assert.equal((r.out[1]!.payload as { reason: string }).reason, `the session was closed ${when}`)
      assert.match(r.logs[0]!, new RegExp(`was closed ${when}$`))
    }
  })

  test('a finished run of a keep-open kind waits for your review, and asks once', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded', evidence: 'pushed' })
    const r = await run({ events: [runStarted('l1', c.ref, ['address-comments'], [], { url: c.url })], runtime })
    assert.deepEqual(r.types, ['run.finished', 'notice.requested'])
    assert.equal((r.out[0]!.payload as { review?: boolean }).review, true)
    assert.match(JSON.stringify(r.out[1]!.payload), /waits for your review/)
    assert.equal(runViews([runStarted('l1', c.ref, ['address-comments'], []), ...r.out])[0]!.status, 'review')
  })

  test('a run of another kind finishes with no review', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded' })
    const r = await run({ events: [runStarted('l1', c.ref, ['rebase'], [], { url: c.url })], runtime })
    assert.equal((r.out[0]!.payload as { review?: boolean }).review, undefined)
  })

  test('a run that waits for your review stays open until releaseLockAfterMin', async () => {
    const events = [runStarted('l1', c.ref, ['address-comments'], [], { url: c.url }), runFinished('l1', 'succeeded', '', at(1), true)]
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded' })
    assert.deepEqual((await run({ events, now: at(60), runtime })).types, [])
    assert.deepEqual((await run({ events, now: at(1441), runtime })).types, ['lease.released', 'notice.requested'])
  })

  test('a run you mark complete moves to Completed, and closes closeAfterIdleMin after you mark it', async () => {
    const events = [runStarted('l1', c.ref, ['address-comments'], [], { url: c.url }), runFinished('l1', 'succeeded', '', at(1), true), runCompleted('l1', at(120))]
    const view = runViews(events)[0]!
    assert.equal(view.status, 'finished')
    assert.equal(view.status_since, at(120))
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded' })
    assert.deepEqual((await run({ events, now: at(140), runtime })).types, [])
    const late = await run({ events, now: at(151), runtime })
    assert.deepEqual(late.types, ['lease.released'])
    assert.equal((late.out[0]!.payload as { reason: string }).reason, 'finished')
  })

  test('with the default configuration, a finished run closes after 10 minutes', async () => {
    const config = { closeAfterIdleMin: defaults.closeAfterIdleMin }
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url }), runFinished('l1', 'succeeded', '', at(1))]
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded' })
    assert.deepEqual((await run({ events, now: at(10), runtime, config })).types, [])
    assert.deepEqual((await run({ events, now: at(11), runtime, config })).types, ['lease.released'])
  })

  test('a completed run you close closes on the next tick, and saves its transcript', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url }), runFinished('l1', 'succeeded', '', at(1)), runCloseRequested('l1', at(2))]
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded' })
    const r = await run({ events, now: at(3), runtime })
    assert.deepEqual(r.types, ['lease.released'])
    assert.equal((r.out[0]!.payload as { reason: string }).reason, 'you closed it after it finished')
    assert.deepEqual(runtime.ops('stop').map((o) => o.args[0]), ['h-l1'])
    assert.equal(runtime.ops('transcript').length, 1)
  })

  test('a completed run that works again before the close stays open, also after it stops', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url }), runFinished('l1', 'succeeded', '', at(1)), runCloseRequested('l1', at(2))]
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'working' })
    const working = await run({ events, now: at(3), runtime })
    assert.deepEqual(working.types, ['run.resumed'])
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded' })
    assert.deepEqual((await run({ events: [...events, ...working.out], now: at(4), runtime })).types, [])
    assert.equal(runtime.ops('stop').length, 0)
  })

  test('a session that works longer than jobTimeoutMin tells you once', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url })]
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'working' })
    const late = await run({ events, now: at(91), runtime })
    assert.deepEqual(late.types, ['run.notified', 'notice.requested'])
    assert.deepEqual((await run({ events: [...events, ...late.out], now: at(200), runtime })).types, [])
  })

  test('a session that works again gets the full jobTimeoutMin, and tells you again when it hangs', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'working' })
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url })]
    events.push(...(await run({ events, now: at(91), runtime })).out)
    runtime.polls.set('h-l1', { state: 'needs_input', question: { id: 'q1', text: 'Push the fix?' } })
    events.push(...(await run({ events, now: at(100), runtime })).out)
    runtime.polls.set('h-l1', { state: 'working' })
    const resumed = await run({ events, now: at(300), runtime })
    assert.deepEqual(resumed.types, ['run.resumed'])
    events.push(...resumed.out)
    assert.deepEqual((await run({ events, now: at(389), runtime })).types, [])
    assert.deepEqual((await run({ events, now: at(391), runtime })).types, ['run.notified', 'notice.requested'])
  })

  test('the same question after the run went on tells you again', async () => {
    const runtime = new FakeRuntime()
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url })]
    const types: string[][] = []
    for (const [i, state] of (['needs_input', 'needs_input', 'working', 'needs_input'] as const).entries()) {
      runtime.polls.set('h-l1', { state, ...(state === 'needs_input' ? { question: { id: 'q1', text: 'Push the fix?' } } : {}) })
      const r = await run({ events, now: at(i + 1), runtime })
      events.push(...r.out)
      types.push(r.types)
    }
    const asked = ['run.needs_input', 'notice.requested']
    assert.deepEqual(types, [asked, [], ['run.resumed'], asked])
    assert.equal(runViews(events)[0]!.status, 'needs_input')
  })

  test('a second long time with no state of the run tells you again', async () => {
    const runtime = new FakeRuntime()
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url })]
    const tick = async (state: 'unknown' | 'working', min: number) => {
      runtime.polls.set('h-l1', { state })
      const r = await run({ events, now: at(min), runtime })
      events.push(...r.out)
      return r.types
    }
    await tick('unknown', 1)
    assert.deepEqual(await tick('unknown', 92), ['run.notified', 'notice.requested'])
    await tick('working', 93)
    await tick('unknown', 94)
    assert.deepEqual(await tick('unknown', 185), ['run.notified', 'notice.requested'])
  })

  test('a session that closes while it is at work tells you', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'stopped' })
    const r = await run({ events: [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })], runtime })
    assert.deepEqual(r.types, ['run.stopped', 'lease.released', 'notice.requested'])
    assert.match(JSON.stringify(r.out[2]!.payload), /it closed while it was at work/)
  })

  test('a question waits in the session: the run view shows it, and one notice tells you', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'needs_input', question: { id: 'q1', text: 'Push the fix?' } })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const first = await run({ events, runtime })
    assert.deepEqual(first.types, ['run.needs_input', 'notice.requested'])
    assert.match((first.out[1]!.payload as { text: string }).text, /Push the fix\?/)
    const view = runViews([...events, ...first.out])[0]!
    assert.equal(view.status, 'needs_input')
    assert.equal(view.question, 'Push the fix?')
    const again = await run({ events: [...events, ...first.out], runtime, now: at(5) })
    assert.deepEqual(again.types, [])
  })

  test('a question with a summary: the run view and the notice show the summary, and the view keeps the question', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'needs_input', question: { id: 'q1', text: 'Should I push the fix to the branch? The tests pass.', summary: 'Approve the push of the fix' } })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const first = await run({ events, runtime })
    assert.match((first.out[1]!.payload as { text: string }).text, /: Approve the push of the fix$/)
    const view = runViews([...events, ...first.out])[0]!
    assert.equal(view.summary, 'Approve the push of the fix')
    assert.equal(view.question, 'Should I push the fix to the branch? The tests pass.')
  })

  test('a question without a summary has no summary in the run view', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'needs_input', question: { id: 'q1', text: 'Push?' } })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [])]
    const first = await run({ events, runtime })
    assert.equal((first.out[0]!.payload as { summary?: string }).summary, undefined)
    assert.equal(runViews([...events, ...first.out])[0]!.summary, null)
  })

  const report = {
    status: 'succeeded' as const,
    evidence: [{ label: 'Pipeline 9', url: 'https://gitlab.example/my-group/app/-/pipelines/9' }], facts: { traffic: 'none' }
  }

  test('a finished run keeps its report, and the run view shows the summary of the runtime and the evidence of the report', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded', evidence: 'I pushed 1 commit.', summary: 'Fixed the lint error. Nothing waits on you.', report })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const first = await run({ events, runtime })
    const finished = first.out.find((e) => e.type === 'run.finished')!
    assert.deepEqual((finished.payload as { report: unknown }).report, report)
    assert.equal((finished.payload as { summary: string }).summary, 'Fixed the lint error. Nothing waits on you.')
    const view = runViews([...events, ...first.out])[0]!
    assert.equal(view.summary, 'Fixed the lint error. Nothing waits on you.')
    assert.deepEqual(view.evidence, report.evidence)
  })

  test('a finished run with no report shows the summary of the runtime', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded', evidence: 'I pushed 1 commit.', summary: 'Fixed the lint error.' })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const first = await run({ events, runtime })
    assert.equal(runViews([...events, ...first.out])[0]!.summary, 'Fixed the lint error.')
  })

  test('a run that finished with a report summary from an older version still shows that summary', async () => {
    const events = [
      runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url }),
      envelope('run.finished', at(1), ['lease:l1'], { lease: 'l1', outcome: 'succeeded', evidence: 'Old summary.', report: { ...report, summary: 'Old summary.' } })
    ]
    assert.equal(runViews(events)[0]!.summary, 'Old summary.')
  })

  test('a question from a report: the run view shows the summary of the question and the evidence of the report', async () => {
    const runtime = new FakeRuntime()
    const asks = { status: 'needs_input' as const, question: 'Push it?', evidence: report.evidence }
    runtime.polls.set('h-l1', { state: 'needs_input', question: { id: 'report:1', text: 'Push it?', summary: 'The fix is ready.' }, report: asks })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const first = await run({ events, runtime })
    assert.deepEqual((first.out[0]!.payload as { report: unknown }).report, asks)
    const view = runViews([...events, ...first.out])[0]!
    assert.equal(view.summary, 'The fix is ready.')
    assert.deepEqual(view.evidence, report.evidence)
  })

  test('a run with no report has no evidence and no summary in the run view while it works', async () => {
    const view = runViews([runStarted('l1', c.ref, ['fix-ci'], [])])[0]!
    assert.deepEqual(view.evidence, [])
    assert.equal(view.summary, null)
  })

  test('a report in an unknown shape is left out of the run events', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'done', outcome: 'succeeded', evidence: 'done', report: { status: 'done' } as never })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const first = await run({ events, runtime })
    const finished = first.out.find((e) => e.type === 'run.finished')!
    assert.equal((finished.payload as { report?: unknown }).report, undefined)
    assert.deepEqual(runViews([...events, ...first.out])[0]!.evidence, [])
  })

  test('a run that works again after its question shows no question', async () => {
    const events = [runStarted('l1', c.ref, ['fix-ci'], []),
      envelope('run.needs_input', at(1), ['lease:l1'], { lease: 'l1', unit: c.ref, url: null, question_id: 'q1', text: 'Push?' }),
      envelope('run.resumed', at(2), ['lease:l1'], { lease: 'l1' })]
    const view = runViews(events)[0]!
    assert.equal(view.status, 'working')
    assert.equal(view.question, null)
  })

  test('an answer in an unknown shape stops all starts', async () => {
    const runtime = new FakeRuntime()
    runtime.startError = new AdapterError('invalid', 'no handle')
    const r = await run({ intents: [intent('rebase')], runtime })
    assert.ok(r.types.includes('runtime.broken'))
    assert.equal(readLeases(r.out).runtimeBroken !== null, true)
  })
})

describe('Dispatch boundary tests', () => {
  test('unknown_runtime_state_holds_lease', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'unknown' })
    const events = [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })]
    const first = await run({ events, runtime })
    const later = await run({ events: [...events, ...first.out], runtime, now: at(120), intents: [intent('rebase')] })
    assert.ok(!later.types.includes('lease.released'))
    assert.equal(runtime.ops('start').length, 0)
    assert.ok(later.types.includes('run.notified'))
  })

  test('a poll that fails logs the reason and holds the lease', async () => {
    const runtime = new FakeRuntime()
    runtime.pollError = new AdapterError('unavailable', 'orca is not installed or not on the PATH')
    const r = await run({ events: [runStarted('l1', c.ref, ['fix-ci'], [], { url: c.url })], runtime })
    assert.deepEqual(r.types, ['run.unknown'])
    assert.match(r.logs.join('\n'), /trying again on the next tick: orca is not installed or not on the PATH/)
  })

  test('follow_only_starts_nothing', async () => {
    const r = await run({ intents: [intent('rebase')], followOnly: true })
    assert.equal(r.runtime!.ops('start').length, 0)
  })
})

describe('Notifications of a run', () => {
  const ended = async (kinds: string[], poll: Parameters<FakeRuntime['polls']['set']>[1], notify: StepMoment[] | undefined) => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', poll)
    const steps = stepsWith(Object.fromEntries(kinds.map((k) => [k, { show: { notify } }])))
    const r = await run({ events: [runStarted('l1', c.ref, kinds, [], { url: c.url })], runtime, config: { steps } })
    return r.out.filter((e) => e.type === 'notice.requested').map((e) => (e.payload as { title: string }).title)
  }
  const done = { state: 'done', outcome: 'succeeded' } as const
  const failed = { state: 'done', outcome: 'failed', evidence: 'tests fail' } as const

  test('a finished run notifies you when a step of the run has finished in its show.notify', async () => {
    assert.deepEqual(await ended(['rebase'], done, ['finished']), ['Claude rebase finished'])
    assert.deepEqual(await ended(['rebase'], done, ['failed']), [])
    assert.deepEqual(await ended(['rebase'], done, undefined), [])
    assert.deepEqual(await ended(['address-comments'], done, ['finished']), ['Claude address-comments waits for your review'])
  })

  test('a failed run notifies you when a step of the run has failed in its show.notify', async () => {
    assert.deepEqual(await ended(['fix-ci'], failed, ['failed']), ['Claude fix-ci needs you'])
    assert.deepEqual(await ended(['fix-ci'], failed, ['finished']), [])
  })

  test('the moments of each step of a chained run count', async () => {
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', done)
    const steps = stepsWith({ rebase: { show: { notify: [] } }, 'fix-ci': { show: { notify: ['finished'] } } })
    const r = await run({ events: [runStarted('l1', c.ref, ['rebase', 'fix-ci'], [], { url: c.url })], runtime, config: { steps } })
    assert.deepEqual(r.types, ['run.finished', 'notice.requested'])
  })

  test('a run notifies you at its start when a step of the run lists started', async () => {
    const started = async (notify: StepMoment[]) => {
      const i = intent('rebase')
      const r = await run({ intents: [i], verdicts: act([i]), config: { steps: stepsWith({ rebase: { show: { notify } } }) } })
      return r.out.filter((e) => e.type === 'notice.requested').map((e) => (e.payload as { title: string }).title)
    }
    assert.deepEqual(await started(['started']), ['Claude rebase started'])
    assert.deepEqual(await started(['finished', 'failed']), [])
  })

  test('a step cannot turn off the notification of a question', async () => {
    assert.deepEqual(await ended(['fix-ci'], { state: 'needs_input', question: { id: 'q1', text: 'Push?' } }, []), ['Claude fix-ci needs you'])
  })

  test('the default steps keep the notifications of a started, a finished and a failed run', async () => {
    for (const kind of ['review', 'rebase', 'fix-ci', 'address-comments', 'triage', 'verify', 'release', 'announce', 'close', 'open-regression']) {
      assert.deepEqual(defaults.steps[kind]!.show?.notify, ['started', 'finished', 'failed'], kind)
    }
  })
})

describe('Dispatch behavior tests', () => {
  test('fix_ci_run_end_to_end', async () => {
    const runtime = new FakeRuntime()
    const i = intent('fix-ci')
    const started = await run({ intents: [i], runtime })
    assert.equal(started.types[0], 'run.started')
    const id = lease(started.out)
    const handle = (started.out[0]!.payload as { handle: string }).handle
    let events = [...started.out]
    runtime.polls.set(handle, { state: 'done', outcome: 'succeeded', evidence: 'pipeline green' })
    const finished = await run({ events, runtime, now: at(10) })
    assert.deepEqual(finished.types, ['run.finished', 'notice.requested'])
    events = [...events, ...finished.out]
    const closed = await run({ events, runtime, now: at(41) })
    assert.deepEqual(closed.types, ['lease.released'])
    assert.equal(readLeases([...events, ...closed.out]).open.has(id), false)
  })

  test('a lost run closes at once, with its transcript and one notice', async () => {
    const events = [runStarted('l1', c.ref, ['review'], [], { url: c.url })]
    const runtime = new FakeRuntime()
    runtime.polls.set('h-l1', { state: 'lost' })
    const r = await run({ events, runtime })
    assert.deepEqual(r.runtime!.ops('stop').map((o) => o.args[0]), ['h-l1'])
    assert.equal(r.transcripts.length, 1)
    assert.deepEqual(r.types, ['lease.released', 'notice.requested'])
  })

  test('the sweep keeps the handles of the open runs and the idle time', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [], { url: c.url })]
    const r = await run({ events, followOnly: true, config: { closeAfterIdleMin: 0 } })
    assert.deepEqual(r.runtime!.ops('sweep').map((o) => o.args), [['/work/automations', ['h-l1'], 0]])
  })

  test('a closed untracked session leaves its transcript and a log line', async () => {
    const runtime = new FakeRuntime()
    runtime.swept = [{ title: 'Old review', text: 'old output', closed: true }, { title: 'Stuck', text: '', closed: false }]
    const r = await run({ runtime })
    assert.equal(r.transcripts.length, 1)
    assert.match(r.transcripts[0]!, /^untracked-/)
    assert.deepEqual(r.logs, ['Closed the untracked session "Old review"', 'Could not close the untracked session "Stuck", trying again on the next tick'])
  })

  test('an unreachable runtime makes the sweep silent', async () => {
    const runtime = new FakeRuntime()
    runtime.sweepError = new AdapterError('unavailable', 'down')
    const r = await run({ runtime })
    assert.deepEqual(r.logs, [])
  })
})
