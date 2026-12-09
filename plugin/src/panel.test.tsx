// Runs the panel in Node with canned engine answers.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const status = {
  ok: true,
  decisions: [{ id: 'c1', question: 'Run merge on app!1?', options: ['run', 'skip'], default: 'skip', expires_at: '2030-01-01T00:00:00.000Z', cost_if_wrong: 'a merge', diff_excerpt: '', url: 'https://gitlab.example/g/app/-/merge_requests/3' },
    { id: 'c2', question: 'Push the fix?', options: ['yes', 'no'], default: 'no', expires_at: '2030-01-01T00:00:00.000Z', cost_if_wrong: 'a push', diff_excerpt: '', url: 'https://gitlab.example/g/app/-/merge_requests/2', lease: 'l1' }],
  units: [{ id: 'u1', title: 'x', state: 'MERGED', mark: null, stuck_since: '2026-12-01T00:00:00.000Z', paused: false, urls: ['https://gitlab.example/g/app/-/merge_requests/1'] }],
  runs: [{ lease: 'l1', unit: 'u2', kinds: ['fix-ci'], url: 'https://gitlab.example/g/app/-/merge_requests/2', handle: 'worker:ctx_1', session_open: true, status: 'needs_input', status_since: '2026-12-01T00:00:00.000Z', outcome: null, started_at: '2026-12-01T00:00:00.000Z', reason: '' },
    { lease: 'l2', unit: 'u3', kinds: ['merge'], url: 'https://gitlab.example/g/app/-/merge_requests/4', handle: '', status: 'working', status_since: new Date().toISOString(), outcome: null, started_at: new Date().toISOString(), reason: '' },
    { lease: 'l3', unit: 'u4', kinds: ['fix-ci'], url: 'https://gitlab.example/g/app/-/merge_requests/5', handle: 'worker:ctx_3', session_open: false, status: 'failed', status_since: '2026-12-02T00:00:00.000Z', outcome: 'failed', started_at: '2026-12-01T00:00:00.000Z', reason: '' }],
  health: { runtime_broken: null }
}

test('shows_three_lists', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => status } }) })
  assert.ok(view.find({ text: 'Decisions (2)' }))
  assert.ok(view.find({ text: 'Stuck units (1)' }))
  assert.ok(view.find({ text: 'Running agents (2)' }))
  assert.ok(view.find({ label: 'Ended runs (1)' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('card_shows_default_and_expiry, and answer_calls_api', async () => {
  const answers: unknown[] = []
  const view = await mount(panel, {
    host: mockHost({ requests: { 'inbox.status': () => status, 'inbox.answer': (input) => (answers.push(input), { ok: true }) } })
  })
  assert.ok(view.find({ text: /Default skip/ }))
  await view.press({ text: 'run' })
  assert.deepEqual(answers, [{ id: 'c1', option: 'run' }])
  await view.unmount()
})

test('api_error_shown', async () => {
  const view = await mount(panel, {
    host: mockHost({ requests: { 'inbox.status': () => status, 'inbox.answer': () => ({ ok: false, error: 'no open decision c1' }) } })
  })
  await view.press({ text: 'run' })
  assert.ok(view.find({ text: /no open decision c1/ }))
  assert.ok(view.find({ text: 'Decisions (2)' }))
  await view.unmount()
})

test('pressing a stuck unit opens its merge request', async () => {
  const host = mockHost({ requests: { 'inbox.status': () => status } })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', label: 'app!1' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example/g/app/-/merge_requests/1' }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('pressing the link of a decision opens its merge request', async () => {
  const host = mockHost({ requests: { 'inbox.status': () => status } })
  const view = await mount(panel, { host })
  await view.press({ text: 'Open app!3' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example/g/app/-/merge_requests/3' }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a running agent card opens its session or its merge request', async () => {
  const focused: unknown[] = []
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.focus': (input) => (focused.push(input), { ok: true }) } })
  const view = await mount(panel, { host })
  await view.press({ testId: 'session-l1' })
  assert.deepEqual(focused, [{ handle: 'worker:ctx_1' }])
  await view.press({ testId: 'mr-l1' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example/g/app/-/merge_requests/2' }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a running agent with no session shows only its merge request', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => status } }) })
  assert.equal(view.find({ testId: 'session-l2' }), null)
  assert.ok(view.find({ testId: 'mr-l2' }))
  await view.unmount()
})

test('the agent that needs you comes first, with its badge', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => status } }) })
  const titles = view.findAll({ type: 'Card' }).map((c) => c.label).filter((l) => l?.includes(' · '))
  assert.deepEqual(titles, ['app!2 · fix-ci', 'app!4 · merge'])
  assert.ok(view.find({ type: 'Badge', text: 'Needs you' }))
  assert.ok(view.find({ type: 'Badge', text: 'Working' }))
  await view.unmount()
})

