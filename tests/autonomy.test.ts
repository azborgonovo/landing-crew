import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildSnapshot, judge, judgeAction, openCards, trustKey, trustLedger } from '../src/autonomy/index.ts'
import { checkCard, envelope, stableId, type Envelope, type Intent } from '../src/core/index.ts'
import { matchSnapshot } from '../plugin/src/match.ts'
import { at, policy, runFinished, runStarted } from './helpers.ts'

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
    const p = policy({ startLevels: { merge: 'act', release: 'act', announce: 'act' } })
    const events = outcomes('merge', 'gitlab.example/g/app', ['succeeded', 'succeeded', 'succeeded', 'succeeded'])
    for (const kind of ['merge', 'release', 'announce']) {
      assert.equal(judge([intent(kind)], events, at(10), p).verdicts[0]!.level, 'propose', kind)
    }
  })

  test('promotion_after_clean_outcomes', () => {
    const p = policy({ startLevels: { 'address-comments': 'propose' } })
    const ledger = trustLedger(outcomes('address-comments', 'repo-a', ['succeeded', 'succeeded', 'succeeded']), p)
    assert.equal(ledger.get(trustKey('address-comments', 'repo-a', p.skills['address-comments']!)), 'act_and_report')
    assert.equal(ledger.get(trustKey('address-comments', 'repo-b', p.skills['address-comments']!)), undefined)
  })

  test('demotion_after_one_bad_outcome', () => {
    const p = policy()
    const ledger = trustLedger([...outcomes('address-comments', 'r', ['failed']), ...outcomes('fix-ci', 'r', ['failed'])], p)
    assert.equal(ledger.get(trustKey('address-comments', 'r', p.skills['address-comments']!)), 'propose')
    assert.equal(ledger.get(trustKey('fix-ci', 'r', p.skills['fix-ci']!)), 'act_and_report')
  })

  test('precedent_expires_after_90_days', () => {
    const p = policy({ startLevels: {} })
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

  test('snapshot_agrees_with_judge', () => {
    const p = policy()
    const actions = [
      { tool: 'Bash', command: 'git push --force origin feature' },
      { tool: 'Bash', command: 'git push --force-with-lease origin feature' },
      { tool: 'Bash', command: 'glab mr merge 12' },
      { tool: 'Bash', command: 'npm test' },
      { tool: 'Edit', path: 'db/migrations/0001_init.sql' },
      { tool: 'Write', path: 'api/openapi.yaml' },
      { tool: 'Edit', path: 'src/auth/login.ts' },
      { tool: 'Edit', path: 'package.json' },
      { tool: 'Edit', path: '.gitlab-ci.yml' },
      { tool: 'Edit', path: 'src/app.ts' }
    ]
    for (const a of actions) {
      const fromGuard = matchSnapshot(snapshot, { tool: a.tool, command: a.command ?? '', path: a.path ?? '', call: 'x' }).verdict
      assert.equal(fromGuard, judgeAction(a, p), JSON.stringify(a))
    }
  })

  test('card_matches_schema', () => {
    const lease = 'l1'
    const events = [runStarted(lease, 'u1', ['fix-ci'], []), envelope('run.needs_input', at(1), [], {
      lease, unit: 'u1', url: 'https://x', question_id: 'msg_1', text: 'Force-push?',
      question: { question: 'Force-push the branch?', options: ['no', 'yes'], default: 'no', context: { diff: 'a\nb' } }
    })]
    const out = judge([], events, at(2), policy())
    const opened = out.events.find((e) => e.type === 'decision.opened')!
    assert.deepEqual(checkCard((opened.payload as { card: unknown }).card), [])
  })
})

describe('Autonomy boundary tests', () => {
  test('unknown_intent_kind_waits', () => {
    const out = judge([intent('teleport')], [], at(0), policy())
    assert.equal(out.verdicts[0]!.level, 'wait')
    assert.equal(out.warnings.length, 1)
  })

  test('question_with_one_option_rejected', () => {
    const events = [runStarted('l1', 'u1', ['fix-ci'], []), envelope('run.needs_input', at(1), [], {
      lease: 'l1', unit: 'u1', url: null, question_id: 'msg_1', text: 'Ok?', question: { question: 'Ok?', options: ['yes'], default: 'yes' }
    })]
    assert.deepEqual(judge([], events, at(2), policy()).events, [])
  })
})

describe('Autonomy behavior tests', () => {
  test('a card is withdrawn when its intent leaves the plan, but not in a follow-only tick', () => {
    const first = judge([intent('merge')], [], at(0), policy())
    assert.equal(judge([], first.events, at(1), policy(), { planned: false }).events.length, 0)
    assert.ok(judge([], first.events, at(1), policy()).events.some((e) => e.type === 'decision.withdrawn'))
  })

  test('force_push_needs_decision', () => {
    const out = judge([intent('rebase', { facts: { shared_branch: true } })], [], at(0), policy())
    assert.equal(out.verdicts[0]!.level, 'propose')
    assert.equal(openCards(out.events).length, 1)
  })

  test('trust_earned_on_comments', () => {
    const p = policy({ startLevels: { 'address-comments': 'propose' } })
    const events = outcomes('address-comments', 'gitlab.example/g/app', ['succeeded', 'succeeded', 'succeeded'])
    assert.equal(judge([intent('address-comments')], events, at(10), p).verdicts[0]!.level, 'act_and_report')
    assert.equal(judge([intent('address-comments', { repo: 'gitlab.example/g/other' })], events, at(10), p).verdicts[0]!.level, 'propose')
  })

  test('an approved guard question becomes an allow rule for that call', () => {
    const events = [runStarted('l1', 'u1', ['fix-ci'], []), envelope('run.needs_input', at(1), [], {
      lease: 'l1', unit: 'u1', url: null, question_id: 'msg_1', text: 'guard-call: 0123456789abcdef',
      question: { question: 'Edit the migration?', options: ['decline', 'approve'], default: 'decline', context: { guard_call: '0123456789abcdef' } }
    })]
    const opened = judge([], events, at(2), policy()).events
    const id = (opened.find((e) => e.type === 'decision.opened')!.payload as { card: { id: string } }).card.id
    const snapshot = buildSnapshot([...events, ...opened, answered(id, 'approve', at(3))], at(4), policy())
    assert.deepEqual(snapshot.rules[0]!.match, { call: '0123456789abcdef' })
    assert.equal(snapshot.rules[0]!.verdict, 'allow')
  })
})
