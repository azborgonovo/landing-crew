// Computes the state of each unit from evidence, compares it with the unit's goal, and plans the
// intents that the triggers of the caller give. A pure function of the events and the time.
import { envelope, maxTime, minutes, ms, notice, stableId, utcDay, type Envelope, type Instant, type Intent, type UnitView } from '../core/index.ts'
import { type Change, type DeliveryConfig, type Model, type Run, type Seen, type Unit } from './model.ts'

export const STATES = [
  'NEW', 'DEFINED', 'DECIDED', 'IN_REVIEW', 'MERGED', 'DEPLOYED', 'VERIFYING', 'VERIFIED', 'RELEASED', 'ANNOUNCED', 'CLOSED'
]
const rank = (state: string): number => STATES.indexOf(state)

/** The evidence that a run can provide to the state machine. */
export const EVIDENCE = ['verified', 'released', 'announced']

/** For a verify run with no `traffic` fact: evidence that says production had no traffic on the change keeps the unit in VERIFYING. */
const NO_TRAFFIC = /no traffic|traffic:\s*none/i

const noTraffic = (r: Run): boolean =>
  r.facts?.traffic !== undefined ? r.facts.traffic === 'none' : NO_TRAFFIC.test(r.evidence)

export interface UnitState {
  state: string
  mark: string | null
  /** When the unit reached its state, when the evidence gives it. */
  since: Instant | null
}

export const latest = (list: Seen[]): Seen | undefined =>
  list.reduce<Seen | undefined>((a, b) => (!a || ms(b.received) >= ms(a.received) ? b : a), undefined)

const liveChanges = (u: Unit): Change[] => [...u.changes.values()].filter((c) => !c.closed)

/** The deploy time that the adapter reports, so the verify delay counts from the deploy itself. */
const deployedAt = (c: Change): Instant | null => maxTime(c.deploys.map((d) => d.signal.at))

function forwardState(u: Unit, now: Instant, config: DeliveryConfig): UnitState {
  const gives = (r: Run, evidence: string) => r.kinds.some((k) => config.provides[k]?.includes(evidence))
  if (u.role === 'reviewer') {
    const open = [...u.changes.values()].some((c) => c.open)
    return { state: open ? 'IN_REVIEW' : 'CLOSED', mark: null, since: null }
  }
  const changes = [...u.changes.values()]
  const live = liveChanges(u)
  if (changes.length > 0 && live.length === 0) return { state: 'ABANDONED', mark: null, since: null }
  if (live.length === 0) return { state: u.item && u.item.criteria > 0 ? 'DEFINED' : 'NEW', mark: null, since: null }
  if (live.some((c) => !c.merged)) return { state: 'IN_REVIEW', mark: null, since: null }
  if (live.some((c) => c.deploys.length === 0)) {
    const mark = live.some((c) => c.deployUnavailable) ? 'no production deploy' : null
    return { state: 'MERGED', mark, since: maxTime(live.map((c) => c.merged!.at)) }
  }
  const deployed = maxTime(live.map((c) => deployedAt(c)!))!
  // A retry forgets the verify runs before it, so a failed or stopped one no longer marks the unit.
  const from = maxTime([deployed, u.retriedAt].filter((t): t is Instant => !!t))!
  const verify = u.runs.filter((r) => gives(r, 'verified') && ms(r.at) >= ms(from)).at(-1)
  if (!verify) return { state: 'DEPLOYED', mark: null, since: deployed }
  if (verify.outcome === null) return { state: 'VERIFYING', mark: null, since: verify.at }
  if (verify.outcome !== 'succeeded') return { state: 'DEPLOYED', mark: 'verify failed', since: deployed }
  if (noTraffic(verify)) return { state: 'VERIFYING', mark: 'no traffic yet', since: verify.finishedAt }
  const verified = verify.finishedAt!

  let released: Instant | null = verified
  if (config.flags) {
    const flag = latest(u.flags)
    released = flag && flag.signal.data?.state === 'on' ? maxTime([flag.received, verified]) : null
  }
  const releaseRun = u.runs.filter((r) => gives(r, 'released') && r.outcome === 'succeeded').at(-1)
  if (!released && releaseRun) released = maxTime([releaseRun.finishedAt!, verified])
  if (!released) return { state: 'VERIFIED', mark: null, since: verified }

  let announced: Instant | null = null
  if (u.announced) announced = u.announced.received
  else if (!config.enabledKinds.some((k) => config.provides[k]?.includes('announced'))) announced = released
  else if (u.runs.some((r) => gives(r, 'announced') && r.outcome === 'succeeded')) {
    announced = u.runs.filter((r) => gives(r, 'announced')).at(-1)!.finishedAt
  }
  if (!announced) return { state: 'RELEASED', mark: null, since: released }
  if (ms(now) - ms(released) < minutes(config.watchWindowMin)) return { state: 'ANNOUNCED', mark: null, since: announced }
  return { state: 'CLOSED', mark: null, since: new Date(ms(released) + minutes(config.watchWindowMin)).toISOString() }
}

