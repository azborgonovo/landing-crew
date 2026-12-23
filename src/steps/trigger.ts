// The signal trigger of a step and its modifiers. A step folds its pending signals on one target
// into one intent, or, with no run, records them as skipped.
import { envelope, isObject, minutes, ms, notice, stableId, type Envelope, type Instant, type Intent, type SignalTrigger, type StateTrigger, type Step, type StepMoment } from '../core/index.ts'
import {
  isUsed, latest, makeIntent, pastGoal, skipEvent, stateEntries,
  type Change, type DeliveryConfig, type Model, type Run, type Seen, type Triggers, type Unit, type UnitState
} from '../delivery/index.ts'
import { holds, valueAt, type Context } from './match.ts'
import { asText, fillTemplate, templatePaths } from './template.ts'

/** A step with a run or a class plans intents. Any other step only records and shows its signals. */
export const plansIntents = (step: Step): boolean => step.run !== undefined || step.autonomy?.start !== undefined

/** True when the step notifies you at the moment. */
export const notifies = (step: Step, moment: StepMoment): boolean => step.show?.notify?.includes(moment) ?? false

export const signalTrigger = (step: Step): SignalTrigger | null =>
  step.on && 'signal' in step.on ? step.on : null

export const stateTrigger = (step: Step): StateTrigger | null =>
  step.on && 'state' in step.on ? step.on : null

/** The signal kinds that the enabled steps trigger on. */
export const stepSignalKinds = (steps: Record<string, Step>): string[] => [...new Set(Object.values(steps)
  .filter((step) => isObject(step) && step.enabled !== false)
  .flatMap((step) => [signalTrigger(step)?.signal ?? []].flat()))]

interface Target {
  kind: NonNullable<Step['target']>
  change: Change | null
  /** The ref that the runs on the target hold. The unit target has none: every run of the unit counts. */
  ref: string | null
  signals: Seen[]
}

function targetsOf(u: Unit): Target[] {
  const targets: Target[] = [...u.changes.values()].map((c) =>
    ({ kind: 'change', change: c, ref: c.info.ref, signals: u.signals.filter((s) => s.change === c.info.ref) }))
  if (u.item) targets.push({ kind: 'item', change: null, ref: u.item.ref, signals: u.signals.filter((s) => s.change === null) })
  targets.push({ kind: 'unit', change: null, ref: null, signals: u.signals })
  return targets
}

/** The pending signals of a step on a target, and whether the step skips them. */
interface Triggered {
  signals: Seen[]
  skip: boolean
}

const onSignal = (path: string): boolean => path.startsWith('signal.')

/** The pending signals of a step on a target, after its modifiers and its conditions. */
function triggered(id: string, step: Step, on: SignalTrigger, u: Unit, st: UnitState, t: Target, model: Model): Triggered {
  const kinds = [on.signal].flat()
  let list = t.signals.filter((s) => kinds.includes(s.signal.kind))
  if (on.latest) list = list.length ? [latest(list)!] : []
  if (on.freshSinceRun) {
    const runs = u.runs.filter((r) => t.ref === null || r.refs.includes(t.ref))
    // A run on the change itself can push, so a signal from before that push is out of date even when the run deferred it.
    const waits = (r: Run, s: Seen) => r.deferred.includes(s.signal.id) && r.url !== t.change?.info.url
    list = list.filter((s) => runs.every((r) => ms(s.received) > ms(r.at) || waits(r, s)))
  }
  const where = step.where ?? {}
  const allowsCaused = Object.hasOwn(where, 'signal.caused')
  const ctx = (s: Seen): Context => ({ seen: s, unit: u, state: st, change: t.change })
  const pending = (l: Seen[]) => l.filter((s) => (allowsCaused || !s.causedBy) && !s.baseline && !isUsed(model, id, s.signal.id))
  if (!on.latestDecides) return { signals: pending(list.filter((s) => holds(where, ctx(s)))), skip: false }
  list = pending(list)
  const last = latest(list)
  if (!last) return { signals: [], skip: false }
  // The conditions on the target and the unit gate the step. Only those on the signal decide a skip.
  const split = (keep: (path: string) => boolean) => Object.fromEntries(Object.entries(where).filter(([path]) => keep(path)))
  if (!holds(split((p) => !onSignal(p)), ctx(last))) return { signals: [], skip: false }
  return { signals: list, skip: !holds(split(onSignal), ctx(last)) }
}

const valuesOf = (template: string, ctx: Context): Record<string, string> =>
  Object.fromEntries(templatePaths(template).map((path) => [path, asText(valueAt(path, ctx))]))

/**
 * The state trigger of a step on a unit: the evidence ids of the entries that fire it, `wait` while
 * its delay runs, or null.
 */
