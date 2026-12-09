// Runs the panel in Node with canned engine answers.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const status = {
  ok: true,
  decisions: [{ id: 'c1', question: 'Run merge on app!1?', options: ['run', 'skip'], default: 'skip', expires_at: '2030-01-01T00:00:00.000Z', cost_if_wrong: 'a merge', diff_excerpt: '', url: 'https://gitlab.example/g/app/-/merge_requests/3' }],
  units: [{ id: 'u1', title: 'x', state: 'MERGED', mark: null, stuck_since: '2026-12-01T00:00:00.000Z', paused: false, urls: ['https://gitlab.example/g/app/-/merge_requests/1'] }],
  runs: [{ lease: 'l1', unit: 'u2', kinds: ['fix-ci'], url: 'https://gitlab.example/g/app/-/merge_requests/2', status: 'needs_input', started_at: '2026-12-01T00:00:00.000Z', reason: '' }],
  health: { runtime_broken: null }
}

test('shows_three_lists', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'inbox.status': () => status } }) })
  assert.ok(view.find({ text: 'Decisions (1)' }))
  assert.ok(view.find({ text: 'Stuck units (1)' }))
  assert.ok(view.find({ text: 'Running agents (1)' }))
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
  assert.ok(view.find({ text: 'Decisions (1)' }))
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

test('pressing a running agent opens its merge request', async () => {
  const host = mockHost({ requests: { 'inbox.status': () => status } })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', label: 'app!2' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example/g/app/-/merge_requests/2' }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
