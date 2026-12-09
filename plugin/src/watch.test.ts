// Runs the folder watch against a temporary folder, and the worker post against a projection that changes.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { watchFolder } from './watch'
import * as main from './worker'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end && !check();) await pause(20)
}

test('a burst of changes in the folder calls back once', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'lc-watch-'))
  let calls = 0
  const watch = watchFolder(folder, () => calls++, { debounceMs: 100 })
  for (const name of ['units', 'cards', 'runs', 'health']) writeFileSync(join(folder, `${name}.json`), '[]')
  await until(() => calls > 0)
  await pause(300)
  watch.close()
  assert.equal(calls, 1)
})

test('a folder that does not exist yet is watched once it exists', async () => {
  const folder = join(mkdtempSync(join(tmpdir(), 'lc-watch-')), 'projections')
  let calls = 0
  const watch = watchFolder(folder, () => calls++, { debounceMs: 50, retryMs: 50 })
  await pause(100)
  mkdirSync(folder)
  await pause(150)
  writeFileSync(join(folder, 'runs.json'), '[]')
  await until(() => calls > 0)
  watch.close()
  assert.equal(calls, 1)
})

test('the worker tells the panels when the engine rewrites its projections', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'lc-data-'))
  mkdirSync(join(dataDir, 'state', 'projections'), { recursive: true })
  const worker = await mountWorker(main, { host: mockHost({ settings: { dataDir, node: 'node' } }) })
  await pause(100)
  writeFileSync(join(dataDir, 'state', 'projections', 'runs.json'), '[]')
  await until(() => worker.posts.length > 0)
  assert.deepEqual(worker.posts.map((p) => p.event), ['inbox.changed'])
  await worker.deactivate()
})
