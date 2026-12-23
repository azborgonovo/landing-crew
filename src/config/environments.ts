// The checks of the keys for shared environments: the failure patterns and the quiet hours.
import { isObject, isStrings, WEEKDAYS, type Step } from '../core/index.ts'
import { meets } from '../steps/index.ts'
import { triggerSignals } from './sources.ts'
import { stepObjects } from './steps.ts'

/** The causes that the code host adapter finds without a pattern. */
const BUILT_IN_CAUSES = ['own', 'shared', 'none']
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

const compiles = (make: () => unknown): boolean => {
  try {
    make()
    return true
  } catch {
    return false
  }
}
export const isPattern = (v: unknown): boolean => typeof v === 'string' && compiles(() => new RegExp(v))

export function patternErrors(patterns: unknown): string[] {
  const key = 'codeHost.failurePatterns'
  if (!isObject(patterns)) return [`${key} must be an object`]
  return Object.entries(patterns).flatMap(([cause, pattern]) => [
    ...(BUILT_IN_CAUSES.includes(cause) ? [`${key}.${cause} is a cause that the code host already reports`] : []),
    ...(pattern && isPattern(pattern) ? [] : [`${key}.${cause} is not a regular expression`])
  ])
}

function windowErrors(window: unknown, key: string, stepIds: string[]): string[] {
  if (!isObject(window)) return [`${key} must be an object`]
  const errors: string[] = []
  const { from, to, timezone, days, steps } = window
  if (typeof from !== 'string' || !TIME.test(from)) errors.push(`${key}.from must be a time from 00:00 to 23:59`)
  if (typeof to !== 'string' || !(TIME.test(to) || to === '24:00')) errors.push(`${key}.to must be a time from 00:00 to 24:00`)
  if (from === to) errors.push(`${key}.from and to must differ: a whole day is 00:00 to 24:00`)
  if (timezone !== undefined && (typeof timezone !== 'string' || !compiles(() => new Intl.DateTimeFormat('en-US', { timeZone: timezone })))) {
    errors.push(`${key}.timezone is not a time zone`)
  }
  if (days !== undefined && !(isStrings(days) && days.every((d) => WEEKDAYS.includes(d)))) errors.push(`${key}.days must be a list of ${WEEKDAYS.join(', ')}`)
  for (const field of ['repos', 'steps', 'causes']) if (window[field] !== undefined && !isStrings(window[field])) errors.push(`${key}.${field} must be a list of names`)
  if (isStrings(steps)) for (const id of steps.filter((s) => !stepIds.includes(s))) errors.push(`${key}.steps has ${id}, which is not a step`)
  return errors
}

export const quietErrors = (windows: unknown, stepIds: string[]): string[] =>
  Array.isArray(windows) ? windows.flatMap((w, i) => windowErrors(w, `quietHours[${i}]`, stepIds)) : ['quietHours must be a list']

/** The causes that no enabled step takes, so nobody sees their failures. */
export function causeWarnings(patterns: Record<string, string>, steps: Record<string, Step>): string[] {
  const conditions = Object.values(stepObjects(steps))
    .filter((step) => step.enabled !== false && triggerSignals(step).includes('ci.failed'))
    .map((step) => step.where ?? {})
  const taken = (cause: string) => conditions.some((where) => !Object.hasOwn(where, 'signal.data.cause') || meets(where['signal.data.cause'], cause))
  return Object.keys(patterns).filter((cause) => !taken(cause))
    .map((cause) => `codeHost.failurePatterns has the cause ${cause}, which no enabled step takes, so its failures start nothing and notify nobody`)
}
