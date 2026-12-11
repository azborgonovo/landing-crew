import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildSnapshot, judge, openCards, trustKey, trustLedger } from '../src/autonomy/index.ts'
import { checkCard, envelope, stableId, type DecisionCard, type Envelope, type Intent } from '../src/core/index.ts'
import { matchSnapshot } from '../plugin/src/match.ts'
import { at, policy, runFinished, runStarted, stepsWith } from './helpers.ts'

const intent = (kind: string, over: Partial<Intent> = {}): Intent => ({
  id: stableId('intent', kind, over.repo ?? 'repo', ...(over.signals ?? ['s1'])), kind, unit: 'change:gitlab.example/g/app#1',
  repo: 'gitlab.example/g/app', url: 'https://gitlab.example/g/app/-/merge_requests/1', refs: ['change:gitlab.example/g/app#1'],
  signals: ['s1'], caused_by: null, reason: 'test', ...over
})

const answered = (id: string, option: string, when = at(1)): Envelope =>
  envelope('decision.answered', when, [], { id, option, by: 'you' })

/** Clean or failed outcomes for one (kind, repo), as run events. */
function outcomes(kind: string, repo: string, list: ('succeeded' | 'failed')[]): Envelope[] {
  return list.flatMap((o, i) => [runStarted(`${kind}-${repo}-${i}`, 'u', [kind], [], { repo, at: at(i) }), runFinished(`${kind}-${repo}-${i}`, o, '', at(i))])
}

describe('Autonomy unit tests', () => {
  test('class_5_to_7_always_propose', () => {
    const p = policy({ steps: stepsWith({ merge: { autonomy: { start: 'act' } }, release: { autonomy: { start: 'act' } }, announce: { autonomy: { start: 'act' } } }, policy().steps) })
    const events = outcomes('merge', 'gitlab.example/g/app', ['succeeded', 'succeeded', 'succeeded', 'succeeded'])
    for (const kind of ['merge', 'release', 'announce']) {
      assert.equal(judge([intent(kind)], events, at(10), p).verdicts[0]!.level, 'propose', kind)
    }
  })

  test('promotion_after_clean_outcomes', () => {
    const p = policy({ steps: stepsWith({ 'address-comments': { autonomy: { start: 'propose' } } }) })
    const ledger = trustLedger(outcomes('address-comments', 'repo-a', ['succeeded', 'succeeded', 'succeeded']), p)
    assert.equal(ledger.get(trustKey('address-comments', 'repo-a', p.steps['address-comments']!.run!)), 'act_and_report')
    assert.equal(ledger.get(trustKey('address-comments', 'repo-b', p.steps['address-comments']!.run!)), undefined)
  })

  test('demotion_after_one_bad_outcome', () => {
    const p = policy()
    const ledger = trustLedger([...outcomes('address-comments', 'r', ['failed']), ...outcomes('fix-ci', 'r', ['failed'])], p)
    assert.equal(ledger.get(trustKey('address-comments', 'r', p.steps['address-comments']!.run!)), 'propose')
    assert.equal(ledger.get(trustKey('fix-ci', 'r', p.steps['fix-ci']!.run!)), 'act_and_report')
  })

  test('precedent_expires_after_90_days', () => {
    const p = policy({ steps: Object.fromEntries(Object.entries(policy().steps).map(([id, s]) => [id, { ...s, autonomy: { ...s.autonomy, start: undefined } }])) })
    const first = judge([intent('triage')], [], at(0), p)
    const card = first.events.find((e) => e.type === 'decision.opened')!
    const id = (card.payload as { card: { id: string } }).card.id
    const history = [...first.events, answered(id, 'run', at(1))]
    const later = intent('triage', { signals: ['s2'] })
    assert.equal(judge([later], history, at(60 * 24 * 89), p).verdicts[0]!.level, 'act_and_report')
    assert.equal(judge([later], history, at(60 * 24 * 91), p).verdicts[0]!.level, 'propose')
  })

  test('no_precedent_for_class_5_to_7', () => {
    const p = policy()
    const first = judge([intent('merge')], [], at(0), p)
    const id = (first.events.find((e) => e.type === 'decision.opened')!.payload as { card: { id: string } }).card.id
    const second = judge([intent('merge', { signals: ['s2'] })], [...first.events, answered(id, 'run')], at(5), p)
    assert.equal(second.verdicts[0]!.level, 'propose')
    assert.ok(second.events.some((e) => e.type === 'decision.opened'))
  })

  test('expired_card_takes_default', () => {
    const p = policy()
    const i = intent('merge')
    const first = judge([i], [], at(0), p)
    const out = judge([i], first.events, at(61), p)
    const defaulted = out.events.find((e) => e.type === 'decision.defaulted')!
    assert.equal((defaulted.payload as { option: string }).option, 'skip')
    assert.ok(out.events.some((e) => e.type === 'intent.skipped'))
  })

  test('first_answer_wins', () => {
    const p = policy()
    const i = intent('merge')
    const first = judge([i], [], at(0), p)
    const id = (first.events.find((e) => e.type === 'decision.opened')!.payload as { card: { id: string } }).card.id
    const out = judge([i], [...first.events, answered(id, 'run', at(1)), answered(id, 'skip', at(2))], at(3), p)
    assert.equal(out.verdicts[0]!.level, 'act_and_report')
  })
})

