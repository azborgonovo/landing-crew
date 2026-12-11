// Runs the session lookup against canned orca answers, and the worker request against a fake orca command.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { focusSession, openSessions, terminalOf, type OrcaCall } from './session'
import * as main from './worker'

function fakeOrca(answers: Record<string, unknown>): { orca: OrcaCall; calls: string[][] } {
  const calls: string[][] = []
  const orca: OrcaCall = async (args) => {
    calls.push(args)
    return (answers[args.slice(0, 2).join(' ')] ?? { ok: false, error: { code: 'unknown_command' } }) as never
  }
  return { orca, calls }
}

test('a terminal handle names its terminal', async () => {
  const { orca, calls } = fakeOrca({})
  assert.deepEqual(await terminalOf('terminal:term_1', orca), { terminal: 'term_1' })
  assert.deepEqual(calls, [])
})

test('a worker handle is looked up for its terminal', async () => {
  const { orca, calls } = fakeOrca({ 'orchestration worker-show': { ok: true, result: { terminal: 'term_2' } } })
  assert.deepEqual(await terminalOf('worker:ctx_1', orca), { terminal: 'term_2' })
  assert.deepEqual(calls, [['orchestration', 'worker-show', '--dispatch', 'ctx_1']])
})

test('an unknown handle has no terminal', async () => {
  const { orca } = fakeOrca({})
  assert.deepEqual(await terminalOf('chat:abc', orca), { error: 'no Orca terminal for the session chat:abc' })
  assert.deepEqual(await terminalOf('', orca), { error: 'no Orca terminal for the session ' })
})

test('focus switches to the terminal of the session', async () => {
  const { orca, calls } = fakeOrca({ 'orchestration worker-show': { ok: true, result: { terminal: 'term_2' } }, 'terminal switch': { ok: true } })
  assert.deepEqual(await focusSession('worker:ctx_1', orca), { ok: true })
  assert.deepEqual(calls.at(-1), ['terminal', 'switch', '--terminal', 'term_2'])
})

test('focus reports why Orca did not find the worker', async () => {
  const { orca } = fakeOrca({ 'orchestration worker-show': { ok: false, error: { message: '/no/such/orca does not exist' } } })
  assert.deepEqual(await focusSession('worker:ctx_9', orca), { ok: false, error: 'Orca did not find the session worker:ctx_9: /no/such/orca does not exist' })
})

test('focus reports a worker that has no terminal', async () => {
  const { orca } = fakeOrca({ 'orchestration worker-show': { ok: true, result: {} } })
  assert.deepEqual(await focusSession('worker:ctx_9', orca), { ok: false, error: 'no Orca terminal for the session worker:ctx_9' })
})

test('focus reports a switch that Orca refuses', async () => {
  const { orca } = fakeOrca({ 'terminal switch': { ok: false, error: { code: 'unavailable', message: 'Orca is busy' } } })
  assert.deepEqual(await focusSession('terminal:term_1', orca), { ok: false, error: 'Orca did not show the terminal of terminal:term_1: Orca is busy' })
})

test('focus reports a session whose terminal exited as closed', async () => {
  for (const code of ['terminal_exited', 'terminal_handle_stale']) {
    const { orca } = fakeOrca({ 'terminal switch': { ok: false, error: { code, message: code } } })
    assert.deepEqual(await focusSession('terminal:term_1', orca), { ok: false, closed: true, error: 'The session of this run is closed.' })
  }
})

test('open sessions are the handles whose terminal Orca still lists', async () => {
  const { orca } = fakeOrca({
    'orchestration worker-list': { ok: true, result: { workers: [{ dispatchId: 'ctx_1', terminal: 'term_1' }, { dispatchId: 'ctx_2', terminal: 'term_2' }] } },
    'terminal list': { ok: true, result: { terminals: [{ handle: 'term_1', connected: true }, { handle: 'term_3', connected: true }], truncated: false } }
  })
  assert.deepEqual(await openSessions(['worker:ctx_1', 'worker:ctx_2', 'worker:ctx_9', 'terminal:term_3'], orca), {
    'worker:ctx_1': true, 'worker:ctx_2': false, 'worker:ctx_9': false, 'terminal:term_3': true
  })
})

