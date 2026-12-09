// The composition root: builds the engine from the configuration, with a process client for each
// configured adapter, and registers the projections that the Engine API serves.
import { join } from 'node:path'
import { PROJECTIONS, type Health } from '../api/index.ts'
import { openCards } from '../autonomy/index.ts'
import { codePath, configErrors, expandHome, unitGoal, type Config } from '../config/index.ts'
import { projectUnits } from '../delivery/index.ts'
import { readLeases, runViews } from '../dispatch/index.ts'
import type { Engine } from '../loop/index.ts'
import { inputPort, notifyPort, runtimePort, type InputPort } from '../ports/index.ts'
import { Store } from '../store/index.ts'

export function deliveryConfig(config: Config): Engine['delivery'] {
  return {
    goal: unitGoal(config),
    enabledKinds: config.enabledKinds,
    trackerName: config.tracker.name,
    keyPattern: config.tracker.keyPattern,
    verifyAfterMin: config.delivery.verifyAfterMin,
    deployStuckMin: config.delivery.deployStuckMin,
    watchWindowMin: config.delivery.watchWindowMin,
    flags: config.delivery.flags
  }
}

export function registerProjections(store: Store, config: Config, now: () => string): void {
  const delivery = deliveryConfig(config)
  store.registerProjection(PROJECTIONS.units, (events) => projectUnits(events, now(), delivery))
  store.registerProjection(PROJECTIONS.cards, (events) => openCards(events))
  store.registerProjection(PROJECTIONS.runs, (events) => runViews(events))
  store.registerProjection(PROJECTIONS.health, (events): Health => ({ runtime_broken: readLeases(events).runtimeBroken }))
}

export function buildEngine(config: Config, dir: string): Engine {
  const store = new Store(dir)
  const now = () => new Date().toISOString()
  registerProjections(store, config, now)
  const call = { timeoutMs: config.adapterTimeoutSec * 1000, env: { LANDING_CREW_ADAPTER_STATE: join(store.stateDir, 'adapters') } }
  const on = (kind: string) => config.enabledKinds.includes(kind)
  const program = (port: string): string | null => (config.adapters[port] ? codePath(config.adapters[port]!) : null)

  const inputs: InputPort[] = []
  const codeHost = program('codeHost')
  if (codeHost) {
    inputs.push(inputPort('codeHost', codeHost, {
      wants: {
        review: on('review'), rebase: on('rebase'), fix_ci: on('fix-ci'), comments: on('address-comments'),
        delivery: unitGoal(config) !== 'IN_REVIEW'
      },
      bot_username: config.codeHost.botUsername,
      bot_summary_marker: config.codeHost.botSummaryMarker,
      settle_min: config.codeHost.settleMin,
      review_min_threads: config.codeHost.reviewMinThreads,
      rebase_behind_min: config.codeHost.rebaseBehindMin,
      prod_environments: config.codeHost.prodEnvironments
    }, call))
  }
  const tracker = program('tracker')
  if (tracker && on('triage') && config.tracker.triageQuery) {
    inputs.push(inputPort('tracker', tracker, {
      name: config.tracker.name, triage_query: config.tracker.triageQuery, triage_done_marker: config.tracker.triageDoneMarker
    }, call))
  }
  const workstation = program('workstation')
  if (workstation) {
    inputs.push(inputPort('workstation', workstation, { root: expandHome(config.codeHost.root) }, call))
  }
  const runtime = program('runtime')
  const notify = program('notify')
  return {
    store,
    now,
    delivery: deliveryConfig(config),
    autonomy: {
      classes: config.autonomy.classes,
      startLevels: config.autonomy.startLevels,
      promoteAfter: config.autonomy.promoteAfter,
      precedentDays: config.autonomy.precedentDays,
      decisionExpiryMin: config.decisionExpiryMin,
      actionRules: config.autonomy.actionRules,
      skills: config.skills,
      guardTtlSec: config.guardTtlSec,
      guardScope: [expandHome(config.automationsWorktree)]
    },
    dispatch: {
      skills: config.skills,
      bareCommandKinds: config.bareCommandKinds,
      unchainableKinds: config.unchainableKinds,
      maxRunning: config.maxRunning,
      closeAfterIdleMin: config.closeAfterIdleMin,
      keepOpenKinds: config.keepOpenKinds,
      releaseLockAfterMin: config.releaseLockAfterMin,
      jobTimeoutMin: config.jobTimeoutMin,
      dailyLimits: config.dailyLimits,
      blockedNotifyMin: config.blockedNotifyMin,
      workdir: expandHome(config.automationsWorktree),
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
    configErrors: configErrors(config)
  }
}