describe('Autonomy contract tests', () => {
  const snapshot = buildSnapshot([], at(0), policy())

  test('snapshot_matches_schema', () => {
    assert.equal(snapshot.version, 1)
    assert.equal(snapshot.generated_at, at(0))
    assert.equal(snapshot.ttl_s, 900)
    for (const rule of snapshot.rules) assert.ok(['allow', 'ask', 'deny'].includes(rule.verdict))
  })

  test('snapshot_holds_no_policy_terms', () => {
    assert.doesNotMatch(JSON.stringify(snapshot), /"class"|trust|precedent|act_and_report/)
  })

  test('snapshot_classifies_tool_calls', () => {
    const cases: [{ tool: string; command?: string; path?: string }, string][] = [
      [{ tool: 'Bash', command: 'git push --force origin feature' }, 'ask'],
      [{ tool: 'Bash', command: 'git push --force-with-lease origin feature' }, 'allow'],
      [{ tool: 'Bash', command: 'glab mr merge 12' }, 'ask'],
      [{ tool: 'Bash', command: 'npm test' }, 'allow'],
      [{ tool: 'Edit', path: 'db/migrations/0001_init.sql' }, 'ask'],
      [{ tool: 'Write', path: 'api/openapi.yaml' }, 'ask'],
      [{ tool: 'Edit', path: 'src/auth/login.ts' }, 'ask'],
      [{ tool: 'Edit', path: 'package.json' }, 'ask'],
      [{ tool: 'Edit', path: '.gitlab-ci.yml' }, 'ask'],
      [{ tool: 'Edit', path: 'src/app.ts' }, 'allow']
    ]
    for (const [a, expected] of cases) {
      const fromGuard = matchSnapshot(snapshot, { tool: a.tool, command: a.command ?? '', path: a.path ?? '', call: 'x' }).verdict
      assert.equal(fromGuard, expected, JSON.stringify(a))
    }
  })

  test('card_matches_schema', () => {
    const out = judge([intent('merge')], [], at(0), policy())
    const opened = out.events.find((e) => e.type === 'decision.opened')!
    assert.deepEqual(checkCard((opened.payload as { card: unknown }).card), [])
  })
})

describe('Autonomy boundary tests', () => {
  test('a card takes its question and its cost from the intent, and else from the kind and the class', () => {
    const cardOf = (i: Intent) => (judge([i], [], at(0), policy()).events.find((e) => e.type === 'decision.opened')!.payload as { card: DecisionCard }).card
    const worded = cardOf(intent('merge', { card: { question: 'Merge app!1 now?', cost: 'a merge of an MR that is not ready' } }))
    assert.deepEqual([worded.question, worded.cost_if_wrong], ['Merge app!1 now?', 'a merge of an MR that is not ready'])
    assert.deepEqual(checkCard(worded), [])
    const plain = cardOf(intent('merge'))
    assert.deepEqual([plain.question, plain.cost_if_wrong], ['Run merge on https://gitlab.example/g/app/-/merge_requests/1? test', cardOf(intent('merge', { card: {} })).cost_if_wrong])
    assert.notEqual(plain.cost_if_wrong, '')
  })

  test('unknown_intent_kind_waits', () => {
    const out = judge([intent('teleport')], [], at(0), policy())
    assert.equal(out.verdicts[0]!.level, 'wait')
    assert.equal(out.warnings.length, 1)
  })

  test('a question of a run opens no card, because you answer it in the session', () => {
    const events = [runStarted('l1', 'u1', ['fix-ci'], []), envelope('run.needs_input', at(1), [], {
      lease: 'l1', unit: 'u1', url: null, question_id: 'q1', text: 'Push the fix?'
    })]
    assert.deepEqual(judge([], events, at(2), policy()).events, [])
  })

  test('a card that a run asked in the log is not open', () => {
    const card = { id: 'card-1', unit: 'u1', source: 'run', lease: 'l1', question_id: 'msg_1', question: 'Push?', options: ['no', 'yes'], default: 'no' }
    const events = [runStarted('l1', 'u1', ['fix-ci'], []), envelope('decision.opened', at(1), [], { card })]
    assert.deepEqual(openCards(events), [])
  })
})