test('open sessions are unknown when Orca does not answer or cuts the list', async () => {
  const failed = fakeOrca({ 'orchestration worker-list': { ok: false, error: { code: 'unavailable' } }, 'terminal list': { ok: true, result: { terminals: [] } } })
  assert.equal(await openSessions(['worker:ctx_1'], failed.orca), null)
  const cut = fakeOrca({ 'orchestration worker-list': { ok: true, result: { workers: [] } }, 'terminal list': { ok: true, result: { terminals: [], truncated: true } } })
  assert.equal(await openSessions(['worker:ctx_1'], cut.orca), null)
})

test('the worker runs the orca command of the settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lc-orca-'))
  const log = join(dir, 'args.log')
  const script = join(dir, 'orca')
  writeFileSync(script, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\necho '{"ok":true,"result":{}}'\n`)
  chmodSync(script, 0o755)
  const worker = await mountWorker(main, { host: mockHost({ settings: { orca: script } }) })
  const result = await worker.request('inbox.focus', { handle: 'terminal:term_1' })
  assert.deepEqual(result, { ok: true })
  assert.equal(readFileSync(log, 'utf8').trim(), 'terminal switch --terminal term_1 --json')
  await worker.deactivate()
})

test('the worker uses the orca of ORCA_CLI_BIN_DIR when no orca command is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lc-orca-bin-'))
  const log = join(dir, 'args.log')
  writeFileSync(join(dir, 'orca'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\necho '{"ok":true,"result":{}}'\n`)
  chmodSync(join(dir, 'orca'), 0o755)
  const before = process.env.ORCA_CLI_BIN_DIR
  process.env.ORCA_CLI_BIN_DIR = dir
  try {
    const worker = await mountWorker(main, { host: mockHost({ settings: {} }) })
    assert.deepEqual(await worker.request('inbox.focus', { handle: 'terminal:term_1' }), { ok: true })
    assert.equal(readFileSync(log, 'utf8').trim(), 'terminal switch --terminal term_1 --json')
    await worker.deactivate()
  } finally {
    if (before === undefined) delete process.env.ORCA_CLI_BIN_DIR
    else process.env.ORCA_CLI_BIN_DIR = before
  }
})

test('the worker names the setting when the orca command does not exist', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: { orca: '/no/such/orca' } }) })
  const result = (await worker.request('inbox.focus', { handle: 'worker:ctx_1' })) as { ok: boolean; error: string }
  assert.equal(result.ok, false)
  assert.match(result.error, /Orca did not find the session worker:ctx_1: \/no\/such\/orca does not exist\. Set "Orca command"/)
  await worker.deactivate()
})

test('the status marks each run with whether its session is open', async () => {
  const clone = mkdtempSync(join(tmpdir(), 'lc-clone-'))
  mkdirSync(join(clone, 'bin'))
  const runs = [{ lease: 'l1', handle: 'worker:ctx_1' }, { lease: 'l2', handle: 'worker:ctx_2' }]
  writeFileSync(join(clone, 'bin', 'landing-crew'), `process.stdout.write(${JSON.stringify(JSON.stringify({ ok: true, runs }))})`)
  const script = join(clone, 'orca')
  writeFileSync(script, [
    '#!/bin/sh',
    'case "$1 $2" in',
    `  "orchestration worker-list") echo '{"ok":true,"result":{"workers":[{"dispatchId":"ctx_1","terminal":"term_1"},{"dispatchId":"ctx_2","terminal":"term_2"}]}}' ;;`,
    `  "terminal list") echo '{"ok":true,"result":{"terminals":[{"handle":"term_1","connected":true}],"truncated":false}}' ;;`,
    'esac', ''
  ].join('\n'))
  chmodSync(script, 0o755)
  const worker = await mountWorker(main, { host: mockHost({ settings: { clone, node: process.execPath, orca: script } }) })
  const status = (await worker.request('inbox.status', undefined)) as { runs: { lease: string; session_open: boolean }[] }
  assert.deepEqual(status.runs.map((r) => [r.lease, r.session_open]), [['l1', true], ['l2', false]])
  await worker.deactivate()
})
