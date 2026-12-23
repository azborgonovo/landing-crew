// Folds the event log into work units. A unit is one tracker item, one MR that names no item, or the
// first ref of a signal that names neither.
import { ms, type Envelope, type Instant, type RunReport, type Signal, type SignalReceived } from '../core/index.ts'

export interface DeliveryConfig {
  goal: string
  enabledKinds: string[]
  trackerName: string
  keyPattern: string
  /** The `env` of a `deploy.succeeded` signal that counts as production. A signal with no `env` counts too. */
  prodEnvironments: string[]
  /** The evidence that a successful run of each step gives, such as `verified`, by step id. */
  provides: Record<string, string[]>
  deployStuckMin: number
  watchWindowMin: number
  flags: boolean
  /** The ids of the steps of your own: the steps that the defaults do not have. */
  ownSteps: string[]
  /** The signal kinds that the enabled steps trigger on. Only these make a unit of the role `signal`. */
  signalKinds: string[]
}

export interface ChangeInfo {
  ref: string
  url: string
  repo: string
  branch: string
  title: string
  mine: boolean
  draft?: boolean
}

/** A signal as Delivery sees it: the receipt time of its event decides the order. */
export interface Seen {
  signal: Signal
  received: Instant
  baseline: boolean
  causedBy?: string
  /** The ref of the change that the signal names, if it names one. */
  change: string | null
}

export interface Change {
  info: ChangeInfo
  open: boolean
  closed: boolean
  merged: { sha: string; at: Instant } | null
  deploys: Seen[]
  deployUnavailable: boolean
  reverted: Seen | null
}

export interface Run {
  lease: string
  unit: string
  kinds: string[]
  at: Instant
  signals: string[]
  /** The signals of the unit that the run left for a later run. */
  deferred: string[]
  url: string | null
  refs: string[]
  outcome: string | null
  evidence: string
  /** The facts of the report of the run, or null when the run has no report. */
  facts: Record<string, string> | null
  finishedAt: Instant | null
}

export interface Unit {
  id: string
  role: 'author' | 'reviewer' | 'item' | 'signal'
  changes: Map<string, Change>
  item: { ref: string; key: string; url: string; title: string; criteria: number } | null
  flags: Seen[]
  regressions: Seen[]
  /** Every signal of the unit, in the order of the log. */
  signals: Seen[]
  announced: Seen | null
  runs: Run[]
  paused: boolean
  /** The last time you asked to plan the verify step of the unit again. */
  retriedAt: Instant | null
  lastState: { state: string; at: Instant } | null
  lastActivity: Instant
}

export interface Model {
  units: Map<string, Unit>
  /** The signals that each step used: a run started on them, or the step skipped them. */
  used: Map<string, Set<string>>
  /** The signals of an older skip event with no step, which count as used for every step. */
  usedByAll: Set<string>
  digestDays: Set<string>
  /** The ids of the notifications that the log holds. */
  notices: Set<string>
  /** The units that your own work on the branch or an open run holds back, with the reason and the time. */
  blockedUnits: Map<string, { reason: string; since: Instant }>
}

const asChange = (data: Record<string, unknown> | undefined): ChangeInfo | null => {
  const c = data?.change as ChangeInfo | undefined
  return c && typeof c.ref === 'string' && typeof c.url === 'string' ? c : null
}

export function unitIdForChange(info: ChangeInfo, config: DeliveryConfig): string {
  const key = new RegExp(config.keyPattern).exec(`${info.branch} ${info.title}`)?.[0]
  return key ? `item:${config.trackerName}/${key}` : info.ref
}

/** True when the step started a run on the signal, or skipped it. */
export const isUsed = (model: Model, step: string, signal: string): boolean =>
  model.usedByAll.has(signal) || !!model.used.get(step)?.has(signal)

