// The composition root: builds the engine from the configuration, with a process client for each
// configured adapter, and registers the projections that the Engine API serves.
import { join } from 'node:path'
import { PROJECTIONS, type Health } from '../api/index.ts'
import { openCards } from '../autonomy/index.ts'
import { codePath, configErrors, defaults, enabledKinds, expandHome, signalKinds, sourceOn, stepObjects, unitGoal, type Config } from '../config/index.ts'
import { buildModel, projectUnits } from '../delivery/index.ts'
import { readLeases, runViews } from '../dispatch/index.ts'
import type { Engine } from '../loop/index.ts'
import { inputPort, notifyPort, runtimePort, type InputPort } from '../ports/index.ts'
import { planModel, stepSignalKinds } from '../steps/index.ts'
import { Store } from '../store/index.ts'

export function deliveryConfig(config: Config): Engine['delivery'] {
  return {
    goal: unitGoal(config),
    enabledKinds: enabledKinds(config.steps),
    trackerName: config.tracker.name,
    keyPattern: config.tracker.keyPattern,
    prodEnvironments: config.codeHost.prodEnvironments,
    provides: Object.fromEntries(Object.entries(config.steps).flatMap(([id, step]) => (step.provides ? [[id, step.provides]] : []))),
    deployStuckMin: config.delivery.deployStuckMin,
    watchWindowMin: config.delivery.watchWindowMin,
    flags: config.delivery.flags,
    ownSteps: Object.keys(config.steps).filter((id) => !Object.hasOwn(defaults.steps, id)),
    signalKinds: stepSignalKinds(config.steps)
  }
}

export function registerProjections(store: Store, config: Config, now: () => string): void {
  const delivery = deliveryConfig(config)
  store.registerProjection(PROJECTIONS.units, (events) => {
    const at = now()
    const model = buildModel(events, delivery)
    return projectUnits(model, at, delivery, planModel(model, at, { delivery, steps: config.steps }))
  })
  store.registerProjection(PROJECTIONS.cards, (events) => openCards(events))
  store.registerProjection(PROJECTIONS.runs, (events) => runViews(events))
  store.registerProjection(PROJECTIONS.health, (events): Health => ({ runtime_broken: readLeases(events).runtimeBroken }))
}

export function buildEngine(loaded: Config, dir: string): Engine {
  const config = { ...loaded, steps: stepObjects(loaded.steps) }
  const store = new Store(dir)
  const now = () => new Date().toISOString()
  registerProjections(store, config, now)
  const call = { timeoutMs: config.adapterTimeoutSec * 1000, env: { LANDING_CREW_ADAPTER_STATE: join(store.stateDir, 'adapters') } }
  const on = (kind: string) => enabledKinds(config.steps).includes(kind)
  const program = (port: string): string | null => (config.adapters[port] ? codePath(config.adapters[port]!) : null)

  // The default sources keep the names of the ports, because Intake keeps each cursor under the name.
  const defaultOptions: Record<string, () => Record<string, unknown> | null> = {
    codeHost: () => ({
      bot_username: config.codeHost.botUsername,
      bot_summary_marker: config.codeHost.botSummaryMarker,
      settle_min: config.codeHost.settleMin,
      review_min_threads: config.codeHost.reviewMinThreads,
      rebase_behind_min: config.codeHost.rebaseBehindMin,
      prod_environments: config.codeHost.prodEnvironments,
      include_drafts: config.codeHost.includeDrafts
    }),
    tracker: () => (on('triage') && config.tracker.triageQuery
      ? { name: config.tracker.name, triage_query: config.tracker.triageQuery, triage_done_marker: config.tracker.triageDoneMarker }
      : null),
    workstation: () => ({ root: expandHome(config.codeHost.root) })
  }
  const kinds = signalKinds(config.steps, unitGoal(config))
  const inputs: InputPort[] = []
  for (const [name, source] of Object.entries(config.sources)) {
    if (!sourceOn(source)) continue
    const options = Object.hasOwn(defaultOptions, name) ? defaultOptions[name]!() : source.options ?? {}
    if (options) inputs.push(inputPort(name, codePath(source.program), options, call, kinds))
  }
  const runtime = program('runtime')
  const notify = program('notify')
  return {
    store,
    now,
    delivery: deliveryConfig(config),
    steps: config.steps,
    autonomy: {
      steps: config.steps,
      promoteAfter: config.autonomy.promoteAfter,
      precedentDays: config.autonomy.precedentDays,
      decisionExpiryMin: config.decisionExpiryMin,
      actionRules: config.autonomy.actionRules,
      guardTtlSec: config.guardTtlSec,
      guardScope: [expandHome(config.automationsWorktree)]
    },
    dispatch: {
      steps: config.steps,
      maxRunning: config.maxRunning,
      closeAfterIdleMin: config.closeAfterIdleMin,
      releaseLockAfterMin: config.releaseLockAfterMin,
      jobTimeoutMin: config.jobTimeoutMin,
      blockedNotifyMin: config.blockedNotifyMin,
      workdir: expandHome(config.automationsWorktree),
      reportDir: join(expandHome(config.automationsWorktree), '.landing-crew', 'reports'),
      runtimeName: runtime ? runtime.replace(/^.*adapters\/([^/]+)\/.*$/, '$1') : 'none'
    },
    inputs,
    runtime: runtime ? runtimePort(runtime, {
      outcome_pattern: config.outcome.pattern,
      outcome_model: config.outcome.model,
      outcome_prompt_file: codePath(config.outcome.promptFile),
      outcome_summary_prompt_file: config.outcome.summaryPromptFile ? codePath(config.outcome.summaryPromptFile) : ''
    }, call) : null,
    notify: notify ? notifyPort(notify, { timeoutMs: 15_000 }) : null,
    configErrors: configErrors(loaded)
  }
}
