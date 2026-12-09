// Computes the state of each unit from evidence, compares it with the unit's goal, and returns
// the next intents. A pure function of the events and the time.
import { envelope, maxTime, minutes, ms, notice, stableId, utcDay, type Envelope, type Instant, type Intent, type UnitView } from '../core/index.ts'
import { buildModel, type Change, type DeliveryConfig, type Model, type Seen, type Unit } from './model.ts'

export const STATES = [
  'NEW', 'DEFINED', 'DECIDED', 'IN_REVIEW', 'MERGED', 'DEPLOYED', 'VERIFYING', 'VERIFIED', 'RELEASED', 'ANNOUNCED', 'CLOSED'
]
const rank = (state: string): number => STATES.indexOf(state)

/** Verify evidence that says production had no traffic on the change keeps the unit in VERIFYING. */
const NO_TRAFFIC = /no traffic|traffic:\s*none/i

export interface UnitState {
  state: string
  mark: string | null
  /** When the unit reached its state, when the evidence gives it. */
  since: Instant | null
}

const latest = (list: Seen[]): Seen | undefined =>
  list.reduce<Seen | undefined>((a, b) => (!a || ms(b.received) >= ms(a.received) ? b : a), undefined)

const liveChanges = (u: Unit): Change[] => [...u.changes.values()].filter((c) => !c.closed)

/** The deploy time that the adapter reports, so the verify delay counts from the deploy itself. */
const deployedAt = (c: Change): Instant | null => maxTime(c.deploys.map((d) => d.signal.at))

