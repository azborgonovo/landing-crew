import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AdapterError, checkPoll, type Signal } from '../src/core/index.ts'
import { callAdapter } from '../src/ports/index.ts'
import { tempDir } from './helpers.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url))
const adapter = (name: string) => fileURLToPath(new URL(`../adapters/${name}/main.ts`, import.meta.url))

interface Route { match: string; code?: number; stdout?: unknown; stderr?: string }

async function call(name: string, bin: string, routes: Route[], request: unknown) {
  const dir = tempDir()
  writeFileSync(join(dir, 'routes.json'), JSON.stringify(routes))
  const env = {
    [`LANDING_CREW_BIN_${bin.toUpperCase()}`]: FAKE, FAKE_ROUTES: join(dir, 'routes.json'), FAKE_CALLS: join(dir, 'calls.txt'),
    LANDING_CREW_ADAPTER_STATE: join(dir, 'adapters')
  }
  const calls = () => readFileSync(join(dir, 'calls.txt'), 'utf8').trim().split('\n')
  try {
    return { answer: await callAdapter(adapter(name), request, { timeoutMs: 20_000, env }) as Record<string, unknown>, calls, error: null }
  } catch (err) {
    return { answer: null, calls, error: err as AdapterError }
  }
}

const mr = {
  project_id: 7, iid: 12, web_url: 'https://code.example/my-group/app/-/merge_requests/12', source_branch: 'feature', title: 'PROJ-1 Add a thing',
  draft: false, sha: 'abc1234', detailed_merge_status: 'need_rebase', author: { username: 'me' }, created_at: '2026-12-01T09:00:00Z'
}
const gitlabRoutes: Route[] = [
  { match: '^api user$', stdout: { username: 'me', email: 'me@example.com', name: 'Me' } },
  { match: 'merge_requests\\?scope=assigned_to_me&state=opened', stdout: [mr] },
  { match: '/commits', stdout: [{ author_email: 'me@example.com', author_name: 'Me' }] }
]
const gitlabPoll = (since: unknown = null) => ({
  op: 'poll', since_cursor: since, options: {
    wants: { review: false, rebase: true, fix_ci: false, comments: false, delivery: false },
    bot_username: '', bot_summary_marker: '', settle_min: 5, review_min_threads: 1, rebase_behind_min: 2, prod_environment: 'production'
  }
})

const PRODUCT_WORDS = /merge_request|iid|project_id|pipeline_id|dispatch|terminal|jql|issue/i

describe('Adapter contract tests', () => {
  test('gitlab: an assigned MR that needs a rebase becomes signals', async () => {
    const { answer, error } = await call('gitlab', 'glab', gitlabRoutes, gitlabPoll())
    assert.equal(error, null)
    assert.deepEqual(checkPoll(answer), [])
    const signals = answer!.signals as Signal[]
    assert.deepEqual(signals.map((s) => s.kind), ['change.opened', 'change.needs_rebase'])
    assert.deepEqual(signals[1]!.refs, ['change:code.example/my-group/app#12', 'commit:abc1234'])
    assert.equal(signals[0]!.actor, 'self')
    assert.deepEqual((signals[1]!.data as { shared: boolean }).shared, false)
  })

  test('refs_are_neutral and no_product_words_out', async () => {
    const { answer } = await call('gitlab', 'glab', gitlabRoutes, gitlabPoll())
    for (const s of answer!.signals as Signal[]) {
      for (const r of s.refs) assert.match(r, /^(change|commit|item|deploy|branch|pipeline):/)
      assert.doesNotMatch(s.kind, PRODUCT_WORDS)
      assert.doesNotMatch(JSON.stringify(Object.keys(s.data ?? {})), PRODUCT_WORDS)
    }
  })

  test('gitlab: the same rebase is not checked twice', async () => {
    const first = await call('gitlab', 'glab', gitlabRoutes, gitlabPoll())
    const second = await call('gitlab', 'glab', gitlabRoutes, gitlabPoll(first.answer!.cursor))
    assert.ok(!second.calls().some((c) => c.includes('/commits')))
  })

  test('auth_error_shape', async () => {
    const { error } = await call('gitlab', 'glab', [{ match: '.', code: 1, stderr: '401 Unauthorized' }], gitlabPoll())
    assert.ok(error instanceof AdapterError)
    assert.equal(error.kind, 'auth')
  })

  test('product_down', async () => {
    const { error } = await call('gitlab', 'glab', [{ match: '.', code: 1, stderr: 'connection refused' }], gitlabPoll())
    assert.equal(error!.kind, 'unavailable')
  })

  test('an unknown op is invalid', async () => {
    const { error } = await call('gitlab', 'glab', [], { op: 'dance' })
    assert.equal(error!.kind, 'invalid')
  })

  test('jira: work items become item signals with the triage mark', async () => {
    const issues = (keys: string[]) => ({ data: { issues: keys.map((key) => ({ key, url: `https://tracker.example/browse/${key}`, summary: `About ${key}` })) } })
    const routes: Route[] = [{ match: 'comment ~', stdout: issues(['PROJ-1']) }, { match: '--jql', stdout: issues(['PROJ-1', 'PROJ-2']) }]
    const { answer, error } = await call('jira', 'twg', routes, { op: 'poll', since_cursor: null, options: { name: 'jira', triage_query: 'project = PROJ', triage_done_marker: 'Triaged with' } })
    assert.equal(error, null)
    assert.deepEqual(checkPoll(answer), [])
    const signals = answer!.signals as Signal[]
    assert.deepEqual(signals.map((s) => [s.refs[0], (s.data as { triaged: boolean }).triaged]), [['item:jira/PROJ-1', true], ['item:jira/PROJ-2', false]])
  })

  test('jira: a login failure is an auth error', async () => {
    const { error } = await call('jira', 'twg', [{ match: '.', code: 1, stderr: 'please login first' }],
      { op: 'poll', since_cursor: null, options: { name: 'jira', triage_query: 'project = PROJ', triage_done_marker: 'Triaged with' } })
    assert.equal(error!.kind, 'auth')
  })
})