export function buildModel(events: Envelope[], config: DeliveryConfig): Model {
  const units = new Map<string, Unit>()
  const used = new Map<string, Set<string>>()
  const usedByAll = new Set<string>()
  const use = (step: string, signals: string[]) => {
    const set = used.get(step) ?? new Set<string>()
    for (const id of signals) set.add(id)
    used.set(step, set)
  }
  const digestDays = new Set<string>()
  const notices = new Set<string>()
  const blockedUnits = new Map<string, { reason: string; since: Instant }>()
  const runsByLease = new Map<string, Run>()
  const unitOfChange = new Map<string, string>()
  const isProd = (env: unknown): boolean => env === undefined || config.prodEnvironments.includes(String(env))

  const unit = (id: string, role: Unit['role'], at: Instant): Unit => {
    let u = units.get(id)
    if (!u) {
      u = {
        id, role, changes: new Map(), item: null, flags: [], regressions: [], signals: [], announced: null,
        runs: [], paused: false, retriedAt: null, lastState: null, lastActivity: at
      }
      units.set(id, u)
    } else if (u.role === 'signal' && role !== 'signal') {
      // A custom signal can name a merge request before the change data of the merge request arrives.
      u.role = role
    }
    if (ms(at) > ms(u.lastActivity)) u.lastActivity = at
    return u
  }

  const change = (u: Unit, info: ChangeInfo): Change => {
    let c = u.changes.get(info.ref)
    if (!c) {
      c = { info, open: false, closed: false, merged: null, deploys: [], deployUnavailable: false, reverted: null }
      u.changes.set(info.ref, c)
    } else {
      c.info = { ...c.info, ...info }
    }
    return c
  }

  for (const e of events) {
    if (e.type === 'signal.received') {
      const p = e.payload as SignalReceived
      const s = p.signal
      const info = asChange(s.data)
      const seen: Seen = {
        signal: s, received: e.at, baseline: p.baseline, ...(p.caused_by ? { causedBy: p.caused_by } : {}), change: info?.ref ?? null
      }
      if (s.kind === 'review.requested' && info) {
        const reviewer = unit(`review:${info.ref}`, 'reviewer', e.at)
        reviewer.signals.push(seen)
        const c = change(reviewer, info)
        // The source reports a request only on an open MR, so a request after a close means that the MR reopened.
        c.closed = false
        c.open = !c.merged
        continue
      }
      if (info) {
        let u: Unit | undefined
        // A change that is not yours belongs only to its review unit, so its end must not open a delivery unit.
        if (!info.mine && (s.kind === 'change.merged' || s.kind === 'change.closed')) {
          u = units.get(`review:${info.ref}`)
          if (!u) continue
        } else {
          // A change stays in its first unit, even when a later title names another work item.
          const id = unitOfChange.get(info.ref) ?? unitIdForChange(info, config)
          unitOfChange.set(info.ref, id)
          u = unit(id, info.mine ? 'author' : 'reviewer', e.at)
        }
        u.signals.push(seen)
        const c = change(u, info)
        switch (s.kind) {
          case 'change.opened': if (!c.merged && !c.closed) c.open = true; break
          case 'change.merged': c.open = false; c.merged = { sha: String(s.data?.sha ?? ''), at: String(s.data?.merged_at ?? s.at) }; break
          case 'change.closed': c.open = false; c.closed = true; break
          case 'deploy.succeeded': if (isProd(s.data?.env)) c.deploys.push(seen); break
          case 'deploy.unavailable': c.deployUnavailable = true; break
          case 'change.reverted': c.reverted = seen; break
        }
        continue
      }
      const itemRef = s.refs.find((r) => r.startsWith('item:'))
      if (!itemRef) {
        const known = s.refs.find((r) => unitOfChange.has(r))
        if (known) units.get(unitOfChange.get(known)!)!.signals.push({ ...seen, change: known })
        else if (s.refs[0] && config.signalKinds.includes(s.kind)) unit(s.refs[0], 'signal', e.at).signals.push(seen)
        continue
      }
      const u = unit(itemRef, 'item', e.at)
      u.signals.push(seen)
      const item = s.data?.item as { key?: string; url?: string; title?: string } | undefined
      if (item && !u.item) {
        u.item = { ref: itemRef, key: String(item.key ?? ''), url: String(item.url ?? ''), title: String(item.title ?? ''), criteria: 0 }
      }
      switch (s.kind) {
        case 'item.defined': if (u.item) u.item.criteria = Number(s.data?.criteria ?? 0); break
        case 'flag.changed': u.flags.push(seen); break
        case 'regression.detected': u.regressions.push(seen); break
        case 'announce.posted': u.announced = seen; break
      }
      continue
    }

    const p = e.payload as Record<string, unknown>
    switch (e.type) {
      case 'run.started': {
        const run: Run = {
          lease: String(p.lease), unit: String(p.unit), kinds: p.kinds as string[], at: e.at, signals: p.signals as string[],
          deferred: (p.deferred as string[] | undefined) ?? [], url: (p.url as string | null | undefined) ?? null, refs: e.refs,
          outcome: null, evidence: '', facts: null, finishedAt: null
        }
        runsByLease.set(run.lease, run)
        units.get(String(p.unit))?.runs.push(run)
        blockedUnits.delete(String(p.unit))
        for (const kind of run.kinds) use(kind, run.signals)
        break
      }
      case 'run.finished': {
        const run = runsByLease.get(String(p.lease))
        if (run) {
          run.outcome = String(p.outcome)
          run.evidence = String(p.evidence ?? '')
          const report = p.report as RunReport | undefined
          run.facts = report ? report.facts ?? {} : null
          run.finishedAt = e.at
        }
        break
      }
      case 'lease.released': {
        const run = runsByLease.get(String(p.lease))
        if (run && run.outcome === null) {
          run.outcome = 'released'
          run.finishedAt = e.at
        }
        if (run) blockedUnits.delete(run.unit)
        break
      }
      case 'intent.skipped':
        use(String(p.kind), p.signals as string[])
        break
      case 'unit.trigger_skipped':
        if (typeof p.step === 'string') use(p.step, p.signals as string[])
        else for (const id of p.signals as string[]) usedByAll.add(id)
        break
      case 'unit.state_changed': {
        const u = units.get(String(p.unit))
        if (u) u.lastState = { state: String(p.to), at: e.at }
        break
      }
      case 'unit.paused': { const u = units.get(String(p.unit)); if (u) u.paused = true; break }
      case 'unit.resumed': { const u = units.get(String(p.unit)); if (u) u.paused = false; break }
      case 'unit.retried': { const u = units.get(String(p.unit)); if (u) u.retriedAt = e.at; break }
      case 'unit.stuck_digest': digestDays.add(String(p.day)); break
      case 'notice.requested': notices.add(e.id); break
      case 'intent.blocked': blockedUnits.set(String(p.unit), { reason: String(p.reason ?? ''), since: e.at }); break
      case 'intent.unblocked': blockedUnits.delete(String(p.unit)); break
    }
  }
  return { units, used, usedByAll, digestDays, notices, blockedUnits }
}
