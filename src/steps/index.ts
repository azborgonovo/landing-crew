// The step evaluator: it plans the intents of the signal and state triggers of the steps, and
// leaves the state of each unit to Delivery.
import { isObject, type Envelope, type Instant, type Step } from '../core/index.ts'
import { buildModel, EVIDENCE, planWithModel, UNIT_STATES, type DeliveryConfig, type Model, type Planned } from '../delivery/index.ts'
import { isPath, whereErrors } from './match.ts'
import { templatePaths } from './template.ts'
import { stateTrigger, stepTriggers } from './trigger.ts'

export { notifies, plansIntents, signalTrigger, stateTrigger, stepSignalKinds } from './trigger.ts'
export { fillTemplate, hasPlaceholder } from './template.ts'

export interface StepsConfig {
  delivery: DeliveryConfig
  steps: Record<string, Step>
}

export const plan = (events: Envelope[], now: Instant, config: StepsConfig): Planned =>
  planModel(buildModel(events, config.delivery), now, config)

export const planModel = (model: Model, now: Instant, config: StepsConfig): Planned =>
  planWithModel(model, now, config.delivery, stepTriggers(config.steps, config.delivery))

const MODIFIERS = ['signal', 'latest', 'freshSinceRun', 'supersededBy', 'latestDecides']
const FLAGS = ['latest', 'freshSinceRun', 'latestDecides']
const TARGETS = ['change', 'item', 'unit']
const SESSIONS = ['chain', 'alone', 'bare']
const LEVELS = ['act', 'act_and_report', 'propose']
const MOMENTS: string[] = ['planned', 'started', 'needs_input', 'finished', 'failed']

const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string')
const isClass = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 7
/** A state trigger has no signal and no change target, so these paths never have a value there. */
const notInState = (path: string): boolean => path.startsWith('signal.') || path.startsWith('target.')

function stateTriggerErrors(on: Record<string, unknown>, key: string): string[] {
  const errors = Object.keys(on).filter((k) => !['state', 'for'].includes(k)).map((k) => `${key} has the unknown field ${k}`)
  if (!UNIT_STATES.includes(on.state as string)) errors.push(`${key}.state ${String(on.state)} is not a state of a unit`)
  if (on.for !== undefined && (typeof on.for !== 'number' || on.for < 0)) errors.push(`${key}.for must be a number of minutes`)
  return errors
}

function triggerErrors(on: unknown, key: string, ids: string[]): string[] {
  if (!isObject(on)) return [`${key} must be an object`]
  if ('signal' in on && 'state' in on) return [`${key} has a signal and a state`]
  if (!('signal' in on)) return 'state' in on ? stateTriggerErrors(on, key) : [`${key} has no signal and no state`]
  const errors = Object.keys(on).filter((k) => !MODIFIERS.includes(k)).map((k) => `${key} has the unknown modifier ${k}`)
  if (typeof on.signal !== 'string' && !isStrings(on.signal)) errors.push(`${key}.signal must be a kind or a list of kinds`)
  for (const flag of FLAGS.filter((f) => on[f] !== undefined && typeof on[f] !== 'boolean')) errors.push(`${key}.${flag} must be true or false`)
  if (on.supersededBy !== undefined) {
    if (!isStrings(on.supersededBy)) errors.push(`${key}.supersededBy must be a list of step ids`)
    else for (const id of (on.supersededBy as string[]).filter((id) => !ids.includes(id))) errors.push(`${key}.supersededBy has ${id}, which is not a step`)
  }
  return errors
}

function autonomyErrors(autonomy: Step['autonomy'], key: string): string[] {
  const errors: string[] = []
  if (autonomy?.class !== undefined && !isClass(autonomy.class)) errors.push(`${key}.class must be an integer from 1 to 7`)
  if (autonomy?.start !== undefined && !LEVELS.includes(autonomy.start)) errors.push(`${key}.start must be act, act_and_report or propose`)
  const limit = autonomy?.dailyLimit
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 0)) errors.push(`${key}.dailyLimit must be an integer of 0 or more`)
  if (isObject(autonomy?.raise) && !isClass(autonomy.raise.class)) errors.push(`${key}.raise.class must be an integer from 1 to 7`)
  return errors
}

