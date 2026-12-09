import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaults, type Config } from './defaults.ts'

export { defaults, type Config } from './defaults.ts'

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

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function merge(base: unknown, local: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(local)) return local
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(local)) out[key] = key in base ? merge(base[key], value) : value
  return out
}

export function loadConfig(dir: string = dataDir()): Config {
  const file = join(dir, LOCAL_FILE)
  if (!existsSync(file)) return structuredClone(defaults)
  let local: unknown
  try {
    local = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`)
  }
  if (!isPlainObject(local)) throw new Error(`${file} must hold one JSON object`)
  return merge(structuredClone(defaults), local) as Config
}

/** The reasons why the configuration cannot work. Empty when it can. */
export function configErrors(config: Config): string[] {
  const errors: string[] = []
  for (const [kind, command] of Object.entries(config.skills)) {
    if (command !== '' && !command.includes('{url}')) errors.push(`skills.${kind} has no {url}`)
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

/** The state where units stop: VERIFIED with a verify skill, else DEPLOYED. */
export function unitGoal(config: Config): string {
  if (config.delivery.goal !== 'auto') return config.delivery.goal
  return config.skills.verify && config.enabledKinds.includes('verify') ? 'VERIFIED' : 'DEPLOYED'
}
