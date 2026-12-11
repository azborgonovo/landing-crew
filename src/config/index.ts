import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isObject } from '../core/index.ts'
import { defaults, type Config } from './defaults.ts'
import { STATES } from '../delivery/index.ts'
import { hasPlaceholder, stateTrigger, stepErrors } from '../steps/index.ts'
import { manifestWarnings } from './sources.ts'
import { limitOwnSteps, merge, oldKeyErrors, stepObjects } from './steps.ts'

export { defaults, type Config } from './defaults.ts'
export { signalKinds, sourceOn } from './sources.ts'
export { enabledKinds, stepObjects, type Steps } from './steps.ts'

export const CODE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const LOCAL_FILE = 'landing-crew.local.json'

/** The folder for the local configuration, state/ and logs/. Tests point it to a temporary folder. */
export const dataDir = (): string => process.env.LANDING_CREW_DATA ?? CODE_DIR

/** The tool folders that `landing-crew install` found, so a command that Orca starts finds the same tools as the clock job. */
export const toolPathFile = (dir: string = dataDir()): string => join(dir, 'state', 'meta', 'tool-path.json')

/** The PATH with each saved tool folder that it lacks put in front. */
export function withToolPath(path: string, dir: string = dataDir()): string {
  const file = toolPathFile(dir)
  if (!existsSync(file)) return path
  let saved: string[]
  try {
    saved = String((JSON.parse(readFileSync(file, 'utf8')) as { path?: unknown }).path ?? '').split(delimiter).filter(Boolean)
  } catch {
    return path
  }
  const have = path.split(delimiter).filter(Boolean)
  return [...saved.filter((d) => !have.includes(d)), ...have].join(delimiter)
}

export const expandHome = (path: string): string =>
  path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path

/** A path in the configuration: `~` is the home folder, and a relative path is inside this clone. */
export const codePath = (path: string): string => {
  const expanded = expandHome(path)
  return isAbsolute(expanded) ? expanded : join(CODE_DIR, expanded)
}

/** The effective configuration: the defaults with the local file merged in. */
export function loadConfig(dir: string = dataDir()): Config {
  const file = join(dir, LOCAL_FILE)
  if (!existsSync(file)) return structuredClone(defaults)
  let local: unknown
  try {
    local = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`)
  }
  if (!isObject(local)) throw new Error(`${file} must hold one JSON object`)
  const config = merge(structuredClone(defaults), local) as Config
  return { ...config, steps: limitOwnSteps(config.steps, defaults.steps) }
}

/** The problems with the sources that do not stop a tick, for `install --check`. */
export const sourceWarnings = (config: Config): string[] => manifestWarnings(config.sources, config.steps, codePath)

/**
 * The state triggers of your own that never fire, because a unit stops at its goal. A warning and not
 * an error, because the goal can change. A review unit has the goal CLOSED, so it can still enter IN_REVIEW.
 */
export function goalWarnings(config: Config): string[] {
  const goal = unitGoal(config)
  const rank = (state: string) => STATES.indexOf(state)
  return Object.entries(stepObjects(config.steps)).flatMap(([id, step]) => {
    const state = stateTrigger(step)?.state
    if (Object.hasOwn(defaults.steps, id) || step.enabled === false || !state) return []
    if (state === 'CLOSED' || state === 'IN_REVIEW' || rank(state) < rank(goal)) return []
    return [`steps.${id}.on.state ${state} is at or past the goal ${goal}, so the step never fires: a unit stops at its goal`]
  })
}

/** The problems that do not stop a tick, for `install --check`. */
export const configWarnings = (config: Config): string[] => [...sourceWarnings(config), ...goalWarnings(config)]

/** The reasons why the configuration cannot work. Empty when it can. */
export function configErrors(config: Config): string[] {
  const errors: string[] = [...oldKeyErrors(config), ...stepErrors(config.steps)]
  for (const [id, step] of Object.entries(stepObjects(config.steps))) {
    if (!step.run) continue
    // A prompt names what the session works on: the target with {url}, or a path such as {signal.data.url}.
    if (!hasPlaceholder(step.run)) errors.push(`steps.${id}.run has no {url}`)
    if (step.autonomy?.class === undefined) errors.push(`steps.${id} has a run and no autonomy.class`)
  }
  const marker = config.tracker.triageDoneMarker
  if (marker === '' || marker.includes('"')) errors.push('tracker.triageDoneMarker is empty or contains a double quote')
  try {
    new RegExp(config.tracker.keyPattern)
  } catch {
    errors.push('tracker.keyPattern is not a regular expression')
  }
  for (const rule of config.autonomy.actionRules) {
    try {
      new RegExp(rule.pattern ?? rule.path ?? '')
      new RegExp(`^(${rule.tool})$`)
    } catch {
      errors.push(`autonomy.actionRules has a bad expression: ${rule.reason}`)
    }
  }
  // The runtime reads the end of every run, of any kind, with the model when no pattern is set.
  const usesModel = config.outcome.pattern === '' && !!config.adapters.runtime
  if (usesModel && !existsSync(codePath(config.outcome.promptFile))) {
    errors.push(`outcome.promptFile ${config.outcome.promptFile} cannot be read`)
  }
  if (config.outcome.summaryPromptFile && !existsSync(codePath(config.outcome.summaryPromptFile))) {
    errors.push(`outcome.summaryPromptFile ${config.outcome.summaryPromptFile} cannot be read`)
  }
  return errors
}

/** The state where units stop: VERIFIED with an enabled step that has a prompt and provides `verified`, else DEPLOYED. */
export function unitGoal(config: Config): string {
  if (config.delivery.goal !== 'auto') return config.delivery.goal
  const verifies = Object.values(stepObjects(config.steps)).some((s) => s.run && s.enabled !== false && s.provides?.includes('verified'))
  return verifies ? 'VERIFIED' : 'DEPLOYED'
}
