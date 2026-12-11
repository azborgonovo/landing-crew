// The sources: the signal kinds that the engine asks of them, and the checks of their manifests.
import { readFileSync } from 'node:fs'
import { isObject, type Source, type SourceManifest, type Step } from '../core/index.ts'
import { signalTrigger, stepSignalKinds } from '../steps/index.ts'
import { stepObjects } from './steps.ts'

export type Sources = Record<string, Source>

/** The kinds that the state machine reads to follow a unit past review. */
const DELIVERY_SIGNALS = ['change.merged', 'deploy.succeeded', 'deploy.unavailable']

/** The signal kinds of the trigger of a step. */
export const triggerSignals = (step: Step): string[] =>
  [signalTrigger(step)?.signal ?? []].flat()

/** The signal kinds that the enabled steps use, and the delivery kinds when units go past review. */
export const signalKinds = (steps: Record<string, Step>, goal: string): string[] =>
  [...new Set([...stepSignalKinds(steps), ...(goal === 'IN_REVIEW' ? [] : DELIVERY_SIGNALS)])]

export const sourceOn = (source: Source): boolean => source.enabled !== false && !!source.program

function readManifest(file: string): SourceManifest {
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as unknown
  if (!isObject(manifest) || !isObject(manifest.signals)) throw new Error('it has no signals object')
  return manifest as unknown as SourceManifest
}

/**
 * The manifests that cannot be read, and each step whose signal is in no manifest of an enabled
 * source. `path` resolves the path of a manifest.
 */
export function manifestWarnings(sources: Sources, steps: Record<string, Step>, path: (file: string) => string): string[] {
  const warnings: string[] = []
  const declared = new Set<string>()
  for (const [name, source] of Object.entries(sources)) {
    if (!sourceOn(source) || !source.manifest) continue
    try {
      for (const kind of Object.keys(readManifest(path(source.manifest)).signals)) declared.add(kind)
    } catch (err) {
      warnings.push(`sources.${name}.manifest ${source.manifest} cannot be read: ${(err as Error).message}`)
    }
  }
  for (const [id, step] of Object.entries(stepObjects(steps))) {
    if (step.enabled === false) continue
    for (const kind of triggerSignals(step).filter((k) => !declared.has(k))) {
      warnings.push(`steps.${id}.on.signal ${kind} is in no manifest of an enabled source`)
    }
  }
  return warnings
}
