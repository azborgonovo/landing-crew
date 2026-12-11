// The step catalog: the merge of a local file, the limits of steps of your own, and the old keys.
import { isObject, type Step } from '../core/index.ts'
import { plansIntents as isKind } from '../steps/index.ts'

export type Steps = Record<string, Step>

export function merge(base: unknown, local: unknown): unknown {
  if (!isObject(base) || !isObject(local)) return local
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(local)) out[key] = key in base ? merge(base[key], value) : value
  return out
}

/** The steps that are objects. `configErrors` reports each other one, so the readers of the steps can skip it. */
export const stepObjects = (steps: Steps): Steps => Object.fromEntries(Object.entries(steps).filter(([, s]) => isObject(s)))

/** The ids of the enabled steps that plan intents. */
export const enabledKinds = (steps: Steps): string[] =>
  Object.entries(stepObjects(steps)).filter(([, s]) => s.enabled !== false && isKind(s)).map(([id]) => id)

/** The sessions for each target in one UTC day of a step of your own that sets no daily limit. */
const OWN_STEP_DAILY_LIMIT = 3

/** The steps, with the default daily limit on each step of your own that sets none. */
export function limitOwnSteps(steps: Steps, defaults: Steps): Steps {
  return Object.fromEntries(Object.entries(steps).map(([id, step]) =>
    [id, !isObject(step) || Object.hasOwn(defaults, id) || step.autonomy?.dailyLimit !== undefined
      ? step
      : { ...step, autonomy: { ...step.autonomy, dailyLimit: OWN_STEP_DAILY_LIMIT } }]))
}

/** The keys of earlier versions, and the key that took the place of each. */
const OLD_KEYS: Record<string, string> = {
  enabledKinds: 'steps.<id>.enabled',
  skills: 'steps.<id>.run',
  bareCommandKinds: 'steps.<id>.session "bare"',
  unchainableKinds: 'steps.<id>.session "alone"',
  keepOpenKinds: 'steps.<id>.show.keepOpen',
  dailyLimits: 'steps.<id>.autonomy.dailyLimit',
  'autonomy.classes': 'steps.<id>.autonomy.start',
  'autonomy.startLevels': 'steps.<id>.autonomy.start',
  'delivery.verifyAfterMin': 'steps.verify.on.for',
  'adapters.codeHost': 'sources.codeHost.program',
  'adapters.tracker': 'sources.tracker.program',
  'adapters.workstation': 'sources.workstation.program'
}

/** One error for each old key that the configuration holds. */
export function oldKeyErrors(config: Record<string, unknown>): string[] {
  return Object.entries(OLD_KEYS).flatMap(([key, place]) => {
    const [holder, name] = key.includes('.') ? [config[key.split('.')[0]!], key.split('.')[1]!] : [config, key]
    return isObject(holder) && Object.hasOwn(holder, name) ? [`${key} is an old key: use ${place}`] : []
  })
}
