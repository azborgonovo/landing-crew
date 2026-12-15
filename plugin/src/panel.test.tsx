// Runs the panel in Node with canned engine answers.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { gist } from './panel'

const mr = (n: number) => `https://gitlab.example/g/app/-/merge_requests/${n}`
const item = 'https://tracker.example/browse/PROJ-7'

const status = {
  ok: true,
  decisions: [{ id: 'c1', unit: 'u5', question: 'Run merge on app!3?', options: ['run', 'skip'], default: 'skip', expires_at: '2030-01-01T00:00:00.000Z', cost_if_wrong: 'a merge', diff_excerpt: '', url: mr(3) }],
  units: [
    { id: 'u1', title: 'x', state: 'MERGED', mark: 'no production deploy', stuck_since: '2026-12-01T00:00:00.000Z', blocked: null, paused: false, urls: [mr(1)], item_url: null },
    { id: 'u6', title: 'y', state: 'IN_REVIEW', mark: null, stuck_since: null, blocked: { reason: 'app has uncommitted changes', since: '2026-12-01T00:00:00.000Z' }, paused: true, urls: [mr(6), item], item_url: item },
    { id: 'u7', title: 'z', state: 'IN_REVIEW', mark: null, stuck_since: null, blocked: null, paused: false, urls: [mr(7)], item_url: null }
  ],
  runs: [
    { lease: 'l2', unit: 'u3', kinds: ['rebase'], url: mr(4), item_url: null, handle: 'terminal:t2', session_open: true, status: 'working', status_since: new Date().toISOString(), outcome: null, started_at: new Date().toISOString(), reason: '', question: null },
    { lease: 'l1', unit: 'u2', kinds: ['fix-ci'], url: mr(2), item_url: item, handle: 'terminal:t1', session_open: true, status: 'needs_input', status_since: '2026-12-01T00:00:00.000Z', outcome: null, started_at: '2026-12-01T00:00:00.000Z', reason: '', question: 'Push the fix to the MR branch?' },
    { lease: 'l3', unit: 'u4', kinds: ['triage'], url: item, item_url: item, handle: 'terminal:t3', session_open: false, status: 'failed', status_since: '2026-12-02T00:00:00.000Z', outcome: 'failed', started_at: '2026-12-01T00:00:00.000Z', reason: '' , question: null }
  ],
  health: { runtime_broken: null }
}

const host = (requests: Record<string, (input: any) => unknown> = {}) => mockHost({ requests: { 'inbox.status': () => status, ...requests } })

test('shows the dispatched agents and the stuck units, with no decisions section', async () => {
  const view = await mount(panel, { host: host() })
  assert.ok(view.find({ text: 'Dispatched agents (3)' }))
  assert.ok(view.find({ text: 'Stuck units (3)' }))
  assert.equal(view.find({ text: /^Decisions/ }), null)
  assert.equal(view.find({ label: /Ended runs/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('finished agents show under a Finished heading, hidden until you expand them', async () => {
  const done = { ...status.runs[0], lease: 'l8', unit: 'u8', url: mr(8), status: 'finished', outcome: 'succeeded', started_at: new Date(Date.now() - 40 * 60_000).toISOString(), status_since: new Date(Date.now() - 5 * 60_000).toISOString() }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => ({ ...status, runs: [...status.runs, done] }) } }) })
  assert.ok(view.find({ text: 'Dispatched agents (3)' }))
  assert.ok(view.find({ text: '1 at work' }))
  assert.equal(view.find({ label: 'app!8 · rebase' }), null)
  assert.ok(view.find({ text: 'Completed (1)' }))
  await view.press({ testId: 'toggle-finished' })
  assert.ok(view.find({ label: 'app!8 · rebase' }))
  assert.ok(view.find({ type: 'Badge', text: 'Completed' }))
  assert.ok(view.find({ text: '5m ago' }))
  assert.equal(view.find({ text: '40m ago' }), null)
  await view.press({ testId: 'toggle-finished' })
  assert.equal(view.find({ label: 'app!8 · rebase' }), null)
  await view.unmount()
})

test('a run shows its label in place of its kinds', async () => {
  const labelled = { ...status.runs[0], label: 'Staging smoke test' }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => ({ ...status, runs: [labelled] }) } }) })
  assert.ok(view.find({ label: 'app!4 · Staging smoke test' }))
  assert.equal(view.find({ label: 'app!4 · rebase' }), null)
  await view.unmount()
})