/** The reasons why the steps cannot work. Empty when they can. */
export function stepErrors(steps: Record<string, Step>): string[] {
  const errors: string[] = []
  const ids = Object.keys(steps)
  for (const [id, step] of Object.entries(steps)) {
    const key = `steps.${id}`
    if (!isObject(step)) {
      errors.push(`${key} must be an object`)
      continue
    }
    if (typeof step.description !== 'string' || !step.description.trim()) errors.push(`${key}.description must be a non-empty string`)
    if (step.enabled !== undefined && typeof step.enabled !== 'boolean') errors.push(`${key}.enabled must be true or false`)
    if (step.on !== undefined) errors.push(...triggerErrors(step.on, `${key}.on`, ids))
    const stateTriggerPaths = (paths: string[], field: string, show = (p: string) => p) => stateTrigger(step)
      ? paths.filter(notInState).map((p) => `${key}.${field} has the path ${show(p)}, which a state trigger does not have`)
      : []
    const whereChecks = (where: unknown, field: string) =>
      [...whereErrors(where, `${key}.${field}`), ...(isObject(where) ? stateTriggerPaths(Object.keys(where), field) : [])]
    if (step.where !== undefined) errors.push(...whereChecks(step.where, 'where'))
    const raise = step.autonomy?.raise
    if (raise !== undefined) {
      if (!isObject(raise)) errors.push(`${key}.autonomy.raise must be an object`)
      else errors.push(...whereChecks(raise.where, 'autonomy.raise.where'))
    }
    if (step.target !== undefined && !TARGETS.includes(step.target)) errors.push(`${key}.target must be change, item or unit`)
    else if (step.target === 'change' && stateTrigger(step)) errors.push(`${key}.target of a state trigger must be item or unit`)
    if (step.session !== undefined && !SESSIONS.includes(step.session)) errors.push(`${key}.session must be chain, alone or bare`)
    if (step.order !== undefined && !Number.isFinite(step.order)) errors.push(`${key}.order must be a number`)
    if (step.provides !== undefined) {
      if (!isStrings(step.provides)) errors.push(`${key}.provides must be a list`)
      else for (const e of step.provides.filter((e) => !EVIDENCE.includes(e))) errors.push(`${key}.provides has ${e}, which is not ${EVIDENCE.join(' or ')}`)
    }
    const notify = step.show?.notify
    if (notify !== undefined) {
      if (!isStrings(notify)) errors.push(`${key}.show.notify must be a list`)
      else for (const m of notify.filter((m) => !MOMENTS.includes(m))) errors.push(`${key}.show.notify has ${m}, which is not ${MOMENTS.join(' or ')}`)
    }
    errors.push(...autonomyErrors(step.autonomy, `${key}.autonomy`))
    const templates = [['run', step.run], ['show.text', step.show?.text], ['show.label', step.show?.label],
      ['show.card.question', step.show?.card?.question], ['show.card.cost', step.show?.card?.cost]] as const
    for (const [field, template] of templates) {
      if (template === undefined) continue
      if (typeof template !== 'string') {
        errors.push(`${key}.${field} must be a string`)
        continue
      }
      const paths = templatePaths(template)
      for (const path of paths.filter((p) => !isPath(p))) errors.push(`${key}.${field} has the unknown path {${path}}`)
      errors.push(...stateTriggerPaths(paths, field, (p) => `{${p}}`))
    }
    const keepOpen = step.show?.keepOpen
    if (keepOpen !== undefined && typeof keepOpen !== 'boolean') errors.push(`${key}.show.keepOpen must be true or false`)
  }
  return errors
}
