// The conditions of `where`: a path names a value of the signal, the target or the unit, and an
// operator compares it. A path that the signal does not have matches nothing.
import { isDeepStrictEqual } from 'node:util'
import { isObject, type Where } from '../core/index.ts'
import type { Change, Seen, Unit, UnitState } from '../delivery/index.ts'

/** What a path can read: one signal, its target, and its unit. A state trigger has no signal. */
export interface Context {
  seen: Seen | null
  unit: Unit
  state: UnitState
  /** The change of the target, when the target is a change. */
  change: Change | null
}

const PATHS = [
  'signal.kind', 'signal.actor', 'signal.caused', 'target.mine', 'target.open', 'target.repo',
  'unit.role', 'unit.state', 'unit.mark'
]
const DATA = 'signal.data.'

export const isPath = (path: string): boolean => PATHS.includes(path) || (path.startsWith(DATA) && path.length > DATA.length)

/** The value at the path, or undefined when the context does not have it. */
export function valueAt(path: string, ctx: Context): unknown {
  if (path.startsWith('signal.')) return ctx.seen ? signalValue(path, ctx.seen) : undefined
  switch (path) {
    case 'target.mine': return ctx.change?.info.mine
    case 'target.open': return ctx.change?.open
    case 'target.repo': return ctx.change?.info.repo
    case 'unit.role': return ctx.unit.role
    case 'unit.state': return ctx.state.state
    case 'unit.mark': return ctx.state.mark
    default: return undefined
  }
}

function signalValue(path: string, seen: Seen): unknown {
  const s = seen.signal
  if (path.startsWith(DATA)) {
    let value: unknown = s.data
    for (const key of path.slice(DATA.length).split('.')) {
      if (!isObject(value) || !Object.hasOwn(value, key)) return undefined
      value = value[key]
    }
    return value
  }
  switch (path) {
    case 'signal.kind': return s.kind
    case 'signal.actor': return s.actor
    case 'signal.caused': return !!seen.causedBy
    default: return undefined
  }
}

type Operator = { in: unknown[] } | { not: unknown } | { matches: string }

const operatorOf = (condition: unknown): Operator | null =>
  isObject(condition) && Object.keys(condition).length === 1 && ['in', 'not', 'matches'].includes(Object.keys(condition)[0]!)
    ? condition as Operator
    : null

const patterns = new Map<string, RegExp>()
const pattern = (source: string): RegExp => patterns.get(source) ?? patterns.set(source, new RegExp(source)).get(source)!

/** True when the value meets the condition of a `where`. */
export function meets(condition: unknown, value: unknown): boolean {
  if (value === undefined) return false
  const op = operatorOf(condition)
  if (!op) return isDeepStrictEqual(value, condition)
  if ('in' in op) return op.in.some((v) => isDeepStrictEqual(value, v))
  if ('not' in op) return !isDeepStrictEqual(value, op.not)
  return ['string', 'number', 'boolean'].includes(typeof value) && pattern(op.matches).test(String(value))
}

/** True when every condition holds. */
export const holds = (where: Where, ctx: Context): boolean =>
  Object.entries(where).every(([path, condition]) => meets(condition, valueAt(path, ctx)))

/** The problems of the paths and the operators of a `where`. */
export function whereErrors(where: unknown, key: string): string[] {
  if (!isObject(where)) return [`${key} must be an object`]
  const errors: string[] = []
  for (const [path, condition] of Object.entries(where)) {
    if (!isPath(path)) errors.push(`${key} has the unknown path ${path}`)
    if (!isObject(condition)) continue
    const op = operatorOf(condition)
    if (!op) errors.push(`${key}.${path} must be one operator: in, not or matches`)
    else if ('in' in op && !Array.isArray(op.in)) errors.push(`${key}.${path}.in must be a list`)
    else if ('matches' in op) {
      if (typeof op.matches !== 'string') errors.push(`${key}.${path}.matches must be a string`)
      else {
        try {
          new RegExp(op.matches)
        } catch {
          errors.push(`${key}.${path}.matches is not a regular expression`)
        }
      }
    }
  }
  return errors
}
