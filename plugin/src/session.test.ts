// Runs the session lookup against canned orca answers, and the worker request against a fake orca command.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { focusSession, terminalOf, type OrcaCall } from './session'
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
  assert.equal(await terminalOf('terminal:term_1', orca), 'term_1')
  assert.deepEqual(calls, [])
})

test('a worker handle is looked up for its terminal', async () => {
  const { orca, calls } = fakeOrca({ 'orchestration worker-show': { ok: true, result: { terminal: 'term_2' } } })
  assert.equal(await terminalOf('worker:ctx_1', orca), 'term_2')
  assert.deepEqual(calls, [['orchestration', 'worker-show', '--dispatch', 'ctx_1']])
})

test('an unknown handle has no terminal', async () => {
  const { orca } = fakeOrca({})
  assert.equal(await terminalOf('chat:abc', orca), null)
  assert.equal(await terminalOf('', orca), null)
})

test('focus switches to the terminal of the session', async () => {
  const { orca, calls } = fakeOrca({ 'orchestration worker-show': { ok: true, result: { terminal: 'term_2' } }, 'terminal switch': { ok: true } })
  assert.deepEqual(await focusSession('worker:ctx_1', orca), { ok: true })
  assert.deepEqual(calls.at(-1), ['terminal', 'switch', '--terminal', 'term_2'])
})

test('focus reports a worker that has no terminal', async () => {
  const { orca } = fakeOrca({ 'orchestration worker-show': { ok: false, error: { code: 'not_found' } } })
  assert.deepEqual(await focusSession('worker:ctx_9', orca), { ok: false, error: 'no Orca terminal for the session worker:ctx_9' })
})

test('focus reports a switch that Orca refuses', async () => {
  const { orca } = fakeOrca({ 'terminal switch': { ok: false, error: { code: 'terminal_handle_stale', message: 'the terminal is closed' } } })
  const result = await focusSession('terminal:term_1', orca)
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /the terminal is closed/)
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

test('the worker names the setting when the orca command does not exist', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: { orca: '/no/such/orca' } }) })
  const result = (await worker.request('inbox.focus', { handle: 'terminal:term_1' })) as { ok: boolean; error: string }
  assert.equal(result.ok, false)
  assert.match(result.error, /\/no\/such\/orca does not exist\. Set "Orca command"/)
  await worker.deactivate()
})