test('with no finished agent, the Finished section is hidden', async () => {
  const view = await mount(panel, { host: host() })
  assert.equal(view.find({ text: /^Completed \(/ }), null)
  assert.equal(view.find({ testId: 'toggle-finished' }), null)
  await view.unmount()
})

test('with nothing stuck, the stuck units section is hidden', async () => {
  const calm = { ...status, decisions: [], units: [status.units[2]] }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => calm } }) })
  assert.equal(view.find({ text: /^Stuck units/ }), null)
  await view.unmount()
})

test('the agent that needs you comes first, with its question', async () => {
  const view = await mount(panel, { host: host() })
  const titles = view.findAll({ type: 'ListItem' }).map((c) => c.label).filter((l) => l?.includes(' · ') && !l.includes('waits to start'))
  assert.deepEqual(titles, ['app!2 · fix-ci', 'PROJ-7 · triage', 'app!4 · rebase'])
  assert.ok(view.find({ type: 'Badge', text: 'Needs you' }))
  assert.ok(view.find({ text: 'Push the fix to the MR branch?' }))
  await view.unmount()
})

test('a dispatched agent opens its session, its merge request and its work item', async () => {
  const focused: unknown[] = []
  const h = host({ 'inbox.focus': (input) => (focused.push(input), { ok: true }) })
  const view = await mount(panel, { host: h })
  await view.press({ testId: 'session-l1' })
  assert.deepEqual(focused, [{ handle: 'terminal:t1' }])
  await view.press({ testId: 'mr-l1' })
  await view.press({ testId: 'item-l1' })
  assert.deepEqual(h.callsOf('shell.openExternal'), [{ url: mr(2) }, { url: item }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a triage run links its work item once, and no merge request', async () => {
  const view = await mount(panel, { host: host() })
  assert.equal(view.find({ testId: 'mr-l3' }), null)
  assert.ok(view.find({ testId: 'item-l3' }))
  await view.unmount()
})

test('a run whose session closed shows no session link and no stop', async () => {
  const view = await mount(panel, { host: host() })
  assert.equal(view.find({ testId: 'session-l3' }), null)
  assert.equal(view.find({ testId: 'stop-l3' }), null)
  assert.ok(view.find({ type: 'Badge', text: 'Failed' }))
  await view.unmount()
})

test('an agent that works longer than 90 minutes shows a long run', async () => {
  const old = { ...status, runs: status.runs.map((r) => (r.lease === 'l2' ? { ...r, started_at: new Date(Date.now() - 91 * 60_000).toISOString() } : r)) }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => old } }) })
  assert.ok(view.find({ type: 'Badge', text: 'Long run' }))
  await view.unmount()
})

test('stop asks first, then stops the run', async () => {
  const stops: unknown[] = []
  const view = await mount(panel, { host: host({ 'inbox.stop': (input) => (stops.push(input), { ok: true }) }) })
  await view.press({ testId: 'stop-l1' })
  assert.deepEqual(stops, [])
  assert.ok(view.find({ text: /Stop this agent\? Landing crew closes its session\./ }))
  await view.press({ testId: 'confirm-stop-l1' })
  assert.deepEqual(stops, [{ lease: 'l1' }])
  await view.unmount()
})

test('keep cancels the stop', async () => {
  const stops: unknown[] = []
  const view = await mount(panel, { host: host({ 'inbox.stop': (input) => (stops.push(input), { ok: true }) }) })
  await view.press({ testId: 'stop-l1' })
  await view.press({ testId: 'keep-l1' })
  assert.deepEqual(stops, [])
  assert.ok(view.find({ testId: 'stop-l1' }))
  await view.unmount()
})

test('a session that Orca cannot show gives an error', async () => {
  const h = host({ 'inbox.focus': () => ({ ok: false, error: 'Orca did not show the terminal of terminal:t1: terminal_exited' }) })
  const view = await mount(panel, { host: h })
  await view.press({ testId: 'session-l1' })
  assert.ok(view.find({ text: /terminal_exited/ }))
  assert.deepEqual(h.callsOf('shell.openExternal'), [])
  await view.unmount()
})

test('a session that closed after the panel loaded says so and loses its open button', async () => {
  let closed = false
  const h = mockHost({
    requests: {
      'inbox.status': () => ({ ...status, runs: status.runs.map((r) => (r.lease === 'l1' ? { ...r, session_open: !closed } : r)) }),
      'inbox.focus': () => ((closed = true), { ok: false, closed: true, error: 'The session of this run is closed.' })
    }
  })
  const view = await mount(panel, { host: h })
  await view.press({ testId: 'session-l1' })
  assert.ok(view.find({ text: 'The session of this run is closed.' }))
  assert.equal(view.find({ testId: 'session-l1' }), null)
  await view.unmount()
})

