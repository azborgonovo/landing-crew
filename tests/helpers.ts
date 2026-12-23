import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AutonomyPolicy } from '../src/autonomy/index.ts'
import { defaults } from '../src/config/index.ts'
import { envelope, stableId, type Envelope, type Instant, type Signal, type SignalReceived, type Step } from '../src/core/index.ts'
import type { DeliveryConfig } from '../src/delivery/index.ts'
import type { DispatchConfig } from '../src/dispatch/index.ts'
import type { RunPoll, RunSpec, RuntimePort, StraySession, UntrackedSession } from '../src/ports/index.ts'
import { Store } from '../src/store/index.ts'

export const T0 = Date.parse('2026-12-01T10:00:00.000Z')
export const at = (min: number): Instant => new Date(T0 + min * 60_000).toISOString()

export const tempDir = (): string => mkdtempSync(join(tmpdir(), 'landing-crew-'))
export const tempStore = (): Store => new Store(tempDir())

export const deliveryConfig = (over: Partial<DeliveryConfig> = {}): DeliveryConfig => ({
  goal: 'CLOSED',
  enabledKinds: ['review', 'rebase', 'fix-ci', 'address-comments', 'triage', 'verify', 'release', 'announce', 'close', 'open-regression'],
  trackerName: 'jira',
  keyPattern: defaults.tracker.keyPattern,
  prodEnvironments: defaults.codeHost.prodEnvironments,
  provides: { verify: ['verified'], announce: ['announced'] },
  deployStuckMin: 2880,
  watchWindowMin: 1440,
  flags: false,
  ownSteps: [],
  signalKinds: [],
  ...over
})

/** The steps with each field of the patch set, one level deep in `autonomy` and `show`. */
export const stepsWith = (patch: Record<string, Partial<Step>>, base: Record<string, Step> = defaults.steps): Record<string, Step> =>
  Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(patch)])].map((id) => {
    const b = base[id], p = patch[id]
    if (!p) return [id, b!]
    return [id, { ...b, ...p, autonomy: { ...b?.autonomy, ...p.autonomy }, show: { ...b?.show, ...p.show } } as Step]
  }))

/** The default steps, with the steps of the lifecycle on. */
export const lateStepsOn = stepsWith({ release: { enabled: true }, announce: { enabled: true }, close: { enabled: true }, 'open-regression': { enabled: true } })

export const policy = (over: Partial<AutonomyPolicy> = {}): AutonomyPolicy => ({
  steps: stepsWith({ merge: { description: 'A step that asks first.', autonomy: { start: 'ask' } } }),
  decisionExpiryMin: 60,
  ...over
})

export const dispatchConfig = (over: Partial<DispatchConfig> = {}): DispatchConfig => ({
  steps: stepsWith({ verify: { run: '/verify {url}' }, 'address-comments': { autonomy: { dailyLimit: 3 } } }),
  maxRunning: 3,
  closeAfterIdleMin: 30,
  releaseLockAfterMin: 1440,
  jobTimeoutMin: 90,
  blockedNotifyMin: 30,
  quietHours: [],
  workdir: '/work/automations',
  runtimeName: 'fake',
  ...over
})

export interface ChangeOpts { n?: number; repo?: string; branch?: string; title?: string; mine?: boolean; draft?: boolean }

export function change(o: ChangeOpts = {}) {
  const repo = o.repo ?? 'gitlab.example/my-group/app'
  const n = o.n ?? 1
  return {
    ref: `change:${repo}#${n}`, url: `https://${repo}/-/merge_requests/${n}`, repo,
    branch: o.branch ?? `feature-${n}`, title: o.title ?? `Change ${n}`, mine: o.mine ?? true, draft: o.draft ?? false
  }
}