describe('AgentRuntime adapter contract tests', () => {
  const ready: Route = { match: '^status', stdout: { ok: true, result: { runtime: { reachable: true } } } }
  const poll = (handle: string) => ({ op: 'poll', handle, options: {} })

  test('a settled worker is done, with the report as evidence', async () => {
    const routes: Route[] = [ready,
      { match: 'worker-show', stdout: { ok: true, result: { state: 'succeeded', liveness: 'live', activity: 'idle' } } }]
    const { answer, error } = await call('orca', 'orca', routes, poll('worker:d1'))
    assert.equal(error, null)
    assert.equal(answer!.state, 'done')
    assert.equal(answer!.outcome, 'succeeded')
  })

  test('a released worker is stopped', async () => {
    const routes: Route[] = [ready, { match: 'worker-show', stdout: { ok: true, result: { state: 'ready', terminalState: 'released' } } }]
    assert.equal((await call('orca', 'orca', routes, poll('worker:d1'))).answer!.state, 'stopped')
  })

  test('a busy worker is working', async () => {
    const routes: Route[] = [ready, { match: 'worker-show', stdout: { ok: true, result: { state: 'ready', liveness: 'live', activity: 'working' } } }]
    assert.equal((await call('orca', 'orca', routes, poll('worker:d1'))).answer!.state, 'working')
  })

  test('a tool approval wait needs input with no question message', async () => {
    const routes: Route[] = [ready, { match: 'worker-show', stdout: { ok: true, result: { state: 'ready', observation: { agentWait: { tool: 'Bash' } } } } }]
    const { answer } = await call('orca', 'orca', routes, poll('worker:d1'))
    assert.equal(answer!.state, 'needs_input')
    assert.equal((answer!.question as { message: unknown }).message, null)
  })

  test('an unknown handle is invalid', async () => {
    assert.equal((await call('orca', 'orca', [ready], poll('tab:1'))).error!.kind, 'invalid')
  })

  test('no_runtime_waits_ready: an unreachable runtime refuses the start', async () => {
    const routes: Route[] = [{ match: '^status', stdout: { ok: true, result: { runtime: { reachable: false } } } }]
    const { error } = await call('orca', 'orca', routes, { op: 'start', spec: 'x', workdir: tempDir(), mode: 'worker', title: 't', keep_open: true, options: {} })
    assert.equal(error!.kind, 'unavailable')
  })

  test('the transcript joins the text of each message', async () => {
    const routes: Route[] = [{ match: 'worker-read', stdout: { ok: true, result: { transcript: { messages: [
      { role: 'user', blocks: [{ type: 'text', text: 'fix it' }] }, { role: 'assistant', blocks: [{ type: 'text', text: 'done' }, { type: 'tool_use' }] }
    ] } } } }]
    const { answer } = await call('orca', 'orca', routes, { op: 'transcript', handle: 'worker:d1', options: {} })
    assert.equal(answer!.text, '## user\nfix it\n\n## assistant\ndone\n[tool_use]')
  })
})