test('a step that waits to start shows in stuck units, and start answers its card', async () => {
  const answers: unknown[] = []
  const view = await mount(panel, { host: host({ 'inbox.answer': (input) => (answers.push(input), { ok: true }) }) })
  assert.ok(view.find({ label: 'app!3 · waits to start' }))
  assert.ok(view.find({ text: /Skip by default/ }))
  await view.press({ type: 'Button', text: 'Start' })
  assert.deepEqual(answers, [{ id: 'c1', option: 'run' }])
  await view.unmount()
})

test('a refused answer shows its error', async () => {
  const view = await mount(panel, { host: host({ 'inbox.answer': () => ({ ok: false, error: 'no open decision c1' }) }) })
  await view.press({ type: 'Button', text: 'Skip' })
  assert.ok(view.find({ text: /no open decision c1/ }))
  await view.unmount()
})

test('a stuck unit shows its state and mark, and opens its merge request', async () => {
  const h = host()
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: 'no production deploy' }))
  await view.press({ testId: 'mr-u1' })
  assert.deepEqual(h.callsOf('shell.openExternal'), [{ url: mr(1) }])
  assert.equal(view.find({ testId: 'item-u1' }), null)
  assert.equal(view.find({ testId: 'mr-u7' }), null)
  await view.unmount()
})

test('a held-back, paused unit shows the reason, its work item and resume', async () => {
  const resumed: unknown[] = []
  const h = host({ 'inbox.resume': (input) => (resumed.push(input), { ok: true }) })
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: 'paused · app has uncommitted changes' }))
  await view.press({ testId: 'item-u6' })
  assert.deepEqual(h.callsOf('shell.openExternal'), [{ url: item }])
  await view.press({ testId: 'resume-u6' })
  assert.deepEqual(resumed, [{ unit: 'u6' }])
  await view.unmount()
})

test('the panel reads the status again when the worker says that it changed', async () => {
  let reads = 0
  const later = { ...status, runs: [...status.runs, { ...status.runs[0], lease: 'l9', unit: 'u9', url: mr(9) }] }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => (reads++ === 0 ? status : later) } }) })
  assert.ok(view.find({ text: 'Dispatched agents (3)' }))
  await view.post('inbox.changed', {})
  await view.settled()
  assert.ok(view.find({ text: 'Dispatched agents (4)' }))
  await view.unmount()
})

test('the panel shows when the engine last checked the sessions', async () => {
  const fresh = { ...status, last_tick: new Date(Date.now() - 60_000).toISOString() }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => fresh } }) })
  assert.ok(view.find({ text: /· sessions checked 1m ago$/ }))
  assert.equal(view.find({ type: 'Callout', label: 'The status is out of date' }), null)
  await view.unmount()
})

test('a status that no tick checked for 10 minutes gets a warning', async () => {
  const old = { ...status, last_tick: new Date(Date.now() - 11 * 60_000).toISOString() }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => old } }) })
  assert.ok(view.find({ type: 'Callout', label: 'The status is out of date' }))
  await view.unmount()
})

test('Check now asks the worker for a follow-only tick', async () => {
  let follows = 0
  const view = await mount(panel, { host: host({ 'inbox.follow': () => (follows++, { ok: true }) }) })
  await view.press({ testId: 'follow' })
  assert.equal(follows, 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the header counts the agents and steps that need you, and the agents at work', async () => {
  const view = await mount(panel, { host: host() })
  assert.ok(view.find({ type: 'Badge', text: '3 need you' }))
  assert.ok(view.find({ text: '1 at work' }))
  await view.unmount()
})

test('with nothing that needs you, the header shows no badge', async () => {
  const calm = { ...status, decisions: [], runs: [status.runs[0]] }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => calm } }) })
  assert.equal(view.find({ type: 'Badge', text: /need/ }), null)
  await view.unmount()
})

test('dismiss hides an error', async () => {
  const view = await mount(panel, { host: host({ 'inbox.answer': () => ({ ok: false, error: 'no open decision c1' }) }) })
  await view.press({ type: 'Button', text: 'Skip' })
  await view.press({ testId: 'dismiss-error' })
  assert.equal(view.find({ text: /no open decision c1/ }), null)
  await view.unmount()
})

test('an agent with a summary shows only the summary', async () => {
  const summed = { ...status, runs: status.runs.map((r) => (r.lease === 'l1' ? { ...r, summary: 'Approve the push of the fix' } : r)) }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => summed } }) })
  assert.ok(view.find({ text: 'Approve the push of the fix' }))
  assert.equal(view.find({ type: 'Text', text: 'Push the fix to the MR branch?' }), null)
  assert.equal(view.find({ type: 'Collapsible' }), null)
  await view.unmount()
})

