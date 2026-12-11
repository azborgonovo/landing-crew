// Gives each intent a verdict, and keeps the decision cards: one for each intent that needs a
// decision before its run starts. A run asks its questions in its own session.
import {
  envelope, intentSkipped, minutes, ms, stableId, toInstant,
  type DecisionAnswered, type DecisionCard, type Envelope, type Instant, type Intent, type Step, type Verdict
} from '../core/index.ts'

export interface AutonomyPolicy {
  steps: Record<string, Step>
  decisionExpiryMin: number
}

function levelOf(intent: Intent, policy: AutonomyPolicy): 'auto' | 'ask' {
  if (intent.facts?.ask) return 'ask'
  return policy.steps[intent.kind]?.autonomy?.start === 'auto' ? 'auto' : 'ask'
}

interface Decisions {
  cards: Map<string, DecisionCard>
  /** The answer or default of each card. The first one wins. */
  outcomes: Map<string, { option: string; at: Instant; by: string }>
  closed: Set<string>
}

export function readDecisions(events: Envelope[]): Decisions {
  const d: Decisions = { cards: new Map(), outcomes: new Map(), closed: new Set() }
  for (const e of events) {
    const p = e.payload as Record<string, unknown>
    switch (e.type) {
      case 'decision.opened': {
        const card = p.card as DecisionCard
        if (card.source === 'intent') d.cards.set(card.id, card)
        break
      }
      case 'decision.answered':
      case 'decision.defaulted': {
        const a = p as unknown as DecisionAnswered
        if (!d.outcomes.has(a.id)) d.outcomes.set(a.id, { option: a.option, at: e.at, by: a.by ?? 'default' })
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
}

/** With `planned: false` the intents are not a full plan, so no card is withdrawn. */
export function judge(intents: Intent[], events: Envelope[], now: Instant, policy: AutonomyPolicy, options: { planned?: boolean } = {}): Judged {
  const d = readDecisions(events)
  const out: Judged = { verdicts: [], events: [] }
  const expiry = toInstant(ms(now) + minutes(policy.decisionExpiryMin))
  const cardOfIntent = new Map([...d.cards.values()].filter((c) => c.intent_id).map((c) => [c.intent_id!, c]))

  for (const intent of intents) {
    const card = cardOfIntent.get(intent.id)
    if (card) {
      let outcome = d.outcomes.get(card.id)
      if (!outcome && ms(now) >= ms(card.expires_at)) {
        out.events.push(envelope('decision.defaulted', now, [], { id: card.id, option: card.default, by: 'default' }, stableId('defaulted', card.id)))
        out.events.push(envelope('notice.requested', now, [], { title: 'Decision took its default', text: `${card.question} → ${card.default}` }, stableId('notice-default', card.id)))
        outcome = { option: card.default, at: now, by: 'default' }
      }
      if (!outcome) {
        out.verdicts.push({ intent_id: intent.id, level: 'ask', decision_id: card.id })
      } else if (outcome.option === 'run') {
        out.verdicts.push({ intent_id: intent.id, level: 'auto', decision_id: card.id })
      } else {
        out.events.push(intentSkipped(intent, `decision ${card.id}: ${outcome.option}`, now))
        out.verdicts.push({ intent_id: intent.id, level: 'wait', decision_id: card.id })
      }
      continue
    }

    if (levelOf(intent, policy) === 'auto') {
      out.verdicts.push({ intent_id: intent.id, level: 'auto' })
      continue
    }
    const id = stableId('card', intent.id)
    const newCard: DecisionCard = {
      id, unit: intent.unit, question: intent.card?.question ?? `Run ${intent.kind} on ${intent.url ?? intent.unit}? ${intent.reason}`.trim(),
      options: ['run', 'skip'], default: 'skip', expires_at: expiry, cost_if_wrong: intent.card?.cost ?? '',
      diff_excerpt: '', precedent: null, url: intent.url, source: 'intent', intent_id: intent.id
    }
    out.events.push(envelope('decision.opened', now, intent.refs, { card: newCard }, stableId('opened', id)))
    out.events.push(envelope('notice.requested', now, intent.refs, { title: 'Decision needed', text: newCard.question }, stableId('notice-card', id)))
    out.verdicts.push({ intent_id: intent.id, level: 'ask', decision_id: id })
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
