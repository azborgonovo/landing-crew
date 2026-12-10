import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
const gitlabRoutes: Route[] = [
  { match: '^api user$', stdout: { username: 'me', email: 'me@example.com', name: 'Me' } },
  { match: 'merge_requests\\?scope=assigned_to_me&state=opened', stdout: [mr] },
  { match: '/commits', stdout: [{ author_email: 'me@example.com', author_name: 'Me' }] }
]
const gitlabPoll = (since: unknown = null) => ({
  op: 'poll', since_cursor: since, options: {
    wants: { review: false, rebase: true, fix_ci: false, comments: false, delivery: false },
    bot_username: '', bot_summary_marker: '', settle_min: 5, review_min_threads: 1, rebase_behind_min: 2, prod_environments: ['production', 'prod']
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
  const deliveryPoll = (since: unknown = null) => {
    const request = gitlabPoll(since)
    request.options.wants = { review: false, rebase: false, fix_ci: false, comments: false, delivery: true }
    return request
  }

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
  function savedSession(dir: string, name: string, firstPrompt: string): string {
    const project = join(dir, 'claude', 'projects', '-work-automations')
    mkdirSync(project, { recursive: true })
    const file = join(project, `${name}.jsonl`)
    writeFileSync(file, [{ type: 'summary' }, { type: 'user', message: { content: firstPrompt } }].map((r) => JSON.stringify(r)).join('\n'))
    return file
  }
  function rememberRun(dir: string, handle: string, spec: string): void {
    mkdirSync(join(dir, 'adapters', 'orca'), { recursive: true })
    writeFileSync(join(dir, 'adapters', 'orca', 'runs.json'), JSON.stringify({ [handle]: { workdir: '/work/automations', spec } }))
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
