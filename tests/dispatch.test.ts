import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AdapterError, envelope, stableId, type Envelope, type Instant, type Intent, type Verdict } from '../src/core/index.ts'
import { dispatch, readLeases, runViews, type DispatchConfig } from '../src/dispatch/index.ts'
import { at, change, dispatchConfig, FakeRuntime, recv, runCompleted, runFinished, runStarted } from './helpers.ts'

const c = change()

function intent(kind: string, over: Partial<Intent> = {}): Intent {
  const signals = over.signals ?? [`sig-${kind}`]
  return {
    id: stableId('intent', kind, over.unit ?? c.ref, ...signals), kind, unit: c.ref, repo: c.repo, url: c.url,
    refs: [c.ref, `branch:${c.repo}@${c.branch}`], signals, caused_by: null, reason: `${kind} reason`, ...over
  }
}

const act = (intents: Intent[], level: Verdict['level'] = 'act_and_report'): Verdict[] =>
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

describe('Dispatch unit tests', () => {
  test('one_lease_per_unit', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [])]
    const r = await run({ intents: [intent('fix-ci')], events })
    assert.equal(r.runtime!.ops('start').length, 0)
  })

  test('skip_dirty_branch', async () => {
    const dirty = recv('workspace.dirty', { reason: 'uncommitted changes' }, { refs: [`branch:${c.repo}@${c.branch}`] })
    const r = await run({ intents: [intent('rebase')], events: [dirty] })
    assert.equal(r.runtime!.ops('start').length, 0)
    assert.deepEqual(r.types, ['intent.blocked'])
    const later = await run({ intents: [intent('rebase')], events: [dirty, ...r.out], now: at(31) })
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

  test('no_runtime_waits_ready', async () => {
    const r = await run({ intents: [intent('rebase')], runtime: null })
    assert.deepEqual(r.out, [])
  })

  test('skill_from_configuration', async () => {
    const r = await run({ intents: [intent('rebase')], config: { skills: { rebase: '/my-rebase {url} now' } } })
    const spec = (r.runtime!.ops('start')[0]!.args[0] as { spec: string }).spec
    assert.match(spec, new RegExp(`^/my-rebase ${c.url} now`))
  })

  test('chained kinds share one session in order', async () => {
    const r = await run({ intents: [intent('fix-ci'), intent('rebase')] })
    const spec = (r.runtime!.ops('start')[0]!.args[0] as { spec: string }).spec
    assert.match(spec, /^Run `\/update-branch .*`, then run `\/fix-failing-pipeline .*`\./)
  })

  test('a review starts alone, with its bare slash command as the first prompt', async () => {
    const review = intent('review', { unit: `review:${c.ref}` })
    const r = await run({ intents: [review] })
    assert.deepEqual(r.runtime!.ops('start')[0]!.args[0], {
      spec: `/pr-review ${c.url} comments-only`, workdir: dispatchConfig().workdir, title: `review ${c.url}`
    })
  })

  test('unmapped_intent_not_started', async () => {
    const r = await run({ intents: [intent('teleport')] })
    assert.equal(r.runtime!.ops('start').length, 0)
    assert.match(r.logs[0]!, /No skill command for the intent kind teleport/)
  })

  test('propose_verdict_starts_nothing', async () => {
    const i = intent('rebase')
    const r = await run({ intents: [i], verdicts: act([i], 'propose') })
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
