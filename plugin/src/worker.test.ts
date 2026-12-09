// Runs the panel requests of the worker against a wrong landing-crew folder.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { commandEnv } from './worker'

test('a folder without the landing-crew command fails with the setting to fix', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: { clone: '/no/such/clone.', node: 'node' } }) })
  const status = (await worker.request('inbox.status', undefined)) as { ok: boolean; error: string }
  assert.equal(status.ok, false)
  assert.match(status.error, /"landing-crew folder" is "\/no\/such\/clone\.", but \/no\/such\/clone\.\/bin\/landing-crew does not exist/)
  await worker.deactivate()
})

test('a folder that starts with ~ is read from the home folder', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: { clone: '~/no-such-landing-crew', node: 'node' } }) })
  const status = (await worker.request('inbox.status', undefined)) as { error: string }
  assert.ok(status.error.includes(join(homedir(), 'no-such-landing-crew', 'bin', 'landing-crew')))
  await worker.deactivate()
})

test('an answer with a wrong folder fails with the setting to fix', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: { clone: '/no/such/clone', node: 'node' } }) })
  const answer = (await worker.request('inbox.answer', { id: 'c1', option: 'run' })) as { ok: boolean; error: string }
  assert.equal(answer.ok, false)
  assert.match(answer.error, /Set it to the full path of your landing-crew clone/)
  await worker.deactivate()
})

test('a landing-crew command finds the orca command of the worker on its PATH', () => {
  const env = commandEnv({ PATH: '/usr/bin:/bin' }, '/Applications/Orca.app/bin/orca', '/data')
  assert.equal(env.PATH, '/Applications/Orca.app/bin:/usr/bin:/bin')
  assert.equal(env.LANDING_CREW_DATA, '/data')
})

test('a bare orca command leaves the PATH as it is', () => {
  assert.equal(commandEnv({ PATH: '/usr/bin' }, 'orca', '/data').PATH, '/usr/bin')
  assert.equal(commandEnv({ PATH: '/opt/orca:/usr/bin' }, '/opt/orca/orca', '/data').PATH, '/opt/orca:/usr/bin')
})
