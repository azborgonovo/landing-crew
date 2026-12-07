import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { checkEnvelope, envelope, uuid } from '../src/core/index.ts'
import { LockBusyError, Store } from '../src/store/index.ts'
import { at, tempDir } from './helpers.ts'

const event = (n: number) => envelope('test.happened', at(n), [`unit:${n}`], { n })

describe('Store unit tests', () => {
  test('append_is_permanent', async () => {
    const dir = tempDir()
    const store = new Store(dir)
    await store.withLock(() => store.append([event(1), event(2)]))
    assert.deepEqual(new Store(dir).read().map((e) => (e.payload as { n: number }).n), [1, 2])
  })

  test('append needs the lock', () => {
    assert.throws(() => new Store(tempDir()).append([event(1)]), /lock/)
  })

  test('a bad envelope refuses the whole batch', async () => {
    const store = new Store(tempDir())
    await assert.rejects(store.withLock(() => store.append([event(1), { ...event(2), at: 'yesterday' }])), /refused/)
    assert.deepEqual(store.read(), [])
  })

  test('rebuild_from_log_only', async () => {
    const dir = tempDir()
    const store = new Store(dir)
    const count = (events: unknown[]) => ({ count: events.length })
    store.registerProjection('count', count)
    await store.withLock(() => store.append([event(1), event(2), event(3)]))
    const fresh = new Store(dir)
    fresh.registerProjection('count', count)
    assert.deepEqual(fresh.projection('count'), { count: 3 })
  })

  test('payload_is_opaque', async () => {
    const store = new Store(tempDir())
    const odd = envelope('test.odd', at(0), [], { nested: { list: [1, null, 'x'] }, 'odd key': true })
    await store.withLock(() => store.append([odd]))
    assert.deepEqual(store.read()[0]!.payload, odd.payload)
  })

  test('torn_write_detected', async () => {
    const dir = tempDir()
    const store = new Store(dir)
    await store.withLock(() => store.append([event(1)]))
    appendFileSync(join(dir, 'state', 'events.jsonl'), '{"id":"half')
    assert.equal(store.read().length, 1)
    assert.match(store.warnings[0]!, /half-written last line/)
  })

  test('ids_and_times_neutral', () => {
    const e = event(1)
    assert.match(e.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.match(e.at, /Z$/)
    assert.deepEqual(checkEnvelope(e), [])
    assert.notEqual(uuid(), uuid())
  })
})

describe('Store boundary tests', () => {
  test('lock_across_processes', async () => {
    const dir = tempDir()
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { Store } from ${JSON.stringify(new URL('../src/store/index.ts', import.meta.url).href)}
      await new Store(${JSON.stringify(dir)}).withLock(async () => {
        process.stdout.write('held\\n')
        await new Promise((r) => setTimeout(r, 1500))
      })`], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()))
    const store = new Store(dir)
    await assert.rejects(store.withLock(() => 1), LockBusyError)
    assert.equal(await store.withLock(() => 2, 5000), 2)
    await new Promise((resolve) => holder.once('exit', resolve))
  })

  test('a lock left by a dead process is taken over', async () => {
    const dir = tempDir()
    const store = new Store(dir)
    appendFileSync(join(dir, 'state', 'engine.lock'), JSON.stringify({ pid: 999_999_999, at: at(0) }))
    assert.equal(await store.withLock(() => 'ok'), 'ok')
    assert.throws(() => readFileSync(join(dir, 'state', 'engine.lock')))
  })
})