export function unitState(u: Unit, now: Instant, config: DeliveryConfig): UnitState {
  const forward = forwardState(u, now, config)
  const revert = [...u.changes.values()].map((c) => c.reverted).find(Boolean)
  const regression = latest(u.regressions)
  if (!regression && !revert) return forward
  const closedBefore = forward.state === 'CLOSED' || u.lastState?.state === 'CLOSED'
  const mark = closedBefore ? 'regressed after close' : revert ? 'reverted' : 'regressed'
  return { state: 'REGRESSED', mark, since: (regression ?? revert)!.received }
}

export interface Planned {
  intents: Intent[]
  events: Envelope[]
  /** The next intent kind of each unit, or `wait`, for the unit view. */
  next: Map<string, string>
  /** The label of the next intent of each unit, or its kind. */
  labels: Map<string, string>
  states: Map<string, UnitState>
}

/**
 * The intents and events of the steps on one unit. The caller of the planner gives them. `wait` is
 * true when a step waits for the delay of its state trigger.
 */
export type Triggers = (u: Unit, st: UnitState, model: Model, now: Instant) => { intents: Intent[]; events: Envelope[]; wait?: boolean }

/** Every state that a unit with a lifecycle can have. */
export const UNIT_STATES = [...STATES, 'REGRESSED', 'ABANDONED']

/** The evidence of one entry into a state: the ids of its signals, and whether one of them is a baseline. */
export interface Entry {
  ids: string[]
  baseline: boolean
}

/**
 * The entries into the state of the unit that signals prove. The production deploys of the live
 * changes make one entry into DEPLOYED. Each regression and each revert is an entry into REGRESSED.
 * Any other state has no signal evidence.
 */
export function stateEntries(u: Unit, st: UnitState): Entry[] {
  const entry = (list: Seen[]): Entry => ({ ids: list.map((s) => s.signal.id), baseline: list.some((s) => s.baseline) })
  if (st.state === 'DEPLOYED') return [entry(liveChanges(u).flatMap((c) => c.deploys))]
  if (st.state === 'REGRESSED') {
    return [...u.regressions, ...[...u.changes.values()].flatMap((c) => (c.reverted ? [c.reverted] : []))].map((s) => entry([s]))
  }
  return []
}

/** True for a state from the goal of the unit up to CLOSED: the unit stops at its goal. */
export function pastGoal(u: Unit, st: UnitState, config: DeliveryConfig): boolean {
  return rank(st.state) >= rank(goalFor(u, config)) && st.state !== 'CLOSED'
}

/** True when the unit waits for evidence from outside, on its way to its goal. */
function waits(u: Unit, st: UnitState, config: DeliveryConfig): boolean {
  if (rank(st.state) < 0 || pastGoal(u, st, config)) return false
  if (st.state === 'MERGED') return !liveChanges(u).some((c) => c.deployUnavailable)
  return ['VERIFYING', 'VERIFIED', 'RELEASED'].includes(st.state)
}


export function goalFor(u: Unit, config: DeliveryConfig): string {
  return u.role === 'reviewer' ? 'CLOSED' : config.goal
}

/** An intent on a change of the unit, or on the whole unit when `c` is null. */
export function makeIntent(kind: string, u: Unit, c: Change | null, signals: string[], reason: string,
  facts?: Record<string, boolean>, causedBy: string | null = null): Intent {
  const refs = c ? [c.info.ref, `branch:${c.info.repo}@${c.info.branch}`] : u.role === 'signal' ? [u.id] : unitRefs(u)
  return {
    id: stableId('intent', kind, u.id, ...signals),
    kind,
    unit: u.id,
    repo: c?.info.repo ?? [...u.changes.values()][0]?.info.repo ?? null,
    url: c?.info.url ?? u.item?.url ?? [...u.changes.values()][0]?.info.url ?? null,
    refs,
    signals,
    caused_by: causedBy,
    reason,
    ...(facts ? { facts } : {})
  }
}

/** The state and the goal of a unit with the role `signal`, which has no lifecycle. */
export const NO_STATE: UnitState = { state: 'NONE', mark: null, since: null }