test('an agent that works longer than 90 minutes shows a long run', async () => {
  const old = { ...status, runs: status.runs.map((r) => (r.lease === 'l2' ? { ...r, started_at: new Date(Date.now() - 91 * 60_000).toISOString() } : r)) }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => old } }) })
  assert.ok(view.find({ type: 'Badge', text: 'Long run' }))
  await view.unmount()
})

test('an ended run sits in the closed Ended runs section with no stop', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => status } }) })
  assert.equal(view.find({ testId: 'mr-l3' }), null)
  await view.toggle({ label: 'Ended runs (1)' })
  assert.ok(view.find({ testId: 'mr-l3' }))
  assert.equal(view.find({ testId: 'session-l3' }), null)
  assert.equal(view.find({ testId: 'stop-l3' }), null)
  assert.ok(view.find({ type: 'Badge', text: 'Failed' }))
  await view.unmount()
})

test('stop asks first, then stops the run', async () => {
  const stops: unknown[] = []
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.stop': (input) => (stops.push(input), { ok: true }) } })
  const view = await mount(panel, { host })
  await view.press({ testId: 'stop-l1' })
  assert.deepEqual(stops, [])
  assert.ok(view.find({ text: /Stop this agent\? Landing crew closes its session\./ }))
  await view.press({ testId: 'confirm-stop-l1' })
  assert.deepEqual(stops, [{ lease: 'l1' }])
  await view.unmount()
})

test('keep cancels the stop', async () => {
  const stops: unknown[] = []
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.stop': (input) => (stops.push(input), { ok: true }) } })
  const view = await mount(panel, { host })
  await view.press({ testId: 'stop-l1' })
  await view.press({ testId: 'keep-l1' })
  assert.deepEqual(stops, [])
  assert.ok(view.find({ testId: 'stop-l1' }))
  await view.unmount()
})

test('a session that Orca cannot show gives an error', async () => {
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.focus': () => ({ ok: false, error: 'Orca did not show the terminal of worker:ctx_1: terminal_exited' }) } })
  const view = await mount(panel, { host })
  await view.press({ testId: 'session-l1' })
  assert.ok(view.find({ text: /terminal_exited/ }))
  assert.deepEqual(host.callsOf('shell.openExternal'), [])
  await view.unmount()
})

test('a decision that a running session asks opens that session', async () => {
  const focused: unknown[] = []
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.focus': (input) => (focused.push(input), { ok: true }) } })
  const view = await mount(panel, { host })
  await view.press({ testId: 'session-c2' })
  assert.deepEqual(focused, [{ handle: 'worker:ctx_1' }])
  assert.ok(view.find({ text: 'Open app!2' }))
  await view.unmount()
})

test('a decision whose session closed shows no session link', async () => {
  const closed = { ...status, runs: status.runs.map((r) => (r.lease === 'l1' ? { ...r, session_open: false } : r)) }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => closed } }) })
  assert.equal(view.find({ testId: 'session-c2' }), null)
  assert.ok(view.find({ text: 'Open app!2' }))
  await view.unmount()
})
