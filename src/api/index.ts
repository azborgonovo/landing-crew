// The one interface for every client: the CLI, status, and the inbox panel. It reads only
// projections, so it answers at once, and it writes only through the Store, under its lock.
import { envelope, type DecisionCard, type Envelope, type RunView, type UnitView } from '../core/index.ts'
import { openCards } from '../autonomy/index.ts'
import { LAST_TICK, type Store } from '../store/index.ts'

export type ApiAnswer = { ok: true; [key: string]: unknown } | { ok: false; error: string }

export const CALLS = ['list_units', 'list_decisions', 'list_runs', 'status', 'answer', 'pause', 'resume', 'stop', 'complete', 'close', 'retry', 'repair_runtime'] as const
export type Call = (typeof CALLS)[number]

export const PROJECTIONS = { units: 'units', cards: 'cards', runs: 'runs', health: 'health' } as const

export interface Health {
  runtime_broken: string | null
}

/** The default lists show units with a next step, units in review or in trouble, and stuck units. */
const active = (u: UnitView): boolean =>
  u.next_intent !== null || u.stuck_since !== null || u.blocked !== null || u.paused ||
  ['IN_REVIEW', 'VERIFYING', 'REGRESSED'].includes(u.state)

/** Each run with the work item URL of its unit. */
function runsWithItems(runs: RunView[], units: UnitView[]): (RunView & { item_url: string | null })[] {
  const item = new Map(units.map((u) => [u.id, u.item_url]))
  return runs.map((r) => ({ ...r, item_url: item.get(r.unit) ?? null }))
}

const fail = (error: string): ApiAnswer => ({ ok: false, error })

export async function callApi(store: Store, call: string, args: Record<string, unknown> = {}): Promise<ApiAnswer> {
  switch (call) {
    case 'list_units': {
      const units = store.projection<UnitView[]>(PROJECTIONS.units)
      return { ok: true, units: args.all ? units : units.filter(active) }
    }
    case 'list_decisions':
      return { ok: true, decisions: store.projection<DecisionCard[]>(PROJECTIONS.cards) }
    case 'list_runs':
      return { ok: true, runs: store.projection<RunView[]>(PROJECTIONS.runs) }
    case 'status': {
      const units = store.projection<UnitView[]>(PROJECTIONS.units)
      return {
        ok: true,
        units: args.all ? units : units.filter(active),
        decisions: store.projection<DecisionCard[]>(PROJECTIONS.cards),
        runs: runsWithItems(store.projection<RunView[]>(PROJECTIONS.runs), units),
        health: store.projection<Health>(PROJECTIONS.health),
        last_tick: store.getMeta<string>(LAST_TICK) ?? null
      }
    }
    case 'answer': {
      const id = String(args.id ?? '')
      const option = String(args.option ?? '')
      return write(store, (events) => {
        const card = openCards(events).find((c) => c.id === id)
        if (!card) return fail(`no open decision ${id}: it has an answer, it expired, or it does not exist`)
        if (!card.options.includes(option)) return fail(`option ${option} is not one of ${card.options.join(', ')}`)
        return envelope('decision.answered', new Date().toISOString(), [], { id, option, by: String(args.by ?? 'you') })
      })
    }
    case 'pause':
    case 'resume': {
      const unit = String(args.unit ?? '')
      return write(store, () => {
        if (!store.projection<UnitView[]>(PROJECTIONS.units).some((u) => u.id === unit)) return fail(`no unit ${unit}`)
        return envelope(call === 'pause' ? 'unit.paused' : 'unit.resumed', new Date().toISOString(), [], { unit })
      })
    }
    case 'stop': {
      const lease = String(args.lease ?? '')
      return write(store, () => {
        if (!store.projection<RunView[]>(PROJECTIONS.runs).some((r) => r.lease === lease)) return fail(`no open run ${lease}`)
        return envelope('run.stop_requested', new Date().toISOString(), [], { lease })
      })
    }
    case 'complete': {
      const lease = String(args.lease ?? '')
      return write(store, () => {
        const run = store.projection<RunView[]>(PROJECTIONS.runs).find((r) => r.lease === lease)
        if (!run) return fail(`no open run ${lease}`)
        if (run.status !== 'review') return fail(`run ${lease} does not wait for your review: its status is ${run.status}`)
        return envelope('run.completed', new Date().toISOString(), [`lease:${lease}`], { lease })
      })
    }
    case 'close': {
      const lease = String(args.lease ?? '')
      return write(store, () => {
        const run = store.projection<RunView[]>(PROJECTIONS.runs).find((r) => r.lease === lease)
        if (!run) return fail(`no open run ${lease}`)
        if (run.status !== 'finished') return fail(`run ${lease} is not completed: its status is ${run.status}`)
        return envelope('run.close_requested', new Date().toISOString(), [`lease:${lease}`], { lease })
      })
    }
    case 'retry': {
      const id = String(args.unit ?? '')
      return write(store, () => {
        const unit = store.projection<UnitView[]>(PROJECTIONS.units).find((u) => u.id === id)
        if (!unit) return fail(`no unit ${id}`)
        if (!['DEPLOYED', 'VERIFYING'].includes(unit.state)) return fail(`retry plans the verify step again, but ${id} is at ${unit.state}`)
        return envelope('unit.retried', new Date().toISOString(), [], { unit: id })
      })
    }
    case 'repair_runtime':
      return write(store, () => envelope('runtime.repaired', new Date().toISOString(), [], {}))
    default:
      return fail(`unknown call ${call}. Calls: ${CALLS.join(', ')}`)
  }
}

/** Appends the event that `make` returns under the lock, then refreshes the projections. */
async function write(store: Store, make: (events: Envelope[]) => Envelope | ApiAnswer): Promise<ApiAnswer> {
  return store.withLock(() => {
    const events = store.read()
    const made = make(events)
    if ('ok' in made) return made
    store.append([made])
    store.saveProjections([...events, made])
    return { ok: true, event: made.type }
  }, 30_000)
}
