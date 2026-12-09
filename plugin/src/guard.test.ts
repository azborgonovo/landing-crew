// Runs the Guard hook as Orca would, with this worker as the only plugin in the chain.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const scope = '/work/automations'
const event = (tool: string, input: Record<string, unknown>) =>
  ({ agent: 'claude', workspaceId: `id::${scope}`, tool, input }) as const

function snapshotDir(rules: unknown[], generatedAt = new Date().toISOString(), version = 1): string {
  const dir = mkdtempSync(join(tmpdir(), 'lc-guard-'))
  mkdirSync(join(dir, 'state'))
  writeFileSync(join(dir, 'state', 'guard-rules.json'), JSON.stringify({ version, generated_at: generatedAt, ttl_s: 900, scope: { workspaces: [scope] }, rules }))
  return dir
}

const rules = [
  { match: { tool: 'Edit|Write', path_pattern: '(^|/)migrations?/' }, verdict: 'ask', reason: 'database migration' },
  { match: { tool: '.*' }, verdict: 'allow', reason: 'no rule matched' }
]

test('orca_hook_payload: an ask rule denies with the approval to ask in the session, and an allow rule passes', async () => {
  const host = mockHost({ settings: { dataDir: snapshotDir(rules), node: 'node' } })
  const worker = await mountWorker(main, { host })
  const asked = await worker.hooks.fire('agent.tool.before', event('Edit', { file_path: 'db/migrations/1.sql' }))
  assert.equal(asked.kind, 'deny')
  assert.match((asked as { reason: string }).reason, /in this session/)
  const passed = await worker.hooks.fire('agent.tool.before', event('Bash', { command: 'npm test' }))
  assert.equal(passed.kind, 'continue')
  await worker.deactivate()
})

test('migration_edit_stops for the allow command of the clone, with the data folder when it is another one', async () => {
  const dataDir = snapshotDir(rules)
  const host = mockHost({ settings: { clone: '/opt/landing-crew', dataDir, node: 'node' } })
  const worker = await mountWorker(main, { host })
  const result = await worker.hooks.fire('agent.tool.before', event('Write', { file_path: 'migrations/2.sql', content: 'x' }))
  assert.equal(result.kind, 'deny')
  const allow = `! LANDING_CREW_DATA=${dataDir} /opt/landing-crew/bin/landing-crew allow [0-9a-f]{16}`
  assert.match((result as { reason: string }).reason, new RegExp(allow))
  await worker.deactivate()
})
