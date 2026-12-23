import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AdapterError, checkPoll, type Signal } from '../src/core/index.ts'
import { callAdapter } from '../src/ports/index.ts'
import { tempDir } from './helpers.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url))
const adapter = (name: string) => fileURLToPath(new URL(`../adapters/${name}/main.ts`, import.meta.url))

interface Route { match: string; code?: number; stdout?: unknown; stderr?: string; after?: number; input?: string }

async function call(name: string, bin: string, routes: Route[], request: unknown, dir = tempDir()) {
  writeFileSync(join(dir, 'routes.json'), JSON.stringify(routes))
  const env = {
    ...Object.fromEntries(bin.split(',').map((b) => [`LANDING_CREW_BIN_${b.toUpperCase()}`, FAKE])), FAKE_ROUTES: join(dir, 'routes.json'), FAKE_CALLS: join(dir, 'calls.txt'),
    LANDING_CREW_ADAPTER_STATE: join(dir, 'adapters'), CLAUDE_CONFIG_DIR: join(dir, 'claude')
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
const userRoute: Route = { match: '^api user$', stdout: { username: 'me', email: 'me@example.com', name: 'Me' } }
const gitlabRoutes: Route[] = [
  userRoute,
  { match: 'merge_requests\\?scope=assigned_to_me&state=opened', stdout: [mr] },
  { match: '/commits', stdout: [{ author_email: 'me@example.com', author_name: 'Me' }] }
]
const gitlabPoll = (since: unknown = null, kinds: string[] = ['change.needs_rebase'], options: Record<string, unknown> = {}) => ({
  op: 'poll', since_cursor: since, kinds, options: {
    bot_username: '', bot_summary_marker: '', settle_min: 5, review_min_threads: 1, rebase_behind_min: 2, prod_environments: ['production', 'prod'],
    include_drafts: false, ...options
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

  const failedJob = (id: number, name: string, fields: object = {}) => ({ id, name, allow_failure: false, failure_reason: 'script_failure', ...fields })
  const trace = (id: number, line: string): Route =>
    ({ match: `jobs/${id}/trace`, stdout: `2026-12-01T10:00:00.000000Z 01O $ migrate\n2026-12-01T10:00:01.000000Z 01E \u001b[31;1m${line}\u001b[0;m\n2026-12-01T10:00:02.000000Z 00O ERROR: Job failed\n` })
  const ciRoutes = (jobs: object[], traces: Route[], targetJobs: object[] = []): Route[] => [
    userRoute, ...traces,
    { match: 'merge_requests\\?scope=assigned_to_me&state=opened', stdout: [mr] },
    { match: 'merge_requests/12\\?', stdout: { ...mr, target_branch: 'main', head_pipeline: { id: 90, status: 'failed', sha: 'abc1234', updated_at: '2026-12-01T10:00:00Z' } } },
    { match: 'pipelines/90/jobs', stdout: jobs },
    { match: 'pipelines\\?ref=main', stdout: [{ id: 80 }] },
    { match: 'pipelines/80/jobs', stdout: targetJobs }
  ]
  const failure_patterns = { outage: 'connection refused|timed out', clash: 'version conflict' }
  const always = { from: '00:00', to: '24:00', timezone: 'UTC' }
  const pollCi = async (routes: Route[], options: Record<string, unknown> = { failure_patterns }, since: unknown = null) => {
    const { answer, calls, error } = await call('gitlab', 'glab', routes, gitlabPoll(since, ['ci.failed'], options))
    assert.equal(error, null)
    const failures = (answer!.signals as Signal[]).filter((s) => s.kind === 'ci.failed')
    return { answer: answer!, failures, data: failures[0]?.data as { cause: string; detail?: string } | undefined, calls }
  }

  test('gitlab: a failure whose every failed job matches the pattern of one cause has that cause, and the matched line', async () => {
    const routes = ciRoutes([failedJob(1, 'migrate'), failedJob(2, 'info')], [trace(1, 'db: connection refused'), trace(2, 'db: timed out')], [failedJob(3, 'migrate'), failedJob(4, 'info')])
    const { answer, data } = await pollCi(routes)
    assert.equal(data!.cause, 'outage')
    assert.equal(data!.detail, 'db: connection refused')
    assert.deepEqual(undeclared('gitlab', answer.signals as Signal[]), [])
  })

  test('gitlab: failed jobs that match different causes, no cause, or have no log keep the cause own or shared', async () => {
    const jobs = [failedJob(1, 'migrate'), failedJob(2, 'test')]
    const cause = async (second: Route, target: object[] = []) => (await pollCi(ciRoutes(jobs, [trace(1, 'timed out'), second], target))).data
    assert.equal((await cause(trace(2, 'version conflict')))!.cause, 'own')
    assert.equal((await cause(trace(2, 'expected 1, got 2')))!.cause, 'own')
    assert.equal((await cause({ match: 'jobs/2/trace', code: 1, stderr: 'glab: 404 Not Found (HTTP 404)' }))!.cause, 'own')
    const shared = await cause(trace(2, 'expected 1, got 2'), jobs)
    assert.equal(shared!.cause, 'shared')
    assert.equal(shared!.detail, undefined)
  })

  test('gitlab: a failure whose log cannot be read yet is reported by a later poll', async () => {
    const jobs = [failedJob(1, 'migrate')]
    const down = await pollCi(ciRoutes(jobs, [{ match: 'jobs/1/trace', code: 1, stderr: 'i/o timeout' }]))
    assert.deepEqual(down.failures, [])
    assert.equal((await pollCi(ciRoutes(jobs, [trace(1, 'timed out')]), undefined, down.answer.cursor)).data!.cause, 'outage')
  })

  test('gitlab: a pipeline with a named cause that fails again after a retry is reported again', async () => {
    const first = await pollCi(ciRoutes([failedJob(1, 'migrate')], [trace(1, 'timed out')]))
    assert.deepEqual((await pollCi(ciRoutes([failedJob(1, 'migrate')], [trace(1, 'timed out')]), undefined, first.answer.cursor)).failures, [])
    const retried = ciRoutes([failedJob(5, 'migrate')], [trace(5, 'syntax error')])
      .map((r) => (r.match.startsWith('merge_requests/12') ? { ...r, stdout: JSON.parse(JSON.stringify(r.stdout).replace('10:00:00Z', '11:00:00Z')) } : r))
    const second = await pollCi(retried, undefined, first.answer.cursor)
    assert.equal(second.data!.cause, 'own')
    assert.notEqual(second.failures[0]!.id, first.failures[0]!.id)
    assert.deepEqual((await pollCi(retried, undefined, second.answer.cursor)).failures, [])
  })

  test('gitlab: a held failure is reported when the windows no longer name its cause', async () => {
    const routes = ciRoutes([failedJob(1, 'migrate')], [trace(1, 'timed out')])
    const during = (causes: string[]) => ({ failure_patterns, quiet_hours: [{ ...always, causes }] })
    const held = await pollCi(routes, during(['outage']))
    assert.equal((await pollCi(routes, during(['clash']), held.answer.cursor)).failures.length, 1)
  })

  test('gitlab: without failure patterns, the adapter reads no log', async () => {
    const { data, calls } = await pollCi(ciRoutes([failedJob(1, 'migrate')], [trace(1, 'timed out')]), {})
    assert.deepEqual([data!.cause, data!.detail], ['own', undefined])
    assert.ok(!calls().some((c) => c.includes('/trace')))
  })

  test('gitlab: quiet hours hold a failure with a listed cause until the window ends, and read its log once', async () => {
    const routes = ciRoutes([failedJob(1, 'migrate')], [trace(1, 'timed out')])
    const quiet = { failure_patterns, quiet_hours: [{ ...always, causes: ['outage'] }] }
    const first = await pollCi(routes, quiet)
    assert.deepEqual(first.failures, [])
    const second = await pollCi(routes, quiet, first.answer.cursor)
    assert.deepEqual(second.failures, [])
    assert.ok(!second.calls().some((c) => c.includes('/trace')))
    assert.equal((await pollCi(routes, { failure_patterns }, second.answer.cursor)).data!.cause, 'outage')
  })

  test('gitlab: quiet hours do not hold a failure with another cause, or one in another repository', async () => {
    const routes = ciRoutes([failedJob(1, 'migrate')], [trace(1, 'timed out')])
    const reported = async (window: object) => (await pollCi(routes, { failure_patterns, quiet_hours: [{ ...always, ...window }] })).failures.length
    assert.equal(await reported({ causes: ['clash'] }), 1)
    assert.equal(await reported({ causes: ['outage'], repos: ['code.example/my-group/other'] }), 1)
    assert.equal(await reported({ causes: ['outage'], repos: ['code.example/my-group/app'] }), 0)
  })

  const merged = { ...mr, iid: 13, web_url: 'https://code.example/my-group/app/-/merge_requests/13', state: 'merged',
    merged_at: '2026-12-07T18:00:00Z', merge_commit_sha: 'm13' }
  const deliveryRoutes: Route[] = [
    { match: '^api user$', stdout: { username: 'me' } },
    { match: 'merge_requests\\?scope=assigned_to_me&state=merged', stdout: [merged] },
    { match: 'environments\\?states=available', stdout: [{ name: 'prod' }, { name: 'dr-prod' }] },
    { match: 'deployments\\?environment=production&', stdout: [{ sha: 'old', environment: { name: 'production' }, updated_at: '2024-08-15T12:00:00Z' }] },
    { match: 'deployments\\?environment=prod&', stdout: [{ sha: 'new', environment: { name: 'prod' }, updated_at: '2026-12-08T10:16:00Z' }] },
    { match: 'merge_base', stdout: { id: 'm13' } }
  ]
  const deliveryPoll = (since: unknown = null) => gitlabPoll(since, ['change.merged', 'deploy.succeeded', 'deploy.unavailable'])

  test('gitlab: a deploy to an available prod environment counts, and a stopped production environment does not', async () => {
    const { answer, calls, error } = await call('gitlab', 'glab', deliveryRoutes, deliveryPoll())
    assert.equal(error, null)
    const deploy = (answer!.signals as Signal[]).find((s) => s.kind === 'deploy.succeeded')!
    assert.deepEqual(deploy.refs, ['change:code.example/my-group/app#13', 'deploy:prod@new'])
    assert.ok(!calls().some((c) => c.includes('environment=production&') || c.includes('environment=dr-prod')))
  })

  test('gitlab: a cursor of version 1 checks its unavailable MRs again', async () => {
    const old = { v: 1, open: [], ci_seen: [], threads_seen: [], deployed: [], unavailable: ['change:code.example/my-group/app#13'] }
    const { answer } = await call('gitlab', 'glab', deliveryRoutes, deliveryPoll(old))
    assert.ok((answer!.signals as Signal[]).some((s) => s.kind === 'deploy.succeeded'))
    assert.equal((answer!.cursor as { v: number }).v, 2)
  })

  test('gitlab: the reviews and review requests on a draft MR count only with include_drafts', async () => {
    const draft = { ...mr, draft: true }
    const thread = { notes: [{ id: 501, system: false, resolvable: true, resolved: false, author: { username: 'reviewer' },
      created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z', body: 'Rename this.' }] }
    const todo = { id: 9, project: { id: 7 }, author: { username: 'colleague' }, created_at: '2026-12-01T10:00:00Z',
      target_url: draft.web_url, target: { ...draft, state: 'opened' } }
    const routes: Route[] = [
      userRoute,
      { match: 'merge_requests\\?scope=assigned_to_me&state=opened', stdout: [draft] },
      { match: 'merge_requests/12/discussions', stdout: [thread] },
      { match: 'action=review_requested', stdout: [todo] }
    ]
    const reviews = async (includeDrafts: boolean) =>
      ((await call('gitlab', 'glab', routes, gitlabPoll(null, ['review.submitted', 'review.requested'], { include_drafts: includeDrafts })))
        .answer!.signals as Signal[]).filter((s) => s.kind.startsWith('review.'))
    assert.deepEqual(await reviews(false), [])
    const found = await reviews(true)
    assert.deepEqual(found.map((s) => s.kind).sort(), ['review.requested', 'review.submitted'])
    assert.equal((found.find((s) => s.kind === 'review.submitted')!.data as { threads: number }).threads, 1)
  })

  test('gitlab: a merged or closed MR that you review reports its end as not yours', async () => {
    const reviewedMerged = { ...merged, iid: 21, web_url: 'https://code.example/my-group/app/-/merge_requests/21' }
    const reviewedClosed = { ...mr, iid: 22, web_url: 'https://code.example/my-group/app/-/merge_requests/22', state: 'closed',
      closed_at: '2026-12-07T19:00:00Z' }
    const routes: Route[] = [
      userRoute,
      { match: 'action=review_requested', stdout: [] },
      { match: 'reviewer_username=me.*state=merged', stdout: [reviewedMerged] },
      { match: 'reviewer_username=me.*state=closed', stdout: [reviewedClosed] }
    ]
    const { answer, error } = await call('gitlab', 'glab', routes, gitlabPoll(null, ['review.requested']))
    assert.equal(error, null)
    const ends = (answer!.signals as Signal[]).map((s) => {
      const c = (s.data as { change: { ref: string; mine: boolean } }).change
      return [s.kind, c.ref, c.mine]
    })
    assert.deepEqual(ends, [
      ['change.merged', 'change:code.example/my-group/app#21', false],
      ['change.closed', 'change:code.example/my-group/app#22', false]
    ])
  })

  test('gitlab: an MR that left your review requests reports its merge, even when you are no longer its reviewer', async () => {
    const todo = { id: 31, project: { id: 7 }, author: { username: 'colleague' }, created_at: '2026-12-01T10:00:00Z',
      target_url: 'https://code.example/my-group/app/-/merge_requests/30', target: { ...mr, iid: 30, state: 'opened' } }
    const later = { ...merged, iid: 30, web_url: 'https://code.example/my-group/app/-/merge_requests/30' }
    const routes = (todos: unknown[]): Route[] => [
      userRoute,
      { match: 'action=review_requested', stdout: todos },
      { match: 'reviewer_username=me', stdout: [] },
      { match: 'projects/7/merge_requests/30$', stdout: later }
    ]
    const first = await call('gitlab', 'glab', routes([todo]), gitlabPoll(null, ['review.requested']))
    const second = await call('gitlab', 'glab', routes([]), gitlabPoll(first.answer!.cursor, ['review.requested']))
    assert.equal(second.error, null)
    const ends = (second.answer!.signals as Signal[]).map((s) => [s.kind, (s.data as { change: { ref: string; mine: boolean } }).change])
    assert.deepEqual(ends.map(([kind, c]) => [kind, (c as { ref: string }).ref, (c as { mine: boolean }).mine]),
      [['change.merged', 'change:code.example/my-group/app#30', false]])
  })

  test('gitlab: the kinds of the request decide what it looks for', async () => {
    const none = await call('gitlab', 'glab', gitlabRoutes, gitlabPoll(null, ['alert.fired']))
    assert.deepEqual(none.answer!.signals, [])
    assert.deepEqual(none.calls(), ['api user'])
  })

  test('gitlab: a poll request with no kinds is invalid, and an old wants option does not replace them', async () => {
    const { kinds, ...request } = gitlabPoll()
    const wants = { review: false, rebase: true, fix_ci: false, comments: false, delivery: false }
    const { error } = await call('gitlab', 'glab', gitlabRoutes, { ...request, options: { ...request.options, wants } })
    assert.equal(error!.kind, 'invalid')
  })

  const manifest = (name: string) =>
    JSON.parse(readFileSync(fileURLToPath(new URL(`../adapters/${name}/source.json`, import.meta.url)), 'utf8')) as
      { signals: Record<string, { data?: Record<string, { title: string; type: string }> }> }

  /** The kinds and data fields of the signals that the manifest does not declare. */
  const undeclared = (name: string, signals: Signal[]) => {
    const declared = manifest(name).signals
    return signals.flatMap((s) => {
      const fields = declared[s.kind]?.data
      if (!declared[s.kind]) return [s.kind]
      return Object.keys(s.data ?? {}).filter((f) => !fields?.[f]?.title || !fields[f]!.type).map((f) => `${s.kind}.${f}`)
    })
  }

  test('gitlab: each signal and data field is in the manifest, with a title and a type', async () => {
    const rebase = await call('gitlab', 'glab', gitlabRoutes, gitlabPoll())
    const delivery = await call('gitlab', 'glab', deliveryRoutes, deliveryPoll())
    assert.deepEqual(undeclared('gitlab', [...rebase.answer!.signals as Signal[], ...delivery.answer!.signals as Signal[]]), [])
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

  test('jira: each signal and data field is in the manifest, with a title and a type', async () => {
    const issues = { data: { issues: [{ key: 'PROJ-1', url: 'https://tracker.example/browse/PROJ-1', summary: 'About PROJ-1' }] } }
    const { answer } = await call('jira', 'twg', [{ match: '.', stdout: issues }],
      { op: 'poll', since_cursor: null, options: { name: 'jira', triage_query: 'project = PROJ', triage_done_marker: 'Triaged with' } })
    assert.deepEqual(undeclared('jira', answer!.signals as Signal[]), [])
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

  test('a tool approval wait needs input', async () => {
    const routes: Route[] = [ready, { match: 'worker-show', stdout: { ok: true, result: { state: 'ready', observation: { agentWait: { tool: 'Bash' } } } } }]
    const { answer } = await call('orca', 'orca', routes, poll('worker:d1'))
    assert.equal(answer!.state, 'needs_input')
    assert.equal((answer!.question as { text: string }).text, 'a tool waits for you')
  })

  test('a worker that asks a question needs input, with no coordinator mail to read', async () => {
    const routes: Route[] = [ready, { match: 'worker-show', stdout: { ok: true, result: { state: 'ready', attention: ['input'] } } }]
    const { answer } = await call('orca', 'orca', routes, poll('worker:d1'))
    assert.equal(answer!.state, 'needs_input')
  })

  test('a start launches one plain Claude terminal with the spec as its prompt, and no coordinator', async () => {
    const routes: Route[] = [ready, { match: '^agent launch', stdout: { ok: true, result: { outcome: { handle: 'term_9' } } } }]
    const { answer, calls, error } = await call('orca', 'orca', routes, { op: 'start', spec: '/fix-failing-pipeline https://x', workdir: tempDir(), title: 't', options: {} })
    assert.equal(error, null)
    assert.equal(answer!.handle, 'terminal:term_9')
    const launch = calls().find((c) => c.startsWith('agent launch'))!
    assert.match(launch, /--agent claude --surface terminal .*--prompt \/fix-failing-pipeline https:\/\/x/)
    assert.ok(!calls().some((c) => /terminal create|orchestration/.test(c)), calls().join('\n'))
  })

  test('an unknown handle is invalid', async () => {
    assert.equal((await call('orca', 'orca', [ready], poll('tab:1'))).error!.kind, 'invalid')
  })

  test('no_runtime_waits_ready: an unreachable runtime refuses the start', async () => {
    const routes: Route[] = [{ match: '^status', stdout: { ok: true, result: { runtime: { reachable: false } } } }]
    const { error } = await call('orca', 'orca', routes, { op: 'start', spec: 'x', workdir: tempDir(), title: 't', options: {} })
    assert.equal(error!.kind, 'unavailable')
  })

  const terminal = (fields: Record<string, unknown>): Route =>
    ({ match: '^terminal show', stdout: { ok: true, result: { terminal: { connected: true, exitCause: null, agentWait: null, ...fields } } } })
  const closed: Route = { match: '^terminal show', stdout: { ok: false, error: { code: 'terminal_handle_stale' } } }
  const idle: Route = { match: '^terminal wait', stdout: { ok: true } }
  const busy: Route = { match: '^terminal wait', stdout: { ok: false, error: { code: 'timeout' } } }

  const screen = (lines: string[]): Route => ({ match: '^terminal read', stdout: { ok: true, result: { terminal: { tail: lines } } } })
  const footer = ['─'.repeat(40), '❯', '─'.repeat(40), '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent']
  const ask = (answer: string): Route => ({ match: '^-p', stdout: answer })
  const pollBare = { op: 'poll', handle: 'terminal:t1', options: { outcome_pattern: '', outcome_model: 'haiku', outcome_prompt_file: fileURLToPath(new URL('../outcome-prompt.txt', import.meta.url)) } }

  test('a waiting session asks with the recap of Claude, and not with its footer', async () => {
    const lines = ['⏺ I need these from you:', '  1. Check the flag.', '⏺ Agent "Collect evidence" finished · 1m 4s',
      '※ recap: We check the change in production. Next, please', '  check the flag, and send me the result. (turn off recaps in /config)', ...footer]
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(lines), ask('INPUT')], pollBare)
    assert.equal(answer!.state, 'needs_input')
    assert.equal((answer!.question as { text: string }).text, 'We check the change in production. Next, please check the flag, and send me the result.')
  })

  test('with no recap, a waiting session asks with its last message', async () => {
    const lines = ['⏺ Pushed the fix.', '⏺ Should I also rebase the branch?', '  It is 3 commits behind.', '  ⎿  Stop says: ok', ...footer]
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(lines), ask('INPUT')], pollBare)
    assert.equal((answer!.question as { text: string }).text, 'Should I also rebase the branch? It is 3 commits behind.')
  })

  test('a change in the footer alone keeps the same question', async () => {
    const lines = ['⏺ Should I rebase?']
    const first = await call('orca', 'orca,claude', [terminal({}), idle, screen([...lines, ...footer]), ask('INPUT')], pollBare)
    const second = await call('orca', 'orca,claude', [terminal({}), idle, screen([...lines, '─'.repeat(40), '❯', '  ⏵⏵ auto mode on']), ask('INPUT')], pollBare)
    assert.equal((first.answer!.question as { id: string }).id, (second.answer!.question as { id: string }).id)
  })

  test('a recap that shows later keeps the same question', async () => {
    const lines = ['⏺ Should I rebase?', '  It is 3 commits behind.']
    const first = await call('orca', 'orca,claude', [terminal({}), idle, screen([...lines, ...footer]), ask('INPUT')], pollBare)
    const recap = ['※ recap: You were asked about a rebase.', '  Answer it to go on. (turn off recaps in /config)']
    const second = await call('orca', 'orca,claude', [terminal({}), idle, screen([...lines, ...recap, ...footer]), ask('INPUT')], pollBare)
    assert.equal((first.answer!.question as { id: string }).id, (second.answer!.question as { id: string }).id)
  })

  test('with no recap, a waiting session asks with its last saved message', async () => {
    const dir = tempDir()
    rememberRun(dir, 'terminal:t1', '/verify-prod-change https://x')
    const file = savedSession(dir, 'own', '/verify-prod-change https://x')
    const said = (text: string, sidechain = false) =>
      JSON.stringify({ type: 'assistant', isSidechain: sidechain, message: { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }] } })
    const tool = JSON.stringify({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'tool_use', name: 'Bash' }] } })
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n${said('Old answer.')}\n${said('I need these from you:\n\n1. Check the flag.')}\n${tool}\n${said('A subagent speaks.', true)}\n`)
    const lines = ['⏺ I need these from you:', '  │ 1 │ Check the │', ...footer]
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(lines), ask('INPUT')], { ...pollBare, handle: 'terminal:t1' }, dir)
    assert.equal((answer!.question as { text: string }).text, 'I need these from you: 1. Check the flag.')
  })

  test('the outcome model reads the last saved message, and not the tool output on the screen', async () => {
    const dir = tempDir()
    rememberRun(dir, 'terminal:t1', '/address-pr-comments https://x')
    const file = savedSession(dir, 'own', '/address-pr-comments https://x')
    const report = 'I fixed the one open thread and pushed 1 commit.\n\nNext steps: comment again to ask the bot for a review.'
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n${JSON.stringify({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'text', text: report }] } })}\n`)
    const lines = ['⏺ Bash(Run the self-check)', '  ⎿  FAIL expected ask, got None', '⏺ I fixed the one open thread and pushed 1 commit.', '  Next steps: comment again to ask the bot for a review.', ...footer]
    const routes = [terminal({}), idle, screen(lines), { match: '^-p', input: '^I fixed the one open thread', stdout: 'DONE' }, ask('INPUT')]
    const { answer } = await call('orca', 'orca,claude', routes, { ...pollBare, handle: 'terminal:t1' }, dir)
    assert.equal(answer!.state, 'done')
  })

  test('a question stays when Orca sees activity in its terminal, and a finished session counts as working', async () => {
    const turn = (...after: object[]) => [{ type: 'system', subtype: 'turn_duration' }, { type: 'system', subtype: 'away_summary' }, ...after]
    const state = async (after: object[], said = 'Should I retry?', verdict = 'INPUT') => {
      const dir = tempDir()
      rememberRun(dir, 'terminal:t1', '/fix-failing-pipeline https://x')
      savedSession(dir, 'own', '/fix-failing-pipeline https://x', { type: 'assistant', message: { content: [{ type: 'text', text: said }] } }, ...after)
      return (await call('orca', 'orca,claude', [terminal({}), busy, screen([`⏺ ${said}`, ...footer]), ask(verdict)], pollBare, dir)).answer!.state
    }
    assert.equal(await state(turn()), 'needs_input')
    assert.equal(await state(turn({ type: 'user', message: { content: 'yes' } })), 'working')
    assert.equal(await state([]), 'working')
    assert.equal(await state(turn(), 'I pushed the fix.', 'DONE'), 'working')
  })

  const outcomeCalls = (calls: () => string[]) => calls().filter((c) => c.includes('Decide whether')).length
  const finished = ['⏺ I rebased the branch and pushed it.', '  Run git pull --rebase in your local clone.', ...footer]

  test('an INPUT that the model gives twice stays for the same message', async () => {
    const dir = tempDir()
    const routes = [terminal({}), idle, screen(finished), ask('INPUT')]
    const first = await call('orca', 'orca,claude', routes, pollBare, dir)
    const second = await call('orca', 'orca,claude', routes, pollBare, dir)
    assert.equal(first.answer!.state, 'needs_input')
    assert.equal(second.answer!.state, 'needs_input')
    assert.equal(outcomeCalls(second.calls), 2)
  })

  test('an INPUT that the model does not give again waits, and the next poll asks again', async () => {
    const dir = tempDir()
    const routes = [terminal({}), idle, screen(finished), { match: '^-p', after: 1, stdout: 'DONE' }, ask('INPUT')]
    const first = await call('orca', 'orca,claude', routes, pollBare, dir)
    assert.equal(first.answer!.state, 'needs_input')
    const second = await call('orca', 'orca,claude', routes, pollBare, dir)
    assert.equal(second.answer!.state, 'done')
    assert.equal(outcomeCalls(second.calls), 3)
  })

  test('a failed outcome call waits, and the next poll asks again', async () => {
    const dir = tempDir()
    const first = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), { match: '^-p', code: 1, stdout: '' }], pollBare, dir)
    assert.equal(first.answer!.state, 'needs_input')
    assert.equal(outcomeCalls(first.calls), 1)
    const second = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('DONE')], pollBare, dir)
    assert.equal(second.answer!.state, 'done')
  })

  test('a changed outcome prompt asks again about a message that has a cached verdict', async () => {
    const dir = tempDir()
    const prompt = join(dir, 'outcome-prompt.txt')
    writeFileSync(prompt, 'Old prompt. Decide whether')
    const poll = { ...pollBare, options: { ...pollBare.options, outcome_prompt_file: prompt } }
    const first = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('INPUT')], poll, dir)
    assert.equal(first.answer!.state, 'needs_input')
    writeFileSync(prompt, 'New prompt. Decide whether')
    const second = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('DONE')], poll, dir)
    assert.equal(second.answer!.state, 'done')
  })

  const says = (text: string, fields: object = {}) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, ...fields })
  const toolResult = (toolUseResult: object) => ({ type: 'user', message: { content: [{ type: 'tool_result' }] }, toolUseResult })
  const shellStarts = toolResult({ backgroundTaskId: 'b1' })
  const agentStarts = toolResult({ isAsync: true, status: 'async_launched', agentId: 'a1' })
  const monitorStarts = toolResult({ taskId: 'm1', timeoutMs: 300_000, persistent: false })
  const agentResumes = toolResult({ success: true, resumedAgentId: 'a1' })
  const ended = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`
  const apiError = (uuid = 'e1') => says('API Error: The connection failed.', { uuid, isApiErrorMessage: true })
  const testsRun = says('The tests run in the background. If they pass, I will push.')

  async function pollSession(records: object[], model: string, dir = tempDir(), report?: unknown, options: object = {}) {
    reportRun(dir, report)
    savedSession(dir, 'own', '/fix-failing-pipeline https://x', ...records)
    return call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask(model)], { ...pollBare, options: { ...pollBare.options, ...options } }, dir)
  }

  for (const [name, records] of [
    ['a background command', [shellStarts, testsRun]],
    ['a subagent', [agentStarts, testsRun]],
    ['a monitor that sent an event', [monitorStarts, { type: 'queue-operation', content: '<task-notification>\n<task-id>m1</task-id>\n<summary>An event</summary>\n</task-notification>' }, testsRun]],
    ['a subagent that it resumed', [agentStarts, { type: 'queue-operation', content: ended('a1') }, agentResumes, testsRun]],
    ['one of two commands', [shellStarts, toolResult({ backgroundTaskId: 'b2' }), { type: 'user', message: { content: ended('b1') } }, testsRun]]
  ] as const) {
    test(`a session that waits for ${name} is working`, async () => {
      assert.equal((await pollSession([...records], 'WAIT')).answer!.state, 'working')
    })
  }

  test('a session is working while its own work runs, even if the model calls its message finished', async () => {
    assert.equal((await pollSession([shellStarts, testsRun], 'DONE')).answer!.state, 'working')
  })

  test('a question needs input while background work runs', async () => {
    const { answer } = await pollSession([shellStarts, says('The tests run. Do you want me to squash the commits?')], 'INPUT')
    assert.equal(answer!.state, 'needs_input')
  })

  test('a message that ends in a question needs input, even if the model calls it finished', async () => {
    const asked = says('I checked the change. The draft comment is above.\n\n**Do you want me to post it?**')
    for (const records of [[asked], [shellStarts, asked]]) {
      assert.equal((await pollSession(records, 'DONE')).answer!.state, 'needs_input')
    }
  })

  test('a report that asks a question needs input while background work runs', async () => {
    const { answer } = await pollSession([shellStarts, testsRun], 'WAIT', tempDir(), { status: 'needs_input', question: 'Should I push?' })
    assert.equal(answer!.state, 'needs_input')
  })

  const later = new Date(Date.now() + 60_000).toISOString()

  test('a reported question is old once the session started other work after it', async () => {
    const asked = { status: 'needs_input', question: 'Should I push?' }
    assert.equal((await pollSession([{ ...shellStarts, timestamp: later }, testsRun], 'WAIT', tempDir(), asked)).answer!.state, 'working')
  })

  test('a run that reports success but ends its last message with a question needs input', async () => {
    const asked = says('Pushed. Do you want me to squash the commits?')
    for (const records of [[asked], [shellStarts, asked]]) {
      assert.equal((await pollSession(records, 'DONE', tempDir(), fixed)).answer!.state, 'needs_input')
    }
  })

  test('a question that you answered does not keep a run that reports success open', async () => {
    const records = [says('Should I push?'), { type: 'user', timestamp: new Date(0).toISOString(), message: { content: 'Yes' } }]
    assert.equal((await pollSession(records, 'INPUT', tempDir(), fixed)).answer!.state, 'done')
  })

  test('work that never ends holds back a finished run for finish_hold_min only', async () => {
    const said = (min: number) => says('I pushed the fix.', { timestamp: new Date(Date.now() - min * 60_000).toISOString() })
    for (const report of [fixed, undefined]) {
      const state = async (min: number) => (await pollSession([shellStarts, said(min)], 'DONE', tempDir(), report, { finish_hold_min: 90 })).answer!.state
      assert.equal(await state(80), 'working')
      assert.equal(await state(100), 'done')
    }
  })

  test('a session that says it waits stays working after finish_hold_min', async () => {
    const old = { ...testsRun, timestamp: new Date(0).toISOString() }
    assert.equal((await pollSession([shellStarts, old], 'WAIT', tempDir(), undefined, { finish_hold_min: 90 })).answer!.state, 'working')
  })

  for (const [name, end] of [
    ['a queued notification', { type: 'queue-operation', operation: 'enqueue', content: ended('b1') }],
    ['a notification in the turn', { type: 'attachment', attachment: { type: 'queued_command', prompt: ended('b1') } }],
    ['a notification that starts a turn', { type: 'user', message: { content: ended('b1') } }],
    ['a stop by the agent', toolResult({ message: 'Successfully stopped task: b1', task_id: 'b1', task_type: 'local_bash' })]
  ] as const) {
    test(`a session that says it waits needs input when its work ended with ${name}`, async () => {
      assert.equal((await pollSession([shellStarts, end, testsRun], 'WAIT')).answer!.state, 'needs_input')
    })
  }

  test('a session that says it waits needs input when its saved session shows no work', async () => {
    assert.equal((await pollSession([testsRun], 'WAIT')).answer!.state, 'needs_input')
  })

  test('a failed outcome call needs input while background work runs', async () => {
    const { answer } = await pollSession([shellStarts, testsRun], 'gibberish')
    assert.equal(answer!.state, 'needs_input')
  })

  test('a finished report is done when no work runs', async () => {
    assert.equal((await pollSession([says('I pushed the fix.')], 'DONE')).answer!.state, 'done')
  })

  test('an API error needs you once, says what to do, and calls no model', async () => {
    const dir = tempDir()
    const first = await pollSession([says('I will push.'), apiError()], 'DONE', dir)
    const again = await pollSession([says('I will push.'), apiError()], 'DONE', dir)
    const question = first.answer!.question as { id: string; text: string }
    assert.equal(first.answer!.state, 'needs_input')
    assert.match(question.text, /^The session stopped on an error.*API Error: The connection failed\./)
    assert.deepEqual(again.answer!.question, question)
    assert.equal(modelCalls(again.calls), 0)
  })

  test('a second API error after you continue the session is a new question', async () => {
    const id = async (records: object[]) => ((await pollSession(records, 'DONE')).answer!.question as { id: string }).id
    const typed = { type: 'user', message: { content: 'Continue' } }
    assert.notEqual(await id([apiError()]), await id([apiError(), typed, apiError('e2')]))
  })

  test('a usage limit is working, because Claude Code continues the session at the reset', async () => {
    const limit = says('You hit your limit.', { uuid: 'e1', error: 'rate_limit', apiError: 'usage_limit_reached', isApiErrorMessage: true })
    assert.equal((await pollSession([limit], 'INPUT')).answer!.state, 'working')
  })

  test('an expired login asks you to log in', async () => {
    const expired = says('Login expired.', { uuid: 'e1', error: 'authentication_failed', isApiErrorMessage: true })
    assert.match(((await pollSession([expired], 'DONE')).answer!.question as { text: string }).text, /Run \/login/)
  })

  test('an API error is working while background work can still wake the session', async () => {
    assert.equal((await pollSession([shellStarts, apiError()], 'INPUT')).answer!.state, 'working')
  })

  test('a run that reports success is working while its own work runs, and needs you after an API error', async () => {
    const reported = async (record: object) => (await pollSession([record, apiError()], 'DONE', tempDir(), fixed)).answer!.state
    assert.equal((await pollSession([shellStarts, testsRun], 'DONE', tempDir(), fixed)).answer!.state, 'working')
    assert.equal(await reported(shellStarts), 'working')
    assert.equal(await reported(testsRun), 'needs_input')
  })

  test('an API error that the session went on from does not count', async () => {
    assert.equal((await pollSession([apiError(), says('I pushed the fix.')], 'DONE')).answer!.state, 'done')
  })

  test('the adapter finds the saved session of a plugin command, which Claude saves with the plugin name', async () => {
    const dir = tempDir()
    rememberRun(dir, 'terminal:t1', '/verify-prod-change https://x')
    savedSession(dir, 'own', '<command-name>/my-plugin:verify-prod-change</command-name>\n<command-args>https://x</command-args>', agentStarts, testsRun)
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('WAIT')], pollBare, dir)
    assert.equal(answer!.state, 'working')
  })

  /** A run whose spec names a report file, with `report` written to it: a string as it is, an object as JSON, or no file. */
  function reportRun(dir: string, report?: unknown): string {
    const path = join(dir, 'report.json')
    if (report !== undefined) writeFileSync(path, typeof report === 'string' ? report : JSON.stringify(report))
    rememberRun(dir, 'terminal:t1', '/fix-failing-pipeline https://x', path)
    return path
  }
  const modelCalls = (calls: () => string[]) => calls().filter((c) => c.startsWith('-p')).length
  const fixed = {
    status: 'succeeded',
    evidence: [{ label: 'Pipeline 9', url: 'https://gitlab.example/my-group/app/-/pipelines/9' }], facts: { traffic: 'none' }
  }

  test('a start remembers the report path of the run', async () => {
    const dir = tempDir()
    const routes: Route[] = [ready, { match: '^agent launch', stdout: { ok: true, result: { outcome: { handle: 'term_9' } } } }]
    const start = { op: 'start', spec: 'x', workdir: tempDir(), title: 't', report_path: join(dir, 'r.json'), options: {} }
    assert.equal((await call('orca', 'orca', routes, start, dir)).error, null)
    const run = JSON.parse(readFileSync(join(dir, 'adapters', 'orca', 'runs.json'), 'utf8'))['terminal:term_9']
    assert.equal(run.report_path, join(dir, 'r.json'))
  })

  const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  /** A git repository with one commit, as a work folder. */
  function repo(): string {
    const dir = tempDir()
    git(dir, 'init', '-q')
    git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'start')
    return dir
  }
  const launch: Route[] = [ready, { match: '^agent launch', stdout: { ok: true, result: { outcome: { handle: 'term_9' } } } }]
  const startIn = (workdir: string, dir: string) =>
    call('orca', 'orca', launch, { op: 'start', spec: 'x', workdir, title: 't', report_path: join(workdir, '.landing-crew', 'reports', 'l1.json'), options: {} }, dir)
  const excludeLines = (workdir: string) => {
    const file = resolve(workdir, git(workdir, 'rev-parse', '--git-path', 'info/exclude').stdout.trim())
    return readFileSync(file, 'utf8').split('\n').filter((l) => l === '.landing-crew/')
  }

  test('a start makes the report folder, and keeps its top folder out of git once', async () => {
    const workdir = repo()
    const dir = tempDir()
    assert.equal((await startIn(workdir, dir)).error, null)
    assert.ok(existsSync(join(workdir, '.landing-crew', 'reports')))
    await startIn(workdir, dir)
    assert.deepEqual(excludeLines(workdir), ['.landing-crew/'])
    writeFileSync(join(workdir, '.landing-crew', 'reports', 'l1.json'), '{}')
    assert.equal(git(workdir, 'status', '--porcelain').stdout, '')
  })

  test('in a work folder that is a git worktree, the report folder stays out of git', async () => {
    const main = repo()
    const workdir = join(tempDir(), 'automations')
    assert.equal(git(main, 'worktree', 'add', '-q', '--detach', workdir).status, 0)
    assert.equal((await startIn(workdir, tempDir())).error, null)
    assert.equal(git(workdir, 'check-ignore', '-q', '.landing-crew/reports/l1.json').status, 0)
  })

  test('a closed run deletes its report file', async () => {
    const dir = tempDir()
    const path = reportRun(dir, fixed)
    const { error } = await call('orca', 'orca', [closed, { match: '^terminal close', stdout: { ok: true } }], { op: 'stop', handle: 'terminal:t1', options: {} }, dir)
    assert.equal(error, null)
    assert.ok(!existsSync(path))
  })

  test('a run whose session closed deletes its report file', async () => {
    const dir = tempDir()
    const path = reportRun(dir, fixed)
    assert.equal((await call('orca', 'orca', [closed], pollBare, dir)).answer!.state, 'stopped')
    assert.ok(!existsSync(path))
  })

  test('a valid report finishes the run, with no outcome model call', async () => {
    const dir = tempDir()
    reportRun(dir, fixed)
    const { answer, calls } = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('INPUT')], pollBare, dir)
    assert.equal(answer!.state, 'done')
    assert.equal(answer!.outcome, 'succeeded')
    assert.deepEqual(answer!.report, fixed)
    assert.equal(modelCalls(calls), 0)
  })

  test('a finished report gives the last saved message as evidence, and a summary from the summary model', async () => {
    const dir = tempDir()
    reportRun(dir, fixed)
    const file = savedSession(dir, 'own', '/fix-failing-pipeline https://x')
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n${JSON.stringify({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'text', text: 'I fixed the lint error.' }] } })}\n`)
    const { answer, calls } = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), summarized('Fixed the lint error.'), ask('INPUT')], summaryPoll, dir)
    assert.equal(answer!.state, 'done')
    assert.equal(answer!.evidence, 'I fixed the lint error.')
    assert.equal(answer!.summary, 'Fixed the lint error.')
    assert.equal(outcomeCalls(calls), 0)
  })

  test('a report with the status failed fails the run', async () => {
    const dir = tempDir()
    reportRun(dir, { status: 'failed', summary: 'The test still fails.' })
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('DONE')], pollBare, dir)
    assert.equal(answer!.state, 'done')
    assert.equal(answer!.outcome, 'failed')
  })

  test('a report that asks a question needs input, with a summary from the summary model and no outcome model call', async () => {
    const dir = tempDir()
    const report = { status: 'needs_input', summary: 'A long summary that the agent wrote.', question: 'Should I push the fix?' }
    reportRun(dir, report)
    const routes = [terminal({}), idle, screen(finished), summarized('The fix is ready. It waits for your approval.'), ask('DONE')]
    const { answer, calls } = await call('orca', 'orca,claude', routes, summaryPoll, dir)
    assert.equal(answer!.state, 'needs_input')
    assert.deepEqual({ ...(answer!.question as object), id: '' }, { id: '', text: report.question, summary: 'The fix is ready. It waits for your approval.' })
    assert.deepEqual(answer!.report, report)
    assert.equal(outcomeCalls(calls), 0)
  })

  test('the same question of a report keeps its id, and a new question gets a new id', async () => {
    const dir = tempDir()
    const path = reportRun(dir, { status: 'needs_input', summary: 'It waits.', question: 'Should I push?' })
    const routes = [terminal({}), idle, screen(finished)]
    const first = await call('orca', 'orca', routes, pollBare, dir)
    const again = await call('orca', 'orca', routes, pollBare, dir)
    writeFileSync(path, JSON.stringify({ status: 'needs_input', summary: 'It waits.', question: 'Should I rebase?' }))
    const other = await call('orca', 'orca', routes, pollBare, dir)
    const id = (r: typeof first) => (r.answer!.question as { id: string }).id
    assert.equal(id(first), id(again))
    assert.notEqual(id(first), id(other))
  })

  for (const [name, report] of [
    ['an unknown status', { status: 'done', summary: 'Done.' }],
    ['no status', { question: 'Should I push?' }],
    ['a question run with no question', { status: 'needs_input', summary: 'It waits.' }],
    ['an evidence link that is not a URL', { status: 'succeeded', summary: 'Done.', evidence: [{ label: 'Log', url: 'see the log' }] }],
    ['a fact that is not a string', { status: 'succeeded', summary: 'Done.', facts: { traffic: 0 } }],
    ['text that is not JSON', 'Done.']
  ] as const) {
    test(`a report with ${name} is not valid, so the outcome model decides`, async () => {
      const dir = tempDir()
      reportRun(dir, report)
      const { answer, calls } = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('DONE')], pollBare, dir)
      assert.equal(answer!.state, 'done')
      assert.equal(answer!.report, undefined)
      assert.equal(modelCalls(calls), 1)
    })
  }

  test('a run with no report file falls back to the outcome model', async () => {
    const dir = tempDir()
    reportRun(dir)
    const { answer, calls } = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('DONE')], pollBare, dir)
    assert.equal(answer!.state, 'done')
    assert.equal(modelCalls(calls), 1)
  })

  test('a session at work is working, whatever its report says', async () => {
    const dir = tempDir()
    reportRun(dir, fixed)
    const { answer } = await call('orca', 'orca', [terminal({}), busy], pollBare, dir)
    assert.equal(answer!.state, 'working')
  })

  test('a report that the agent wrote before its session went idle stays while the session works', async () => {
    const dir = tempDir()
    const path = reportRun(dir, fixed)
    assert.equal((await call('orca', 'orca', [terminal({}), busy], pollBare, dir)).answer!.state, 'working')
    assert.ok(existsSync(path))
    const stopped = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('INPUT')], pollBare, dir)
    assert.deepEqual(stopped.answer!.report, fixed)
    assert.equal(modelCalls(stopped.calls), 0)
  })

  test('a report from before your last message in the session is old, so the outcome model decides', async () => {
    const dir = tempDir()
    reportRun(dir, { status: 'needs_input', summary: 'It waits.', question: 'Should I push?' })
    const file = savedSession(dir, 'own', '/fix-failing-pipeline https://x')
    const answered = { type: 'user', timestamp: new Date(Date.now() + 60_000).toISOString(), message: { content: 'Yes, push it.' } }
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n${JSON.stringify(answered)}\n`)
    const stopped = await call('orca', 'orca,claude', [terminal({}), idle, screen(finished), ask('DONE')], pollBare, dir)
    assert.equal(stopped.answer!.state, 'done')
    assert.equal(stopped.answer!.report, undefined)
    assert.equal(modelCalls(stopped.calls), 1)
  })

  const summaryPoll = { ...pollBare, options: { ...pollBare.options, outcome_summary_prompt_file: fileURLToPath(new URL('../summary-prompt.txt', import.meta.url)) } }
  const summarized = (stdout: string, code = 0): Route => ({ match: 'at most 120 characters', stdout, code })
  const summaryCalls = (calls: () => string[]) => calls().filter((c) => c.includes('at most 120 characters')).length
  const rebase = ['⏺ Should I rebase the branch?', '  It is 3 commits behind.', ...footer]

  test('a waiting session gets a summary of where it stands and what it waits for, next to its question', async () => {
    const said = '"The branch is 3 commits behind.\nThe rebase waits for your approval."\n'
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(rebase), summarized(said), ask('INPUT')], summaryPoll)
    assert.deepEqual(answer!.question, {
      id: (answer!.question as { id: string }).id,
      text: 'Should I rebase the branch? It is 3 commits behind.',
      summary: 'The branch is 3 commits behind. The rebase waits for your approval.'
    })
  })

  test('the summary model reads the task of the run and its last turns, and not only the last message', async () => {
    const dir = tempDir()
    rememberRun(dir, 'terminal:t1', '/verify-prod-change https://x')
    const file = savedSession(dir, 'own', '/verify-prod-change https://x')
    const record = (type: string, content: unknown, extra: object = {}) => JSON.stringify({ type, isSidechain: false, message: { content }, ...extra })
    const text = (t: string) => [{ type: 'text', text: t }]
    writeFileSync(file, [readFileSync(file, 'utf8'),
      record('assistant', text('The check waits for your sign-in.')),
      record('user', 'Why did the collector skip the ticket?'),
      record('user', [{ type: 'tool_result', content: 'tool output' }]),
      record('user', '<system-reminder>noise</system-reminder>'),
      record('user', 'Added by Claude Code.', { isMeta: true }),
      record('assistant', text('I pushed the fix.'))].join('\n') + '\n')
    const context = '^Task of the session: /verify-prod-change https://x\n\nLast messages, oldest first:\n\nUser: /verify-prod-change https://x\n\n' +
      'Claude: The check waits for your sign-in.\n\nUser: Why did the collector skip the ticket\\?\n\nClaude: I pushed the fix.$'
    const routes = [terminal({}), idle, screen(['⏺ I pushed the fix.', ...footer]), { match: 'at most 120 characters', input: context.replace(/[/.]/g, '\\$&'), stdout: 'Fixed. Waits for your sign-in.' }, summarized('wrong context'), ask('INPUT')]
    const { answer } = await call('orca', 'orca,claude', routes, { ...summaryPoll, handle: 'terminal:t1' }, dir)
    assert.equal((answer!.question as { summary: string }).summary, 'Fixed. Waits for your sign-in.')
  })

  test('one question costs one summary call', async () => {
    const dir = tempDir()
    const routes = [terminal({}), idle, screen(rebase), summarized('Approve the rebase'), ask('INPUT')]
    await call('orca', 'orca,claude', routes, summaryPoll, dir)
    const { answer, calls } = await call('orca', 'orca,claude', routes, summaryPoll, dir)
    assert.equal((answer!.question as { summary: string }).summary, 'Approve the rebase')
    assert.equal(summaryCalls(calls), 1)
  })

  test('a summary loses its links and Markdown', async () => {
    const line = 'Review the **fix** in [the MR](https://gitlab.example/g/app/-/merge_requests/129) https://gitlab.example/x'
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(rebase), summarized(line), ask('INPUT')], summaryPoll)
    assert.equal((answer!.question as { summary: string }).summary, 'Review the fix in the MR')
  })

  test('a failed summary call leaves the question without a summary', async () => {
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(rebase), summarized('', 1), ask('INPUT')], summaryPoll)
    assert.equal(answer!.state, 'needs_input')
    assert.deepEqual(Object.keys(answer!.question as object), ['id', 'text'])
  })

  test('a failed summary call tries again on the next poll', async () => {
    const dir = tempDir()
    await call('orca', 'orca,claude', [terminal({}), idle, screen(rebase), summarized('', 1), ask('INPUT')], summaryPoll, dir)
    const { answer } = await call('orca', 'orca,claude', [terminal({}), idle, screen(rebase), summarized('The rebase waits for you.'), ask('INPUT')], summaryPoll, dir)
    assert.equal((answer!.question as { summary: string }).summary, 'The rebase waits for you.')
  })

  test('with no summary prompt, the adapter makes no summary call', async () => {
    const { answer, calls } = await call('orca', 'orca,claude', [terminal({}), idle, screen(rebase), summarized('Approve'), ask('INPUT')], pollBare)
    assert.equal((answer!.question as { summary?: string }).summary, undefined)
    assert.equal(summaryCalls(calls), 0)
  })

  test('a terminal whose tab was closed still waits for you when it stopped', async () => {
    const { answer } = await call('orca', 'orca,claude', [terminal({ orphaned: true }), idle, screen(['⏺ Should I rebase?']), ask('INPUT')], pollBare)
    assert.equal(answer!.state, 'needs_input')
    assert.equal((answer!.question as { text: string }).text, 'Should I rebase?')
  })

  test('a terminal whose tab was closed still waits for you when a tool waits', async () => {
    const { answer } = await call('orca', 'orca', [terminal({ orphaned: true, agentWait: { tool: 'Bash' } })], poll('terminal:t1'))
    assert.equal(answer!.state, 'needs_input')
  })

  test('a terminal without a tab at work is working', async () => {
    const { answer } = await call('orca', 'orca', [terminal({ orphaned: true }), busy], poll('terminal:t1'))
    assert.equal(answer!.state, 'working')
  })

  test('a tab close that leaves the terminal running falls back to a plain close', async () => {
    const routes: Route[] = [{ ...closed, after: 1 }, terminal({}), { match: '^terminal close', stdout: { ok: true } }]
    const { answer, error, calls } = await call('orca', 'orca', routes, { op: 'stop', handle: 'terminal:t1', options: {} })
    assert.equal(error, null)
    assert.deepEqual(answer, { ok: true })
    assert.ok(calls().includes('terminal close --terminal t1 --json'))
  })

  test('a terminal that keeps running after both closes is not stopped', async () => {
    const routes: Route[] = [terminal({}), { match: '^terminal close', stdout: { ok: true } }]
    const { error } = await call('orca', 'orca', routes, { op: 'stop', handle: 'terminal:t1', options: {} })
    assert.equal(error!.kind, 'unavailable')
  })

  /** A saved Claude session of the work folder, and the run that the adapter remembers for a handle. */
  function savedSession(dir: string, name: string, firstPrompt: string, ...records: object[]): string {
    const project = join(dir, 'claude', 'projects', '-work-automations')
    mkdirSync(project, { recursive: true })
    const file = join(project, `${name}.jsonl`)
    writeFileSync(file, [{ type: 'summary' }, { type: 'user', message: { content: firstPrompt } }, ...records].map((r) => JSON.stringify(r)).join('\n'))
    return file
  }
  function rememberRun(dir: string, handle: string, spec: string, reportPath?: string): void {
    mkdirSync(join(dir, 'adapters', 'orca'), { recursive: true })
    const run = { workdir: '/work/automations', spec, ...(reportPath ? { report_path: reportPath } : {}) }
    writeFileSync(join(dir, 'adapters', 'orca', 'runs.json'), JSON.stringify({ [handle]: run }))
  }
  const moved = (dir: string, name: string) => existsSync(join(dir, 'adapters', 'orca', 'sessions', `${name}.jsonl`))

  test('a closed bare run moves its saved session away from the work folder', async () => {
    const dir = tempDir()
    rememberRun(dir, 'terminal:t1', '/update-branch https://code.example/app/-/merge_requests/1')
    const own = savedSession(dir, 'own', '<command-name>/update-branch</command-name>\n<command-args>https://code.example/app/-/merge_requests/1</command-args>')
    savedSession(dir, 'other', '<command-name>/update-branch</command-name>\n<command-args>https://code.example/app/-/merge_requests/12</command-args>')
    mkdirSync(own.replace(/\.jsonl$/, ''))
    const { error } = await call('orca', 'orca', [closed, { match: '^terminal close', stdout: { ok: true } }], { op: 'stop', handle: 'terminal:t1', options: {} }, dir)
    assert.equal(error, null)
    assert.ok(moved(dir, 'own'))
    assert.ok(existsSync(join(dir, 'adapters', 'orca', 'sessions', 'own')))
    assert.ok(!moved(dir, 'other'))
  })

  test('a worker that stopped moves the saved session that names its dispatch', async () => {
    const dir = tempDir()
    rememberRun(dir, 'worker:ctx_1', 'fix it')
    savedSession(dir, 'own', 'brief ... --task-id task_1 --dispatch-id ctx_1')
    savedSession(dir, 'other', 'brief ... --task-id task_2 --dispatch-id ctx_12')
    const routes: Route[] = [{ match: 'worker-show', stdout: { ok: true, result: { state: 'ready', terminalState: 'released' } } }]
    await call('orca', 'orca', routes, poll('worker:ctx_1'), dir)
    assert.ok(moved(dir, 'own'))
    assert.ok(!moved(dir, 'other'))
  })

  test('a failed close keeps the saved session', async () => {
    const dir = tempDir()
    rememberRun(dir, 'terminal:t1', 'review it')
    savedSession(dir, 'own', 'review it')
    await call('orca', 'orca', [terminal({}), { match: '^terminal close', stdout: { ok: false } }], { op: 'stop', handle: 'terminal:t1', options: {} }, dir)
    assert.ok(!moved(dir, 'own'))
  })

  const agents = (...ts: { handle: string; idleMin: number }[]): Route => ({ match: '^terminal list', stdout: { ok: true, result: { terminals: [
    ...ts.map((t) => ({ handle: t.handle, agentIdentity: 'claude', title: `Title of ${t.handle}`, lastOutputAt: Date.now() - t.idleMin * 60_000 })),
    { handle: 'shell', agentIdentity: null, title: 'coordinator', lastOutputAt: 0 }
  ] } } })
  const workers = (...terminals: string[]): Route =>
    ({ match: 'worker-list', stdout: { ok: true, result: { workers: terminals.map((t) => ({ dispatchId: `ctx_${t}`, terminal: t })) } } })
  const sweep = (keep: string[] = [], idle_min = 30) => ({ op: 'sweep', workdir: '/work/automations', keep, idle_min, options: {} })
  const closes = (calls: string[]) => calls.filter((c) => c.startsWith('terminal close')).map((c) => c.split(' ')[3])

  test('the sweep closes an idle session that no run owns, with its transcript', async () => {
    const routes: Route[] = [agents({ handle: 'stray', idleMin: 30 }), workers(), { ...closed, after: 1 }, terminal({}), idle,
      { match: '^terminal read', stdout: { ok: true, result: { terminal: { tail: ['old output'] } } } }, { match: '^terminal close', stdout: { ok: true } }]
    const { answer, calls } = await call('orca', 'orca', routes, sweep())
    assert.deepEqual(answer, { sessions: [{ title: 'Title of stray', text: 'old output', closed: true }] })
    assert.deepEqual(closes(calls()), ['stray'])
  })

  test('the sweep leaves kept runs, workers, recent output and sessions at work alone', async () => {
    const routes: Route[] = [
      agents({ handle: 'kept', idleMin: 60 }, { handle: 'worker', idleMin: 60 }, { handle: 'recent', idleMin: 29 }, { handle: 'busy', idleMin: 60 }),
      workers('worker'), terminal({}), busy]
    const { answer, calls } = await call('orca', 'orca', routes, sweep(['terminal:kept']))
    assert.deepEqual(answer, { sessions: [] })
    assert.deepEqual(closes(calls()), [])
    assert.ok(calls().some((c) => c.includes('terminal show --terminal busy')))
  })

  test('the sweep leaves a session that waits for you alone', async () => {
    const routes: Route[] = [agents({ handle: 'asks', idleMin: 60 }), workers(), terminal({ agentWait: { tool: 'Bash' } })]
    const { answer } = await call('orca', 'orca', routes, sweep())
    assert.deepEqual(answer, { sessions: [] })
  })

  test('the sweep closes nothing when Orca gives no list of workers', async () => {
    const routes: Route[] = [agents({ handle: 'stray', idleMin: 60 }), { match: 'worker-list', stdout: { ok: false } }]
    const { error, calls } = await call('orca', 'orca', routes, sweep())
    assert.equal(error!.kind, 'unavailable')
    assert.deepEqual(closes(calls()), [])
  })

  test('strays lists the untracked sessions with their idle time, and closes nothing', async () => {
    const routes: Route[] = [agents({ handle: 'kept', idleMin: 60 }, { handle: 'worker', idleMin: 60 }, { handle: 'stray', idleMin: 12 }), workers('worker')]
    const { answer, calls } = await call('orca', 'orca', routes, { op: 'strays', workdir: '/work/automations', keep: ['terminal:kept'], options: {} })
    assert.deepEqual(answer, { sessions: [{ title: 'Title of stray', idle_min: 12 }] })
    assert.deepEqual(closes(calls()), [])
  })

  test('the transcript joins the text of each message', async () => {
    const routes: Route[] = [{ match: 'worker-read', stdout: { ok: true, result: { transcript: { messages: [
      { role: 'user', blocks: [{ type: 'text', text: 'fix it' }] }, { role: 'assistant', blocks: [{ type: 'text', text: 'done' }, { type: 'tool_use' }] }
    ] } } } }]
    const { answer } = await call('orca', 'orca', routes, { op: 'transcript', handle: 'worker:d1', options: {} })
    assert.equal(answer!.text, '## user\nfix it\n\n## assistant\ndone\n[tool_use]')
  })
})