/** The states and the notifications of each unit, with the intents of `triggers`. */
export function planWithModel(model: Model, now: Instant, config: DeliveryConfig, triggers: Triggers): Planned {
  const out: Planned = { intents: [], events: [], next: new Map(), labels: new Map(), states: new Map() }
  const first = (u: Unit, i: Intent | undefined) => {
    if (!i) return
    out.next.set(u.id, i.kind)
    out.labels.set(u.id, i.label ?? i.kind)
  }
  const stuck: Unit[] = []
  for (const u of model.units.values()) {
    if (u.role === 'signal') {
      if (u.paused) continue
      const t = triggers(u, NO_STATE, model, now)
      out.intents.push(...t.intents)
      out.events.push(...t.events)
      first(u, t.intents[0])
      continue
    }
    const st = unitState(u, now, config)
    out.states.set(u.id, st)
    if (u.lastState?.state !== st.state) {
      out.events.push(envelope('unit.state_changed', now, unitRefs(u),
        { unit: u.id, from: u.lastState?.state ?? null, to: st.state, mark: st.mark },
        stableId('state', u.id, st.state, now)))
      const fresh = liveChanges(u).flatMap((c) => c.deploys).every((d) => !d.baseline)
      if (st.state === 'DEPLOYED' && goalFor(u, config) === 'DEPLOYED' && fresh) {
        out.events.push(notice(now, 'Change in production', urls(u).join(', '), unitRefs(u)))
      }
      if (st.state === 'REGRESSED') out.events.push(notice(now, `Unit ${st.mark}`, urls(u).join(', ') || u.id, unitRefs(u)))
    }
    if (u.paused) continue
    const before = out.intents.length
    const t = triggers(u, st, model, now)
    out.intents.push(...t.intents)
    out.events.push(...t.events)
    first(u, out.intents.slice(before)[0])
    if (!out.next.has(u.id) && (t.wait || waits(u, st, config))) out.next.set(u.id, 'wait')
    if (st.state === 'MERGED' && u.role === 'author' && !liveChanges(u).some((c) => c.deployUnavailable)
      && ms(now) - ms(st.since!) >= minutes(config.deployStuckMin)) stuck.push(u)
  }
  const day = utcDay(now)
  if (stuck.length && !model.digestDays.has(day)) {
    const list = stuck.flatMap(urls)
    out.events.push(envelope('unit.stuck_digest', now, [], { day, units: stuck.map((u) => u.id) }, stableId('digest', day)))
    out.events.push(notice(now, `${stuck.length} merged units not in production`, list.join(', ')))
  }
  return out
}

/** The event of the signals that a step used with no run. */
export const skipEvent = (u: Unit, signals: string[], reason: string, now: Instant, step: string, config: DeliveryConfig): Envelope =>
  envelope('unit.trigger_skipped', now, [], { unit: u.id, signals, reason, step },
    // A default step keeps the id that the logs of earlier versions hold, without its step.
    config.ownSteps.includes(step) ? stableId('skip', u.id, step, ...signals) : stableId('skip', u.id, ...signals))

export const unitRefs = (u: Unit): string[] => [...u.changes.keys(), ...(u.item ? [u.item.ref] : [])]
const urls = (u: Unit): string[] => [...u.changes.values()].map((c) => c.info.url)

/**
 * The unit projection that the Engine API serves, from the model and the plan made of it. Units at
 * their goal drop out after two weeks.
 */
export function projectUnits(model: Model, now: Instant, config: DeliveryConfig, planned: Planned): UnitView[] {
  const views: UnitView[] = []
  for (const u of model.units.values()) {
    const st = planned.states.get(u.id) ?? NO_STATE
    const goal = u.role === 'signal' ? NO_STATE.state : goalFor(u, config)
    const done = rank(st.state) >= rank(goal) || st.state === 'ABANDONED'
    if (done && ms(now) - ms(u.lastActivity) > minutes(14 * 1440)) continue
    const blocked = model.blockedUnits.get(u.id)
    const stuckMerged = st.state === 'MERGED' && !st.mark && st.since && ms(now) - ms(st.since) >= minutes(config.deployStuckMin)
    views.push({
      id: u.id,
      role: u.role,
      title: u.item?.title || [...u.changes.values()][0]?.info.title || u.id,
      state: st.state,
      goal,
      refs: u.role === 'signal' ? [u.id] : unitRefs(u),
      urls: [...urls(u), ...(u.item?.url ? [u.item.url] : [])],
      item_url: u.item?.url || null,
      next_intent: planned.next.get(u.id) ?? null,
      label: planned.labels.get(u.id) ?? null,
      stuck_since: stuckMerged || st.state === 'REGRESSED' ? st.since : null,
      blocked: blocked ? { reason: blocked.reason, since: blocked.since } : null,
      paused: u.paused,
      mark: st.mark
    })
  }
  return views
}
