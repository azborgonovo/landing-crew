// One tick: take the Store lock, run Intake, Delivery, Autonomy and Dispatch in that order, and
// append the events of each step before the next one reads them. A step that fails stops the tick.
import { type Envelope, type Instant, type Intent, type Step } from '../core/index.ts'
import { judge, type AutonomyPolicy } from '../autonomy/index.ts'
import type { DeliveryConfig } from '../delivery/index.ts'
import { dispatch, type DispatchConfig } from '../dispatch/index.ts'
import { intake } from '../intake/index.ts'
import type { InputPort, NotifyPort, RuntimePort } from '../ports/index.ts'
import { plan } from '../steps/index.ts'
import { LAST_TICK, LockBusyError, type Store } from '../store/index.ts'

export interface Engine {
  store: Store
  now: () => Instant
  delivery: DeliveryConfig
  steps: Record<string, Step>
  autonomy: AutonomyPolicy
  /** The work folders whose agents the plugin follows. */
  sessionScope: string[]
  dispatch: DispatchConfig
  inputs: InputPort[]
  runtime: RuntimePort | null
  notify: NotifyPort | null
  /** Reasons why the configuration cannot work. A tick with any stops before it acts. */
  configErrors: string[]
}

export interface TickOptions {
  /** Follow the open runs and start nothing, as close-finished does. */
  followOnly?: boolean
  closeAfterIdleMin?: number
  lockWaitMs?: number
}

export interface TickResult {
  status: 'done' | 'skipped'
  appended: number
}

/** The plugin reads this file to tell which agent status changes belong to a run. */
export const SESSION_SCOPE_FILE = 'session-scope.json'

export async function tick(engine: Engine, options: TickOptions = {}): Promise<TickResult> {
  const { store } = engine
  if (engine.configErrors.length) throw new Error(`Stopped: ${engine.configErrors.join('; ')} in the configuration`)
  try {
    return await store.withLock(() => runSteps(engine, options), options.lockWaitMs ?? 0)
  } catch (err) {
    if (err instanceof LockBusyError) {
      store.log('Skipped the tick: another tick or command holds the engine lock')
      return { status: 'skipped', appended: 0 }
    }
    throw err
  }
}

async function runSteps(engine: Engine, options: TickOptions): Promise<TickResult> {
  const { store } = engine
  const now = engine.now()
  const log = (line: string) => store.log(line)
  const events = store.read()
  store.warnings.forEach(log)
  const appended: Envelope[] = []
  const add = (list: Envelope[]) => {
    store.append(list)
    events.push(...list)
    appended.push(...list)
  }

  let intents: Intent[] = []
  if (!options.followOnly) {
    const cursors = store.getMeta<Record<string, unknown>>('cursors') ?? {}
    const taken = await intake({ ports: engine.inputs, events, now, cursors, log })
    add(taken.events)
    store.setMeta('cursors', taken.cursors)

    const planned = plan(events, now, { delivery: engine.delivery, steps: engine.steps })
    add(planned.events)
    intents = planned.intents
  }

  const judged = judge(intents, events, now, engine.autonomy, { planned: !options.followOnly })
  judged.warnings.forEach(log)
  add(judged.events)
  store.publish(SESSION_SCOPE_FILE, { workspaces: engine.sessionScope })

  const dispatchConfig = options.closeAfterIdleMin === undefined
    ? engine.dispatch
    : { ...engine.dispatch, closeAfterIdleMin: options.closeAfterIdleMin }
  add(await dispatch({
    verdicts: judged.verdicts, intents, events, now, config: dispatchConfig, runtime: engine.runtime, log,
    saveTranscript: (name, text) => void store.saveTranscript(name, text),
    followOnly: options.followOnly ?? false
  }))

  store.saveProjections(events)
  store.setMeta(LAST_TICK, now)
  await sendNotices(engine, appended)
  return { status: 'done', appended: appended.length }
}

async function sendNotices(engine: Engine, appended: Envelope[]): Promise<void> {
  if (!engine.notify) return
  for (const e of appended) {
    if (e.type !== 'notice.requested') continue
    const { title, text } = e.payload as { title: string; text: string }
    try {
      await engine.notify.notify(title, text)
    } catch (err) {
      engine.store.log(`Could not show the notification "${title}": ${(err as Error).message}`)
    }
  }
}
