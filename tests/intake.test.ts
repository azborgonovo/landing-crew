import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { AdapterError, checkSignal, envelope, type Signal, type SignalReceived } from '../src/core/index.ts'
import { intake, SELF_ACTOR } from '../src/intake/index.ts'
import { callAdapter, inputPort, type InputPort } from '../src/ports/index.ts'
import { at, change, runStarted, tempDir } from './helpers.ts'

const c = change()
const signal = (id: string, over: Partial<Signal> = {}): Signal =>
  ({ id, source: 'test', kind: 'change.opened', refs: [c.ref], actor: 'someone', at: at(0), data: {}, ...over })

const port = (name: string, answer: unknown | (() => Promise<unknown>)): InputPort =>
  ({ name, poll: typeof answer === 'function' ? (answer as () => Promise<unknown>) : async () => answer })

async function take(ports: InputPort[], o: { cursors?: Record<string, unknown>; events?: Parameters<typeof intake>[0]['events'] } = {}) {
  const logs: string[] = []
  const result = await intake({ ports, events: o.events ?? [], now: at(5), cursors: o.cursors ?? {}, log: (l) => logs.push(l) })
  return { ...result, logs, payloads: result.events.map((e) => e.payload as SignalReceived) }
}

describe('Intake unit tests', () => {
  test('duplicate_signal_dropped', async () => {
    const first = await take([port('p', { cursor: 1, signals: [signal('a'), signal('a')] })], { cursors: { p: 0 } })
    assert.equal(first.events.length, 1)
    const again = await take([port('p', { cursor: 2, signals: [signal('a'), signal('b')] })], { cursors: { p: 1 }, events: first.events })
    assert.deepEqual(again.payloads.map((p) => p.signal.id), ['b'])
  })

  test('first_poll_is_baseline', async () => {
    const first = await take([port('p', { cursor: 1, signals: [signal('a')] })])
    assert.equal(first.payloads[0]!.baseline, true)
    assert.deepEqual(first.cursors, { p: 1 })
    const next = await take([port('p', { cursor: 2, signals: [signal('b')] })], { cursors: first.cursors })
    assert.equal(next.payloads[0]!.baseline, false)
  })

  test('caused_by_added', async () => {
    const run = runStarted('l1', c.ref, ['rebase'], [], { refs: [c.ref, 'lease:l1'] })
    const out = await take([port('p', { cursor: 1, signals: [signal('mine', { actor: SELF_ACTOR, at: at(2) }), signal('theirs', { at: at(2) })] })],
      { cursors: { p: 0 }, events: [run] })
    assert.equal(out.payloads[0]!.caused_by, 'l1')
    assert.equal(out.payloads[1]!.caused_by, undefined)
  })

  test('caused_by ends 30 minutes after the release', async () => {
    const events = [runStarted('l1', c.ref, ['rebase'], [], { refs: [c.ref, 'lease:l1'] }),
      envelope('lease.released', at(1), ['lease:l1'], { lease: 'l1', reason: 'finished' })]
    const out = await take([port('p', { cursor: 1, signals: [signal('late', { actor: SELF_ACTOR, at: at(40) })] })], { cursors: { p: 0 }, events })
    assert.equal(out.payloads[0]!.caused_by, undefined)
  })

  test('cursor_kept_on_bad_answer', async () => {
    const out = await take([port('p', { cursor: 9, signals: [{ id: 'x' }] }), port('q', { cursor: 3, signals: [signal('ok')] })],
      { cursors: { p: 1, q: 2 } })
    assert.deepEqual(out.cursors, { p: 1, q: 3 })
    assert.deepEqual(out.payloads.map((p) => p.signal.id), ['ok'])
    assert.match(out.logs[0]!, /Refused the answer of the p adapter/)
  })

  test('a failed adapter skips its turn only', async () => {
    const out = await take([port('p', async () => { throw new AdapterError('auth', 'log in') }), port('q', { cursor: 1, signals: [] })],
      { cursors: { p: 1, q: 0 } })
    assert.deepEqual(out.cursors, { p: 1, q: 1 })
    assert.match(out.logs[0]!, /Skipped the p adapter/)
  })
})

function program(body: string): string {
  const file = join(tempDir(), 'adapter.mjs')
  writeFileSync(file, body)
  return file
}

describe('Intake contract tests', () => {
  test('adapter_answer_matches_port', async () => {
    const file = program(`let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const r=JSON.parse(s);
      process.stdout.write(JSON.stringify({cursor:{seen:r.since_cursor},signals:[{id:'x:1',source:'x',kind:'change.opened',refs:['change:h/r#1'],actor:'a',at:'2026-12-01T10:00:00Z',data:{}}]}))})`)
    const answer = await inputPort('x', file, {}, { timeoutMs: 5000 }).poll(7)
    assert.deepEqual((answer as { cursor: unknown }).cursor, { seen: 7 })
  })

  test('a ref of any type is neutral, and a ref with no type is not', () => {
    assert.deepEqual(checkSignal(signal('a:1', { refs: ['alert:x'] })), [])
    assert.deepEqual(checkSignal(signal('a:2', { refs: ['alerts.example/1'] })), ['signal.refs[0] must be a neutral ref'])
  })

  test('adapter_timeout', async () => {
    const file = program('setTimeout(() => {}, 10000)')
    await assert.rejects(callAdapter(file, {}, { timeoutMs: 300 }), (e: AdapterError) => e.kind === 'unavailable' && /longer than/.test(e.message))
  })

  test('adapter error answers keep their kind', async () => {
    const file = program(`process.stdout.write(JSON.stringify({error:{kind:'auth',detail:'log in first'}}));process.exit(1)`)
    await assert.rejects(callAdapter(file, {}, { timeoutMs: 5000 }), (e: AdapterError) => e.kind === 'auth' && e.message === 'log in first')
  })

  test('a missing program is unavailable', async () => {
    await assert.rejects(callAdapter(join(tempDir(), 'none'), {}, { timeoutMs: 5000 }), (e: AdapterError) => e.kind === 'unavailable')
  })
})

describe('Intake behavior tests', () => {
  test('new_mr_becomes_signal', async () => {
    const opened = signal('gitlab:opened:1', { data: { change: c } })
    const out = await take([port('codeHost', { cursor: 'c2', signals: [opened] })], { cursors: { codeHost: 'c1' } })
    assert.equal(out.events[0]!.type, 'signal.received')
    assert.deepEqual(out.events[0]!.refs, [c.ref])
    assert.equal(out.payloads[0]!.baseline, false)
  })
})
