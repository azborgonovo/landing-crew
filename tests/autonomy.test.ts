import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { judge, openCards } from '../src/autonomy/index.ts'
import { checkCard, envelope, stableId, type DecisionCard, type Envelope, type Intent } from '../src/core/index.ts'
import { at, policy, runFinished, runStarted, stepsWith } from './helpers.ts'

const intent = (kind: string, over: Partial<Intent> = {}): Intent => ({
  id: stableId('intent', kind, over.repo ?? 'repo', ...(over.signals ?? ['s1'])), kind, unit: 'change:gitlab.example/g/app#1',
  repo: 'gitlab.example/g/app', url: 'https://gitlab.example/g/app/-/merge_requests/1', refs: ['change:gitlab.example/g/app#1'],
  signals: ['s1'], caused_by: null, reason: 'test', ...over
})

const answered = (id: string, option: string, when = at(1)): Envelope =>
  envelope('decision.answered', when, [], { id, option, by: 'you' })

const cardId = (events: Envelope[]): string =>
  (events.find((e) => e.type === 'decision.opened')!.payload as { card: { id: string } }).card.id

describe('Autonomy unit tests', () => {
  test('an auto step starts, and an ask step opens a card', () => {
    const p = policy({ steps: stepsWith({ triage: { autonomy: { start: 'ask' } } }) })
    assert.equal(judge([intent('review')], [], at(0), p).verdicts[0]!.level, 'auto')
    const asked = judge([intent('triage')], [], at(0), p)
    assert.equal(asked.verdicts[0]!.level, 'ask')
    assert.equal(openCards(asked.events).length, 1)
  })

  test('a step with no start asks', () => {
    const steps = stepsWith({ 'my-step': { description: 'A step of my own.', run: '/my-step {url}' } })
    assert.equal(judge([intent('my-step')], [], at(0), policy({ steps })).verdicts[0]!.level, 'ask')
  })

  test('an intent whose askWhen held asks, even on an auto step', () => {
    const out = judge([intent('rebase', { facts: { ask: true } })], [], at(0), policy())
    assert.equal(out.verdicts[0]!.level, 'ask')
    assert.equal(openCards(out.events).length, 1)
  })

  test('clean outcomes never make an ask step start by itself', () => {
    const events = [0, 1, 2, 3, 4, 5].flatMap((i) => [runStarted(`l${i}`, 'u', ['merge'], [], { at: at(i) }), runFinished(`l${i}`, 'succeeded', '', at(i))])
    assert.equal(judge([intent('merge')], events, at(10), policy()).verdicts[0]!.level, 'ask')
  })

  test('a run answer covers only its own card', () => {
    const first = judge([intent('merge')], [], at(0), policy())
    const second = judge([intent('merge', { signals: ['s2'] })], [...first.events, answered(cardId(first.events), 'run')], at(5), policy())
    assert.equal(second.verdicts[0]!.level, 'ask')
    assert.ok(second.events.some((e) => e.type === 'decision.opened'))
  })

  test('expired_card_takes_default', () => {
    const i = intent('merge')
    const first = judge([i], [], at(0), policy())
    const out = judge([i], first.events, at(61), policy())
    const defaulted = out.events.find((e) => e.type === 'decision.defaulted')!
    assert.equal((defaulted.payload as { option: string }).option, 'skip')
    assert.ok(out.events.some((e) => e.type === 'intent.skipped'))
  })

  test('first_answer_wins', () => {
    const i = intent('merge')
    const first = judge([i], [], at(0), policy())
    const id = cardId(first.events)
    const out = judge([i], [...first.events, answered(id, 'run', at(1)), answered(id, 'skip', at(2))], at(3), policy())
    assert.equal(out.verdicts[0]!.level, 'auto')
  })
})

describe('Autonomy contract tests', () => {
  test('card_matches_schema', () => {
    const out = judge([intent('merge')], [], at(0), policy())
    const opened = out.events.find((e) => e.type === 'decision.opened')!
    assert.deepEqual(checkCard((opened.payload as { card: unknown }).card), [])
  })
})

describe('Autonomy boundary tests', () => {
  test('a card takes its question and its cost from the intent, and else a question from the kind and no cost', () => {
    const cardOf = (i: Intent) => (judge([i], [], at(0), policy()).events.find((e) => e.type === 'decision.opened')!.payload as { card: DecisionCard }).card
    const worded = cardOf(intent('merge', { card: { question: 'Merge app!1 now?', cost: 'a merge of an MR that is not ready' } }))
    assert.deepEqual([worded.question, worded.cost_if_wrong], ['Merge app!1 now?', 'a merge of an MR that is not ready'])
    assert.deepEqual(checkCard(worded), [])
    const plain = cardOf(intent('merge'))
    assert.deepEqual([plain.question, plain.cost_if_wrong], ['Run merge on https://gitlab.example/g/app/-/merge_requests/1? test', ''])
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

  test('the lifecycle steps ask by default, and the delivery steps start by themselves', () => {
    const level = (kind: string) => judge([intent(kind)], [], at(0), policy()).verdicts[0]!.level
    for (const kind of ['release', 'announce', 'close', 'open-regression']) assert.equal(level(kind), 'ask', kind)
    for (const kind of ['review', 'rebase', 'fix-ci', 'address-comments', 'triage', 'verify']) assert.equal(level(kind), 'auto', kind)
  })
})