let counter = 0
/** A signal.received event. The receipt time is `received`, and the signal time is `at`. */
export function recv(kind: string, data: Record<string, unknown>, options: {
  id?: string; refs?: string[]; received?: Instant; at?: Instant; baseline?: boolean; actor?: string; causedBy?: string
} = {}): Envelope<SignalReceived> {
  const c = data.change as { ref: string } | undefined
  const signal: Signal = {
    id: options.id ?? `test:${kind}:${++counter}`, source: 'test', kind,
    refs: options.refs ?? (c ? [c.ref] : []), actor: options.actor ?? 'someone', at: options.at ?? options.received ?? at(0), data
  }
  return envelope('signal.received', options.received ?? at(0), signal.refs,
    { signal, baseline: options.baseline ?? false, ...(options.causedBy ? { caused_by: options.causedBy } : {}) })
}

export function runStarted(lease: string, unit: string, kinds: string[], signals: string[], options: {
  at?: Instant; refs?: string[]; repo?: string | null; url?: string | null; handle?: string; deferred?: string[]
} = {}): Envelope {
  return envelope('run.started', options.at ?? at(0), options.refs ?? [`lease:${lease}`], {
    lease, unit, kinds, intents: [], signals, repo: options.repo ?? null, url: options.url ?? null, reason: '', spec: '',
    skills: Object.fromEntries(kinds.map((k) => [k, defaults.steps[k]?.run ?? ''])), handle: options.handle ?? `h-${lease}`,
    runtime: 'fake', report: true, ...(options.deferred ? { deferred: options.deferred } : {})
  }, stableId('run', lease))
}

export const runFinished = (lease: string, outcome: 'succeeded' | 'failed', evidence = '', when: Instant = at(1), review = false): Envelope =>
  envelope('run.finished', when, [`lease:${lease}`], { lease, outcome, evidence, ...(review ? { review } : {}) })

export const leaseReleased = (lease: string, when: Instant): Envelope =>
  envelope('lease.released', when, [`lease:${lease}`], { lease, reason: 'finished' })

export const runCompleted = (lease: string, when: Instant): Envelope => envelope('run.completed', when, [`lease:${lease}`], { lease })

export const runCloseRequested = (lease: string, when: Instant): Envelope => envelope('run.close_requested', when, [`lease:${lease}`], { lease })

/** An AgentRuntime that answers from a script and records every call. */
export class FakeRuntime implements RuntimePort {
  calls: { op: string; args: unknown[] }[] = []
  polls = new Map<string, RunPoll>()
  swept: StraySession[] = []
  untracked: UntrackedSession[] = []
  sweepError: Error | null = null
  startError: Error | null = null
  startErrors = new Map<string, Error>()
  pollError: Error | null = null
  private next = 0

  async start(spec: RunSpec): Promise<{ handle: string }> {
    this.calls.push({ op: 'start', args: [spec] })
    if (this.startError) throw this.startError
    for (const [url, error] of this.startErrors) if (spec.title.endsWith(` ${url}`)) throw error
    return { handle: `h${++this.next}` }
  }

  async poll(handle: string): Promise<RunPoll> {
    this.calls.push({ op: 'poll', args: [handle] })
    if (this.pollError) throw this.pollError
    return this.polls.get(handle) ?? { state: 'working' }
  }

  async stop(handle: string): Promise<void> {
    this.calls.push({ op: 'stop', args: [handle] })
  }

  async transcript(handle: string): Promise<string> {
    this.calls.push({ op: 'transcript', args: [handle] })
    return `transcript of ${handle}`
  }

  async sweep(workdir: string, keep: string[], idleMin: number): Promise<StraySession[]> {
    this.calls.push({ op: 'sweep', args: [workdir, keep, idleMin] })
    if (this.sweepError) throw this.sweepError
    return this.swept
  }

  async strays(workdir: string, keep: string[]): Promise<UntrackedSession[]> {
    this.calls.push({ op: 'strays', args: [workdir, keep] })
    return this.untracked
  }

  ops(op: string) {
    return this.calls.filter((c) => c.op === op)
  }
}