const pipeline = 'https://gitlab.example/g/app/-/pipelines/9'
const reported = {
  ...status,
  runs: status.runs.map((r) => (r.lease === 'l3' ? { ...r, summary: 'The triage found no owner for PROJ-7.', evidence: [{ label: 'Pipeline 9', url: pipeline }, { label: 'Log', url: item }] } : r))
}

test('a run with a report shows its summary and its evidence links', async () => {
  const h = mockHost({ requests: { 'inbox.status': () => reported } })
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ type: 'Text', text: 'The triage found no owner for PROJ-7.' }))
  assert.ok(view.find({ type: 'Link', text: 'Pipeline 9' }))
  assert.ok(view.find({ type: 'Link', text: 'Log' }))
  await view.press({ testId: 'evidence-l3-0' })
  assert.deepEqual(h.callsOf('shell.openExternal'), [{ url: pipeline }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a run with no evidence shows no evidence links', async () => {
  const view = await mount(panel, { host: host() })
  assert.equal(view.find({ type: 'Link' }), null)
  await view.unmount()
})

test('an agent without a summary shows its question', async () => {
  const view = await mount(panel, { host: host() })
  assert.ok(view.find({ text: 'Push the fix to the MR branch?' }))
  await view.unmount()
})

test('a question without a summary shows only its first sentence, without links', async () => {
  const long = 'I fixed the review thread on [the MR](https://gitlab.example/g/app/-/merge_requests/2): https://gitlab.example/x. **Tests** pass. Should I push?'
  const asking = { ...status, runs: status.runs.map((r) => (r.lease === 'l1' ? { ...r, question: long } : r)) }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => asking } }) })
  assert.ok(view.find({ type: 'Text', text: 'I fixed the review thread on the MR.' }))
  assert.equal(view.find({ type: 'Text', text: /https:|Should I push/ }), null)
  await view.unmount()
})

test('a gist is at most 120 characters', () => {
  assert.equal(gist(`${'word '.repeat(40)}end.`).length, 120)
  assert.equal(gist('Push the fix? Tests pass.'), 'Push the fix?')
})

test('a run that waits for your review stays with the dispatched agents, and Mark complete completes it', async () => {
  const review = { ...status.runs[0], lease: 'l9', unit: 'u9', kinds: ['address-comments'], url: mr(9), status: 'review', outcome: 'succeeded', status_since: new Date(Date.now() - 5 * 60_000).toISOString() }
  const completes: unknown[] = []
  const view = await mount(panel, { host: host({ 'inbox.status': () => ({ ...status, runs: [...status.runs, review] }), 'inbox.complete': (input) => (completes.push(input), { ok: true }) }) })
  assert.ok(view.find({ text: 'Dispatched agents (4)' }))
  assert.ok(view.find({ type: 'Badge', text: 'Review' }))
  assert.equal(view.find({ text: /^Completed \(/ }), null)
  assert.ok(view.find({ text: /1 to review/ }))
  await view.press({ testId: 'complete-l9' })
  assert.deepEqual(completes, [{ lease: 'l9' }])
  await view.unmount()
})

test('only a run that waits for your review offers Mark complete', async () => {
  const view = await mount(panel, { host: host() })
  assert.equal(view.find({ testId: 'complete-l1' }), null)
  assert.equal(view.find({ testId: 'complete-l2' }), null)
  await view.unmount()
})

const finishedRun = { ...status.runs[0], lease: 'l8', unit: 'u8', url: mr(8), status: 'finished', outcome: 'succeeded' }

test('the check of a completed run closes its session with no confirmation', async () => {
  const closes: unknown[] = []
  const view = await mount(panel, { host: host({ 'inbox.status': () => ({ ...status, runs: [finishedRun] }), 'inbox.close': (input) => (closes.push(input), { ok: true }) }) })
  await view.press({ testId: 'toggle-finished' })
  assert.equal(view.find({ testId: 'stop-l8' }), null)
  await view.press({ testId: 'close-l8' })
  assert.deepEqual(closes, [{ lease: 'l8' }])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a completed run whose session closed offers no close', async () => {
  const view = await mount(panel, { host: host({ 'inbox.status': () => ({ ...status, runs: [{ ...finishedRun, session_open: false }] }) }) })
  await view.press({ testId: 'toggle-finished' })
  assert.equal(view.find({ testId: 'close-l8' }), null)
  assert.equal(view.find({ testId: 'stop-l8' }), null)
  await view.unmount()
})

test('only a completed run offers Close session', async () => {
  const view = await mount(panel, { host: host() })
  assert.equal(view.find({ label: 'Close session' }), null)
  await view.unmount()
})
