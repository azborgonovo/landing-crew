// Folds the event log into work units. A unit is one tracker item, or one MR that names no item.
import { ms, type Envelope, type Instant, type Signal, type SignalReceived } from '../core/index.ts'

export interface DeliveryConfig {
  goal: string
  enabledKinds: string[]
  trackerName: string
  keyPattern: string
  verifyAfterMin: number
  deployStuckMin: number
  watchWindowMin: number
  flags: boolean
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
}

export interface Change {
  info: ChangeInfo
  open: boolean
  closed: boolean
  merged: { sha: string; at: Instant } | null
  deploys: Seen[]
  deployUnavailable: boolean
  reverted: Seen | null
  rebase: Seen[]
  ci: Seen[]
  comments: Seen[]
  reviewRequests: Seen[]
  botUnmatched: Seen[]
}

export interface Run {
  lease: string
  kinds: string[]
  at: Instant
  signals: string[]
  refs: string[]
  outcome: string | null
  evidence: string
  finishedAt: Instant | null
}

export interface Unit {
  id: string
  role: 'author' | 'reviewer' | 'item'
  changes: Map<string, Change>
  item: { ref: string; key: string; url: string; title: string; criteria: number } | null
  triage: Seen[]
  flags: Seen[]
  regressions: Seen[]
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
  consumed: Set<string>
  digestDays: Set<string>
  /** The units that your own work on the branch holds back, with the reason and the time. */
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

export function buildModel(events: Envelope[], config: DeliveryConfig): Model {
  const units = new Map<string, Unit>()
  const consumed = new Set<string>()
  const digestDays = new Set<string>()
  const blockedUnits = new Map<string, { reason: string; since: Instant }>()
  const runsByLease = new Map<string, Run>()
  const unitOfChange = new Map<string, string>()

  const unit = (id: string, role: Unit['role'], at: Instant): Unit => {
    let u = units.get(id)
    if (!u) {
      u = {
        id, role, changes: new Map(), item: null, triage: [], flags: [], regressions: [], announced: null,
        runs: [], paused: false, retriedAt: null, lastState: null, lastActivity: at
      }
      units.set(id, u)
    }
    if (ms(at) > ms(u.lastActivity)) u.lastActivity = at
    return u
  }

  const change = (u: Unit, info: ChangeInfo): Change => {
    let c = u.changes.get(info.ref)
    if (!c) {
      c = {
        info, open: false, closed: false, merged: null, deploys: [], deployUnavailable: false, reverted: null,
        rebase: [], ci: [], comments: [], reviewRequests: [], botUnmatched: []
      }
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
      const seen: Seen = { signal: s, received: e.at, baseline: p.baseline, ...(p.caused_by ? { causedBy: p.caused_by } : {}) }
      const info = asChange(s.data)
      if (s.kind === 'review.requested' && info) {
        const c = change(unit(`review:${info.ref}`, 'reviewer', e.at), info)
        c.open = !c.merged && !c.closed
        c.reviewRequests.push(seen)
        continue
      }
      if (info) {
        // A change stays in its first unit, even when a later title names another work item.
        const id = unitOfChange.get(info.ref) ?? unitIdForChange(info, config)
        unitOfChange.set(info.ref, id)
        const u = unit(id, info.mine ? 'author' : 'reviewer', e.at)
        const c = change(u, info)
        switch (s.kind) {
          case 'change.opened': if (!c.merged && !c.closed) c.open = true; break
          case 'change.merged': c.open = false; c.merged = { sha: String(s.data?.sha ?? ''), at: String(s.data?.merged_at ?? s.at) }; break
          case 'change.closed': c.open = false; c.closed = true; break
          case 'change.needs_rebase': c.rebase.push(seen); break
          case 'ci.failed': c.ci.push(seen); break
          case 'review.submitted': c.comments.push(seen); break
          case 'deploy.succeeded': c.deploys.push(seen); break
          case 'deploy.unavailable': c.deployUnavailable = true; break
          case 'change.reverted': c.reverted = seen; break
          case 'review.bot_unmatched': c.botUnmatched.push(seen); break
        }
        continue
      }
      const itemRef = s.refs.find((r) => r.startsWith('item:'))
      if (!itemRef) continue
      const u = unit(itemRef, 'item', e.at)
      const item = s.data?.item as { key?: string; url?: string; title?: string } | undefined
      if (item && !u.item) {
        u.item = { ref: itemRef, key: String(item.key ?? ''), url: String(item.url ?? ''), title: String(item.title ?? ''), criteria: 0 }
      }
      switch (s.kind) {
        case 'item.created': if (s.data?.triaged === false) u.triage.push(seen); break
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
          lease: String(p.lease), kinds: p.kinds as string[], at: e.at, signals: p.signals as string[], refs: e.refs,
          outcome: null, evidence: '', finishedAt: null
        }
        runsByLease.set(run.lease, run)
        units.get(String(p.unit))?.runs.push(run)
        blockedUnits.delete(String(p.unit))
        for (const id of run.signals) consumed.add(id)
        break
      }
      case 'run.finished': {
        const run = runsByLease.get(String(p.lease))
        if (run) {
          run.outcome = String(p.outcome)
          run.evidence = String(p.evidence ?? '')
          run.finishedAt = e.at
        }
        break
      }
      case 'intent.skipped':
      case 'unit.trigger_skipped':
        for (const id of p.signals as string[]) consumed.add(id)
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
      case 'intent.blocked': blockedUnits.set(String(p.unit), { reason: String(p.reason ?? ''), since: e.at }); break
      case 'intent.unblocked': blockedUnits.delete(String(p.unit)); break
    }
  }
  return { units, consumed, digestDays, blockedUnits }
}
