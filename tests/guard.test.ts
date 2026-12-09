import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildSnapshot } from '../src/autonomy/index.ts'
import { askReason, decide, MAX_REASON, type ToolEvent } from '../plugin/src/guard.ts'
import { at, policy, T0 } from './helpers.ts'

const SCOPE = '/work/automations'
const event = (tool: string, input: Record<string, unknown>, path = SCOPE): ToolEvent => ({ workspaceId: `id::${path}`, tool, input })
const snapshot = (rules: unknown[], over: Record<string, unknown> = {}) =>
  ({ version: 1, generated_at: at(0), ttl_s: 900, scope: { workspaces: [SCOPE] }, rules, ...over })

describe('Guard unit tests', () => {
  test('first_matching_rule_wins', () => {
    const s = snapshot([
      { match: { tool: 'Bash', args_pattern: 'rm ' }, verdict: 'deny', reason: 'no deletes' },
      { match: { tool: 'Bash' }, verdict: 'allow', reason: 'shell' },
      { match: { tool: '.*' }, verdict: 'deny', reason: 'never reached for Bash' }
    ])
    assert.deepEqual(decide(event('Bash', { command: 'rm -rf x' }), s, T0, null), { deny: 'no deletes' })
    assert.deepEqual(decide(event('Bash', { command: 'ls' }), s, T0, null), {})
    assert.deepEqual(decide(event('Edit', { file_path: 'a' }), s, T0, null), { deny: 'never reached for Bash' })
  })

  test('no matching rule denies', () => {
    assert.match(decide(event('Edit', {}), snapshot([]), T0, null).deny!, /no rule/)
  })

  test('missing snapshot denies in the known scope', () => {
    assert.match(decide(event('Bash', { command: 'ls' }), null, T0, [SCOPE]).deny!, /missing/)
  })

  test('with no snapshot ever read, no scope is known and the call passes', () => {
    assert.deepEqual(decide(event('Bash', { command: 'ls' }), null, T0, null), {})
  })

  test('stale snapshot denies', () => {
    assert.match(decide(event('Bash', { command: 'ls' }), snapshot([{ match: {}, verdict: 'allow', reason: '' }]), T0 + 901_000, null).deny!, /older than its ttl/)
  })

  test('unknown-version snapshot denies', () => {
    assert.match(decide(event('Bash', {}), snapshot([], { version: 2 }), T0, null).deny!, /unknown version 2/)
  })

  test('a call outside the scope passes', () => {
    assert.deepEqual(decide(event('Bash', { command: 'rm -rf x' }, '/home/me/code/other'), snapshot([]), T0, null), {})
    assert.deepEqual(decide(event('Bash', {}, '/home/me/code/other'), null, T0, [SCOPE]), {})
  })

  test('an ask verdict tells the agent to ask in the session, with the command that allows the call', () => {
    const s = buildSnapshot([], at(0), policy())
    const out = decide(event('Edit', { file_path: 'db/migrations/1.sql' }), s, T0, null, '/opt/landing-crew/bin/landing-crew allow')
    assert.match(out.deny!, /in this session/)
    assert.match(out.deny!, /`! \/opt\/landing-crew\/bin\/landing-crew allow [0-9a-f]{16}`/)
    assert.doesNotMatch(out.deny!, /orchestration/)
  })

  test('an ask reason fits the 500 characters that Orca takes, and always names the call', () => {
    const s = buildSnapshot([], at(0), policy())
    const longPath = `/Users/someone/${'deep/'.repeat(60)}landing-crew/bin/landing-crew allow`
    const out = decide(event('Edit', { file_path: 'db/migrations/1.sql' }), s, T0, null, longPath)
    assert.ok(out.deny!.length <= MAX_REASON, String(out.deny!.length))
    assert.match(out.deny!, /`! landing-crew allow [0-9a-f]{16}`/)
    const reason = askReason('x'.repeat(600), '0123456789abcdef', 'landing-crew allow')
    assert.ok(reason.length <= MAX_REASON)
    assert.match(reason, /0123456789abcdef/)
  })

  test('an agent call to the approval command is denied', () => {
    const s = buildSnapshot([], at(0), policy())
    assert.match(decide(event('Bash', { command: 'landing-crew allow 0123456789abcdef' }), s, T0, null).deny!, /only the developer/)
  })
})

describe('Guard boundary tests', () => {
  test('decides_within_2_seconds with 1000 rules', () => {
    const rules = Array.from({ length: 1000 }, (_, i) => ({ match: { tool: 'Bash', args_pattern: `^never-${i}( |$)` }, verdict: 'ask', reason: `rule ${i}` }))
    const s = snapshot([...rules, { match: { tool: '.*' }, verdict: 'allow', reason: 'default' }])
    const start = performance.now()
    for (let i = 0; i < 10; i++) assert.deepEqual(decide(event('Bash', { command: `npm test ${i}` }), s, T0, null), {})
    assert.ok((performance.now() - start) / 10 < 2000)
  })
})
