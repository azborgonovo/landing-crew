// Runs the worker against a fake landing-crew command that records each call, and fires agent status events at it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const scope = '/work/automations'
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeClone(): { clone: string; calls: () => string[] } {
  const clone = mkdtempSync(join(tmpdir(), 'lc-clone-'))
  mkdirSync(join(clone, 'bin'))
  mkdirSync(join(clone, 'state'))
  writeFileSync(join(clone, 'state', 'guard-rules.json'), JSON.stringify({
    version: 1, generated_at: new Date().toISOString(), ttl_s: 900, scope: { workspaces: [scope] }, rules: []
  }))
  const log = join(clone, 'calls.txt')
  writeFileSync(join(clone, 'bin', 'landing-crew'),
    `require('fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')\n`)
  chmodSync(join(clone, 'bin', 'landing-crew'), 0o755)
  return { clone, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) }
}

const status = (workspaceId: string | null, state: 'working' | 'waiting' | 'blocked' | 'done') =>
  ({ workspaceId, paneKey: 'p1', terminalId: 't1', state, receivedAt: Date.now() })

test('agent status changes in the work folder run one follow-only tick', async () => {
  const { clone, calls } = fakeClone()
  const worker = await mountWorker(main, { host: mockHost({ settings: { clone, node: 'node' } }) })
  for (const state of ['working', 'waiting', 'done'] as const) await worker.emit('agent.status.changed', status(`id::${scope}`, state))
  await pause(main.FOLLOW_DELAY_MS + 1000)
  assert.deepEqual(calls(), ['tick --follow-only'])
  await worker.deactivate()
})

test('an agent status change outside the work folder runs nothing', async () => {
  const { clone, calls } = fakeClone()
  const worker = await mountWorker(main, { host: mockHost({ settings: { clone, node: 'node' } }) })
  await worker.emit('agent.status.changed', status('id::/home/me/code/other', 'waiting'))
  await worker.emit('agent.status.changed', status(null, 'waiting'))
  await pause(main.FOLLOW_DELAY_MS + 500)
  assert.deepEqual(calls(), [])
  await worker.deactivate()
})

test('the follow request of the panel runs one follow-only tick', async () => {
  const { clone, calls } = fakeClone()
  const worker = await mountWorker(main, { host: mockHost({ settings: { clone, node: 'node' } }) })
  assert.deepEqual(await worker.request('inbox.follow', undefined), { ok: true })
  await pause(1000)
  assert.deepEqual(calls(), ['tick --follow-only'])
  await worker.deactivate()
})