describe('Autonomy behavior tests', () => {
  test('a card is withdrawn when its intent leaves the plan, but not in a follow-only tick', () => {
    const first = judge([intent('merge')], [], at(0), policy())
    assert.equal(judge([], first.events, at(1), policy(), { planned: false }).events.length, 0)
    assert.ok(judge([], first.events, at(1), policy()).events.some((e) => e.type === 'decision.withdrawn'))
  })

  test('a step of your own gets its class and start level from its autonomy field', () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url}', autonomy: { class: 2, start: 'act' } } })
    assert.equal(judge([intent('my-step')], [], at(0), policy({ steps })).verdicts[0]!.level, 'act_and_report')
    const raised = stepsWith({ 'my-step': { autonomy: { class: 5 } } }, steps)
    assert.equal(judge([intent('my-step')], [], at(0), policy({ steps: raised })).verdicts[0]!.level, 'propose')
  })

  test('a raised intent gets the class of the raise of its step', () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url}', autonomy: { class: 2, start: 'act', raise: { class: 5, where: {} } } } })
    assert.equal(judge([intent('my-step')], [], at(0), policy({ steps })).verdicts[0]!.level, 'act_and_report')
    assert.equal(judge([intent('my-step', { facts: { raised: true } })], [], at(0), policy({ steps })).verdicts[0]!.level, 'propose')
  })

  test('force_push_needs_decision', () => {
    const out = judge([intent('rebase', { facts: { raised: true } })], [], at(0), policy())
    assert.equal(out.verdicts[0]!.level, 'propose')
    assert.equal(openCards(out.events).length, 1)
  })

  test('trust_earned_on_comments', () => {
    const p = policy({ steps: stepsWith({ 'address-comments': { autonomy: { start: 'propose' } } }) })
    const events = outcomes('address-comments', 'gitlab.example/g/app', ['succeeded', 'succeeded', 'succeeded'])
    assert.equal(judge([intent('address-comments')], events, at(10), p).verdicts[0]!.level, 'act_and_report')
    assert.equal(judge([intent('address-comments', { repo: 'gitlab.example/g/other' })], events, at(10), p).verdicts[0]!.level, 'propose')
  })

  test('a call that you allowed becomes an allow rule for 24 hours', () => {
    const allowed = [envelope('guard.allowed', at(0), [], { call: '0123456789abcdef' })]
    const rule = buildSnapshot(allowed, at(10), policy()).rules[1]!
    assert.deepEqual(rule.match, { call: '0123456789abcdef' })
    assert.equal(rule.verdict, 'allow')
    assert.ok(!buildSnapshot(allowed, at(24 * 60 + 1), policy()).rules.some((r) => r.match.call))
  })

  test('an agent that runs the approval command is denied before any allowed call', () => {
    const s = buildSnapshot([envelope('guard.allowed', at(0), [], { call: '0123456789abcdef' })], at(1), policy())
    const first = s.rules[0]!
    assert.equal(first.verdict, 'deny')
    for (const command of ['landing-crew allow 0123456789abcdef', '~/code/landing-crew/bin/landing-crew answer c1 run',
      'bin/landing-crew api allow \'{"call":"0123456789abcdef"}\'']) {
      assert.match(command, new RegExp(first.match.args_pattern!), command)
    }
    assert.doesNotMatch('landing-crew status', new RegExp(first.match.args_pattern!))
  })
})
