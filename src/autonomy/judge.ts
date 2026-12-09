// Gives each intent a verdict, and keeps the decision cards: one for each intent that needs a
// decision before its run starts. A run asks its questions in its own session.
import {
  envelope, minutes, ms, stableId, toInstant,
  type DecisionAnswered, type DecisionCard, type Envelope, type Instant, type Intent, type Verdict
} from '../core/index.ts'
import { classOf, findPrecedent, startLevel, trustKey, trustLedger, type AutonomyPolicy } from './policy.ts'

const COST: Record<number, string> = {
  1: 'a local change that is easy to undo',
  2: 'a push to the MR branch, which a later push can fix',
  3: 'public text that other people read',
  4: 'rewritten shared history or a change to a risky file',
  5: 'a merge into the target branch',
  6: 'a change in production',
  7: 'a message to people'
}

interface Decisions {
  cards: Map<string, DecisionCard>
  /** The answer or default of each card. The first one wins. */
  outcomes: Map<string, { option: string; at: Instant; by: string }>
  closed: Set<string>
  answers: { kind: string; repo: string | null; option: string; at: Instant; decision: string }[]
  intentOf: Map<string, { kind: string; repo: string | null }>
}

export function readDecisions(events: Envelope[]): Decisions {
  const d: Decisions = {
    cards: new Map(), outcomes: new Map(), closed: new Set(), answers: [], intentOf: new Map()
  }
  for (const e of events) {
    const p = e.payload as Record<string, unknown>
    switch (e.type) {
      case 'decision.opened': {
        const card = p.card as DecisionCard & { kind?: string; repo?: string | null }
        if (card.source !== 'intent') break
        d.cards.set(card.id, card)
        if (card.intent_id) d.intentOf.set(card.id, { kind: String(p.kind), repo: (p.repo as string | null) ?? null })
        break
      }
      case 'decision.answered':
      case 'decision.defaulted': {
        const a = p as unknown as DecisionAnswered
        if (d.outcomes.has(a.id)) break
        d.outcomes.set(a.id, { option: a.option, at: e.at, by: a.by ?? 'default' })
        const intent = d.intentOf.get(a.id)
        if (intent && e.type === 'decision.answered') d.answers.push({ ...intent, option: a.option, at: e.at, decision: a.id })
        break
      }
      case 'decision.withdrawn': d.closed.add(String(p.id)); break
    }
  }
  return d
}

/** A card is open until it has an answer, a default, or its intent leaves the plan. */
export function openCards(events: Envelope[]): DecisionCard[] {
  const d = readDecisions(events)
  return [...d.cards.values()].filter((c) => !d.outcomes.has(c.id) && !d.closed.has(c.id))
}

export interface Judged {
  verdicts: Verdict[]
  events: Envelope[]
  warnings: string[]
}

/** With `planned: false` the intents are not a full plan, so no card is withdrawn. */
export function judge(intents: Intent[], events: Envelope[], now: Instant, policy: AutonomyPolicy, options: { planned?: boolean } = {}): Judged {
  const d = readDecisions(events)
  const ledger = trustLedger(events, policy)
  const out: Judged = { verdicts: [], events: [], warnings: [] }
  const expiry = toInstant(ms(now) + minutes(policy.decisionExpiryMin))
  const cardOfIntent = new Map([...d.cards.values()].filter((c) => c.intent_id).map((c) => [c.intent_id!, c]))

  const skip = (intent: Intent, reason: string) =>
    out.events.push(envelope('intent.skipped', now, intent.refs,
      { unit: intent.unit, kind: intent.kind, signals: intent.signals, reason }, stableId('skipped', intent.id)))

  for (const intent of intents) {
    if (intent.kind === 'wait') {
      out.verdicts.push({ intent_id: intent.id, level: 'wait' })
      continue
    }
    const cls = classOf(intent, policy)
    if (cls === undefined) {
      out.warnings.push(`No class for the intent kind ${intent.kind}, so it waits`)
      out.verdicts.push({ intent_id: intent.id, level: 'wait' })
      continue
    }
    const card = cardOfIntent.get(intent.id)
    if (card) {
      let outcome = d.outcomes.get(card.id)
      if (!outcome && ms(now) >= ms(card.expires_at)) {
        out.events.push(envelope('decision.defaulted', now, [], { id: card.id, option: card.default, by: 'default' }, stableId('defaulted', card.id)))
        out.events.push(envelope('notice.requested', now, [], { title: 'Decision took its default', text: `${card.question} → ${card.default}` }, stableId('notice-default', card.id)))
        outcome = { option: card.default, at: now, by: 'default' }
      }
      if (!outcome) {
        out.verdicts.push({ intent_id: intent.id, level: 'propose', decision_id: card.id })
      } else if (outcome.option === 'run') {
        out.verdicts.push({ intent_id: intent.id, level: 'act_and_report', decision_id: card.id })
      } else {
        skip(intent, `decision ${card.id}: ${outcome.option}`)
        out.verdicts.push({ intent_id: intent.id, level: 'wait', decision_id: card.id })
      }
      continue
    }

    const skill = policy.skills[intent.kind] ?? ''
    let level = ledger.get(trustKey(intent.kind, intent.repo, skill)) ?? startLevel(intent.kind, cls, policy)
    if (cls >= 5) level = 'propose'
    const precedent = level === 'propose' ? findPrecedent(intent.kind, intent.repo, cls, d.answers, now, policy) : null
    if (precedent) {
      out.verdicts.push({ intent_id: intent.id, level: 'act_and_report', decision_id: precedent.decision })
      continue
    }
    if (level !== 'propose') {
      out.verdicts.push({ intent_id: intent.id, level })
      continue
    }
    const id = stableId('card', intent.id)
    const newCard: DecisionCard = {
      id, unit: intent.unit, question: `Run ${intent.kind} on ${intent.url ?? intent.unit}? ${intent.reason}`.trim(),
      options: ['run', 'skip'], default: 'skip', expires_at: expiry, cost_if_wrong: COST[cls] ?? '',
      diff_excerpt: '', precedent: null, url: intent.url, source: 'intent', intent_id: intent.id
    }
    out.events.push(envelope('decision.opened', now, intent.refs, { card: newCard, kind: intent.kind, repo: intent.repo }, stableId('opened', id)))
    out.events.push(envelope('notice.requested', now, intent.refs, { title: 'Decision needed', text: newCard.question }, stableId('notice-card', id)))
    out.verdicts.push({ intent_id: intent.id, level: 'propose', decision_id: id })
  }

  // A card whose intent is no longer planned has nothing left to decide.
  const planned = new Set(intents.map((i) => i.id))
  for (const card of options.planned === false ? [] : d.cards.values()) {
    if (!planned.has(card.intent_id!) && !d.outcomes.has(card.id) && !d.closed.has(card.id)) {
      out.events.push(envelope('decision.withdrawn', now, [], { id: card.id }, stableId('withdrawn', card.id)))
    }
  }

  return out
}
