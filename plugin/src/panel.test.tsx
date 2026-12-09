// Runs the panel in Node with canned engine answers.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const status = {
  ok: true,
  decisions: [{ id: 'c1', question: 'Run merge on app!1?', options: ['run', 'skip'], default: 'skip', expires_at: '2030-01-01T00:00:00.000Z', cost_if_wrong: 'a merge', diff_excerpt: '', url: 'https://gitlab.example/g/app/-/merge_requests/3' },
    { id: 'c2', question: 'Push the fix?', options: ['yes', 'no'], default: 'no', expires_at: '2030-01-01T00:00:00.000Z', cost_if_wrong: 'a push', diff_excerpt: '', url: 'https://gitlab.example/g/app/-/merge_requests/2', lease: 'l1' }],
  units: [{ id: 'u1', title: 'x', state: 'MERGED', mark: null, stuck_since: '2026-12-01T00:00:00.000Z', paused: false, urls: ['https://gitlab.example/g/app/-/merge_requests/1'] }],
  runs: [{ lease: 'l1', unit: 'u2', kinds: ['fix-ci'], url: 'https://gitlab.example/g/app/-/merge_requests/2', handle: 'worker:ctx_1', status: 'needs_input', started_at: '2026-12-01T00:00:00.000Z', reason: '' },
    { lease: 'l2', unit: 'u3', kinds: ['merge'], url: 'https://gitlab.example/g/app/-/merge_requests/4', handle: '', status: 'working', started_at: '2026-12-01T00:00:00.000Z', reason: '' },
    { lease: 'l3', unit: 'u4', kinds: ['fix-ci'], url: 'https://gitlab.example/g/app/-/merge_requests/5', handle: 'worker:ctx_3', status: 'failed', started_at: '2026-12-01T00:00:00.000Z', reason: '' }],
  health: { runtime_broken: null }
}

test('shows_three_lists', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => status } }) })
  assert.ok(view.find({ text: 'Decisions (2)' }))
  assert.ok(view.find({ text: 'Stuck units (1)' }))
  assert.ok(view.find({ text: 'Running agents (3)' }))
  assert.deepEqual(view.errors, [])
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

test('pressing a running agent opens its Orca session', async () => {
  const focused: unknown[] = []
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.focus': (input) => (focused.push(input), { ok: true }) } })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', label: 'app!2' })
  assert.deepEqual(focused, [{ handle: 'worker:ctx_1' }])
  assert.deepEqual(host.callsOf('shell.openExternal'), [])
  await view.unmount()
})

test('pressing a running agent with no session opens its merge request', async () => {
  const host = mockHost({ requests: { 'inbox.status': () => status } })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', label: 'app!4' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example/g/app/-/merge_requests/4' }])
  await view.unmount()
})

test('a run whose terminal Orca cannot show opens its merge request', async () => {
  const focused: unknown[] = []
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.focus': (input) => (focused.push(input), { ok: false, error: 'terminal_exited' }) } })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', label: 'app!5' })
  assert.deepEqual(focused, [{ handle: 'worker:ctx_3' }])
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example/g/app/-/merge_requests/5' }])
  assert.equal(view.find({ text: /terminal_exited/ }), null)
  await view.unmount()
})

test('a decision that a running session asks opens that session', async () => {
  const focused: unknown[] = []
  const host = mockHost({ requests: { 'inbox.status': () => status, 'inbox.focus': (input) => (focused.push(input), { ok: true }) } })
  const view = await mount(panel, { host })
  assert.equal(view.findAll({ text: 'Open session' }).length, 1)
  await view.press({ text: 'Open session' })
  assert.deepEqual(focused, [{ handle: 'worker:ctx_1' }])
  assert.ok(view.find({ text: 'Open app!2' }))
  await view.unmount()
})

test('a decision whose session closed shows no session link', async () => {
  const closed = { ...status, runs: status.runs.map((r) => (r.lease === 'l1' ? { ...r, session_open: false } : r)) }
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => closed } }) })
  assert.equal(view.find({ text: 'Open session' }), null)
  assert.ok(view.find({ text: 'Open app!2' }))
  await view.unmount()
})

test('a session that Orca cannot show, with no merge request, gives an error', async () => {
  const noMr = { ...status, runs: [{ ...status.runs[0], url: null, unit: 'u9' }] }
  const host = mockHost({ requests: { 'inbox.status': () => noMr, 'inbox.focus': () => ({ ok: false, error: 'no Orca terminal for the session worker:ctx_1' }) } })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', label: 'u9' })
  assert.ok(view.find({ text: /no Orca terminal for the session worker:ctx_1/ }))
  assert.deepEqual(host.callsOf('shell.openExternal'), [])
  await view.unmount()
})