function fromState(id: string, step: Step, on: StateTrigger, u: Unit, st: UnitState, model: Model, now: Instant,
  delivery: DeliveryConfig): string[] | 'wait' | null {
  if (u.role === 'signal' || st.state !== on.state || pastGoal(u, st, delivery)) return null
  if ((step.target ?? 'unit') === 'item' && !u.item) return null
  if (!holds(step.where ?? {}, { seen: null, unit: u, state: st, change: null })) return null
  const found = stateEntries(u, st)
  // A state that no signal proves fires once for each unit.
  const entries = found.length ? found : [{ ids: [`${u.id}:${id}`], baseline: false }]
  const retry = u.retriedAt && (!st.since || ms(u.retriedAt) >= ms(st.since)) ? `${u.id}:retry@${u.retriedAt}` : null
  const ids = retry !== null && !isUsed(model, id, retry)
    ? [...entries.flatMap((e) => e.ids), retry]
    : entries.filter((e) => !e.baseline && e.ids.some((i) => !isUsed(model, id, i))).flatMap((e) => e.ids)
  if (!ids.length) return null
  if (on.for && st.since && ms(now) - ms(st.since) < minutes(on.for)) return 'wait'
  return ids
}

/**
 * The signal triggers of the enabled steps, and then their state triggers. Each target takes its
 * steps in the order of the configuration.
 */
export function stepTriggers(steps: Record<string, Step>, delivery: DeliveryConfig): Triggers {
  const onSignal = Object.entries(steps).filter(([, step]) => step.enabled !== false && signalTrigger(step))
  const onState = Object.entries(steps).filter(([, step]) => step.enabled !== false && stateTrigger(step))
  return (u, st, model, now) => {
    const out: { intents: Intent[]; events: Envelope[]; wait?: boolean } = { intents: [], events: [] }
    for (const t of targetsOf(u)) {
      const found = onSignal
        .filter(([, step]) => (step.target ?? 'unit') === t.kind)
        .map(([id, step]) => ({ id, step, ...triggered(id, step, signalTrigger(step)!, u, st, t, model) }))
      const planning = new Set(found.filter((f) => f.signals.length && !f.skip && plansIntents(f.step)).map((f) => f.id))
      for (const f of found) {
        if (!f.signals.length || signalTrigger(f.step)!.supersededBy?.some((id) => planning.has(id))) continue
        const ids = f.signals.map((s) => s.signal.id)
        if (f.skip) out.events.push(skipEvent(u, ids, `${f.id}: the latest signal does not meet the conditions`, now, f.id, delivery))
        else {
          const ctx: Context = { seen: latest(f.signals)!, unit: u, state: st, change: t.change }
          planStep(f.id, f.step, ids, ctx, ctx.seen!.causedBy ?? null, model, now, delivery, out)
        }
      }
    }
    for (const [id, step] of onState) {
      const fired = fromState(id, step, stateTrigger(step)!, u, st, model, now, delivery)
      if (fired === 'wait') out.wait = true
      else if (fired) planStep(id, step, fired, { seen: null, unit: u, state: st, change: null }, null, model, now, delivery, out)
    }
    return out
  }
}

function planStep(id: string, step: Step, ids: string[], ctx: Context, causedBy: string | null, model: Model, now: Instant,
  delivery: DeliveryConfig, out: { intents: Intent[]; events: Envelope[] }): void {
  const askWhen = step.autonomy?.askWhen
  const facts = askWhen && holds(askWhen, ctx) ? { ask: true } : undefined
  const intent = makeIntent(id, ctx.unit, ctx.change, ids, '', facts, causedBy)
  const filled = (template: string) => fillTemplate(template, { ...valuesOf(template, ctx), url: intent.url ?? '' })
  const reason = filled(step.show?.text ?? step.description ?? id)
  if (!plansIntents(step)) {
    out.events.push(skipEvent(ctx.unit, intent.signals, reason, now, id, delivery))
    if (notifies(step, 'planned')) {
      out.events.push(notice(now, `Claude skipped ${id}`, `${intent.url ?? ctx.unit.id}: ${reason}`, ctx.change ? [ctx.change.info.ref] : intent.refs))
    }
    return
  }
  intent.reason = reason
  if (step.show?.label) intent.label = filled(step.show.label)
  const card = step.show?.card
  if (card?.question || card?.cost) {
    intent.card = { ...(card.question ? { question: filled(card.question) } : {}), ...(card.cost ? { cost: filled(card.cost) } : {}) }
  }
  const once = stableId('notice-planned', intent.id)
  if (notifies(step, 'planned') && !model.notices.has(once)) {
    out.events.push(envelope('notice.requested', now, intent.refs, { title: `Claude plans ${id}`, text: `${intent.url ?? ctx.unit.id}: ${reason}` }, once))
  }
  const vars = valuesOf(step.run ?? '', ctx)
  if (Object.keys(vars).length) intent.vars = vars
  out.intents.push(intent)
}