function forwardState(u: Unit, now: Instant, config: DeliveryConfig): UnitState {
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
  const verify = u.runs.filter((r) => r.kinds.includes('verify') && ms(r.at) >= ms(from)).at(-1)
  if (!verify) return { state: 'DEPLOYED', mark: null, since: deployed }
  if (verify.outcome === null) return { state: 'VERIFYING', mark: null, since: verify.at }
  if (verify.outcome !== 'succeeded') return { state: 'DEPLOYED', mark: 'verify failed', since: deployed }
  if (NO_TRAFFIC.test(verify.evidence)) return { state: 'VERIFYING', mark: 'no traffic yet', since: verify.finishedAt }
  const verified = verify.finishedAt!

  let released: Instant | null = verified
  if (config.flags) {
    const flag = latest(u.flags)
    released = flag && flag.signal.data?.state === 'on' ? maxTime([flag.received, verified]) : null
  }
  if (!released) return { state: 'VERIFIED', mark: null, since: verified }

  let announced: Instant | null = null
  if (u.announced) announced = u.announced.received
  else if (!config.enabledKinds.includes('announce')) announced = released
  else if (u.runs.some((r) => r.kinds.includes('announce') && r.outcome === 'succeeded')) {
    announced = u.runs.filter((r) => r.kinds.includes('announce')).at(-1)!.finishedAt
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

interface Planned {
  intents: Intent[]
  events: Envelope[]
  /** The next intent kind of each unit, or `wait`, for the unit view. */
  next: Map<string, string>
  states: Map<string, UnitState>
}

const enabled = (config: DeliveryConfig, kind: string): boolean => config.enabledKinds.includes(kind)

export function goalFor(u: Unit, config: DeliveryConfig): string {
  return u.role === 'reviewer' ? 'CLOSED' : config.goal
}

function makeIntent(kind: string, u: Unit, c: Change | null, signals: string[], reason: string,
  facts?: Record<string, boolean>, causedBy: string | null = null): Intent {
  const refs = c ? [c.info.ref, `branch:${c.info.repo}@${c.info.branch}`] : [...u.changes.keys()].concat(u.item ? [u.item.ref] : [])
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

const pending = (list: Seen[], model: Model): Seen[] =>
  list.filter((s) => !s.baseline && !model.consumed.has(s.signal.id))

function changeTriggers(u: Unit, c: Change, model: Model, now: Instant, out: Planned, config: DeliveryConfig): void {
  const on = (kind: string) => enabled(config, kind)
  const runsOnChange = u.runs.filter((r) => r.refs.includes(c.info.ref))
  const lastRunAt = maxTime(runsOnChange.map((r) => r.at))

  const rebase = latest(c.rebase)
  const rebasePending = !!rebase && on('rebase') && pending([rebase], model).length > 0
  if (rebasePending) {
    const sha = String(rebase.signal.data?.sha ?? '').slice(0, 7)
    out.intents.push(makeIntent('rebase', u, c, [rebase.signal.id], `needs rebase at ${sha}`,
      { shared_branch: rebase.signal.data?.shared === true }))
  }

  const ci = latest(c.ci)
  // A rebase starts a new pipeline, and a run after the failure already pushed: the next pipeline decides.
  const ciFresh = !!ci && (!lastRunAt || ms(ci.received) > ms(lastRunAt))
  if (ci && on('fix-ci') && !rebasePending && ciFresh && pending([ci], model).length > 0) {
    const cause = ci.signal.data?.cause
    const jobs = ((ci.signal.data?.failed_jobs as string[] | undefined) ?? []).join(', ')
    if (cause === 'own') {
      out.intents.push(makeIntent('fix-ci', u, c, [ci.signal.id], `pipeline ${ci.signal.data?.pipeline} failed: ${jobs}`,
        undefined, ci.causedBy ?? null))
    } else {
      const reason = cause === 'shared' ? 'the target branch fails the same jobs' : 'no job failed in the code'
      out.events.push(skipped(u, [ci.signal.id], `fix-ci: ${reason}`, now))
      if (cause === 'shared') out.events.push(notice(now, 'Claude skipped fix-ci', `${c.info.url}: ${reason}`, [c.info.ref]))
    }
  }

  const drift = pending(c.botUnmatched, model)
  if (drift.length) {
    out.events.push(skipped(u, drift.map((s) => s.signal.id), 'the review bot posted no note that starts with its summary marker', now))
    out.events.push(notice(now, 'Claude ignores the review bot', `${c.info.url}: no note of the bot matches the summary marker`, [c.info.ref]))
  }

  const comments = pending(c.comments, model).filter((s) => !s.causedBy)
  if (comments.length && on('address-comments')) {
    const last = latest(comments)!
    const ids = comments.map((s) => s.signal.id)
    if (Number(last.signal.data?.threads ?? 0) === 0) {
      out.events.push(skipped(u, ids, 'address-comments: no unresolved threads', now))
    } else {
      out.intents.push(makeIntent('address-comments', u, c, ids, describeComments(comments)))
    }
  }
}

function describeComments(list: Seen[]): string {
  const reasons = list.map((s) => s.signal.data?.reason)
  const threads = list.filter((s) => s.signal.data?.reason === 'threads')
    .reduce((n, s) => n + Number(s.signal.data?.thread_count ?? 1), 0)
  const parts: string[] = []
  if (reasons.includes('review')) parts.push('review submitted')
  if (reasons.includes('bot')) parts.push('bot summary')
  if (threads === 1) parts.push('1 unresolved thread')
  if (threads > 1) parts.push(`${threads} unresolved threads`)
  return parts.join(', ')
}

const skipped = (u: Unit, signals: string[], reason: string, now: Instant): Envelope =>
  envelope('unit.trigger_skipped', now, [], { unit: u.id, signals, reason }, stableId('skip', u.id, ...signals))

/** The step after a late state, with the reason the intent gives. */
const LATE_STEPS: Record<string, [kind: string, reason: string]> = {
  VERIFIED: ['release', 'verified, the feature flag is off'],
  RELEASED: ['announce', 'released to users']
}

function lifecycle(u: Unit, st: UnitState, model: Model, now: Instant, out: Planned, config: DeliveryConfig): string | null {
  const on = (kind: string) => enabled(config, kind)
  const goal = goalFor(u, config)
  if (st.state === 'REGRESSED') {
    const ids = [...u.regressions.map((s) => s.signal.id), ...[...u.changes.values()].flatMap((c) => c.reverted ? [c.reverted.signal.id] : [])]
    const open = ids.filter((id) => !model.consumed.has(id))
    if (open.length && on('open-regression')) {
      out.intents.push(makeIntent('open-regression', u, null, open, st.mark ?? 'regressed'))
      return 'open-regression'
    }
    return null
  }
  if (rank(st.state) < 0 || rank(st.state) >= rank(goal)) {
    if (st.state === 'CLOSED' && u.item && on('close') && u.role === 'author') {
      const id = `${u.id}:close`
      if (!model.consumed.has(id)) {
        out.intents.push(makeIntent('close', u, null, [id], 'watch window passed with no regression'))
        return 'close'
      }
    }
    return null
  }
  switch (st.state) {
    case 'DEPLOYED': {
      if (!on('verify') || st.mark === 'verify failed') return null
      const deploys = liveChanges(u).flatMap((c) => c.deploys)
      const retry = u.retriedAt ? `${u.id}:retry@${u.retriedAt}` : null
      const retrying = retry !== null && !model.consumed.has(retry)
      // A unit that was already in production when the adapter first ran was checked before.
      if (!retrying && deploys.some((d) => d.baseline)) return null
      const deployIds = deploys.map((d) => d.signal.id)
      if (!retrying && deployIds.every((id) => model.consumed.has(id))) return null
      const ids = retrying ? [...deployIds, retry] : deployIds
      if (ms(now) - ms(st.since!) < minutes(config.verifyAfterMin)) return 'wait'
      out.intents.push(makeIntent('verify', u, null, ids, `in production since ${st.since!.slice(0, 16).replace('T', ' ')} UTC`))
      return 'verify'
    }
    case 'VERIFIED':
    case 'RELEASED': {
      const [kind, reason] = LATE_STEPS[st.state]!
      const id = `${u.id}:${kind}`
      if (!on(kind) || model.consumed.has(id)) return 'wait'
      out.intents.push(makeIntent(kind, u, null, [id], reason))
      return kind
    }
    case 'MERGED':
      // A unit whose project never deployed to production is not followed further.
      return liveChanges(u).some((c) => c.deployUnavailable) ? null : 'wait'
    case 'VERIFYING':
      return 'wait'
    default:
      return null
  }
}

export function plan(events: Envelope[], now: Instant, config: DeliveryConfig): { intents: Intent[]; events: Envelope[] } {
  return planWithModel(buildModel(events, config), now, config)
}

export function planWithModel(model: Model, now: Instant, config: DeliveryConfig): Planned {
  const out: Planned = { intents: [], events: [], next: new Map(), states: new Map() }
  const stuck: Unit[] = []
  for (const u of model.units.values()) {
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
    if (u.role === 'reviewer') {
      for (const c of u.changes.values()) {
        const requests = pending(c.reviewRequests, model)
        if (c.open && requests.length && enabled(config, 'review')) {
          out.intents.push(makeIntent('review', u, c, requests.map((s) => s.signal.id), 'review requested'))
        }
      }
    } else {
      for (const c of u.changes.values()) if (c.open && c.info.mine) changeTriggers(u, c, model, now, out, config)
      const triage = pending(u.triage, model)
      if (triage.length && enabled(config, 'triage') && u.item) {
        out.intents.push(makeIntent('triage', u, null, triage.map((s) => s.signal.id), 'matched the triage query'))
      }
    }
    const step = lifecycle(u, st, model, now, out, config)
    const first = out.intents.slice(before)[0]?.kind
    const next = first ?? step
    if (next) out.next.set(u.id, next)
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

export const unitRefs = (u: Unit): string[] => [...u.changes.keys(), ...(u.item ? [u.item.ref] : [])]
const urls = (u: Unit): string[] => [...u.changes.values()].map((c) => c.info.url)

/** The unit projection that the Engine API serves. Units at their goal drop out after two weeks. */
export function projectUnits(events: Envelope[], now: Instant, config: DeliveryConfig): UnitView[] {
  const model = buildModel(events, config)
  const planned = planWithModel(model, now, config)
  const views: UnitView[] = []
  for (const u of model.units.values()) {
    const st = planned.states.get(u.id)!
    const goal = goalFor(u, config)
    const done = rank(st.state) >= rank(goal) || st.state === 'ABANDONED'
    if (done && ms(now) - ms(u.lastActivity) > minutes(14 * 1440)) continue
    const stuckMerged = st.state === 'MERGED' && !st.mark && st.since && ms(now) - ms(st.since) >= minutes(config.deployStuckMin)
    views.push({
      id: u.id,
      role: u.role,
      title: u.item?.title || [...u.changes.values()][0]?.info.title || u.id,
      state: st.state,
      goal,
      refs: unitRefs(u),
      urls: [...urls(u), ...(u.item?.url ? [u.item.url] : [])],
      item_url: u.item?.url || null,
      next_intent: planned.next.get(u.id) ?? null,
      stuck_since: stuckMerged || st.state === 'REGRESSED' ? st.since : null,
      blocked: model.blockedUnits.get(u.id) ?? null,
      paused: u.paused,
      mark: st.mark
    })
  }
  return views
}
