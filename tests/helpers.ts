import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AutonomyPolicy } from '../src/autonomy/index.ts'
import { defaults } from '../src/config/index.ts'
import { envelope, stableId, type Envelope, type Instant, type Signal, type SignalReceived } from '../src/core/index.ts'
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
  verifyAfterMin: 60,
  deployStuckMin: 2880,
  watchWindowMin: 1440,
  flags: false,
  ...over
})

export const policy = (over: Partial<AutonomyPolicy> = {}): AutonomyPolicy => ({
  classes: defaults.autonomy.classes,
  startLevels: defaults.autonomy.startLevels,
  promoteAfter: 3,
  precedentDays: 90,
  decisionExpiryMin: 60,
  actionRules: defaults.autonomy.actionRules,
  skills: defaults.skills,
  guardTtlSec: 900,
  guardScope: ['/work/automations'],
  ...over
})

export const dispatchConfig = (over: Partial<DispatchConfig> = {}): DispatchConfig => ({
  skills: { ...defaults.skills, verify: '/verify {url}' },
  bareCommandKinds: ['review'],
  unchainableKinds: [],
  maxRunning: 3,
  closeAfterIdleMin: 30,
  keepOpenKinds: ['address-comments'],
  releaseLockAfterMin: 1440,
  jobTimeoutMin: 90,
  dailyLimits: { 'fix-ci': 2, 'address-comments': 3 },
  blockedNotifyMin: 30,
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
  at?: Instant; refs?: string[]; repo?: string | null; url?: string | null; handle?: string
} = {}): Envelope {
  return envelope('run.started', options.at ?? at(0), options.refs ?? [`lease:${lease}`], {
    lease, unit, kinds, intents: [], signals, repo: options.repo ?? null, url: options.url ?? null, reason: '', spec: '',
    skills: Object.fromEntries(kinds.map((k) => [k, defaults.skills[k] ?? ''])), handle: options.handle ?? `h-${lease}`,
    runtime: 'fake', report: true
  }, stableId('run', lease))
}

export const runFinished = (lease: string, outcome: 'succeeded' | 'failed', evidence = '', when: Instant = at(1), review = false): Envelope =>
  envelope('run.finished', when, [`lease:${lease}`], { lease, outcome, evidence, ...(review ? { review } : {}) })

export const runCompleted = (lease: string, when: Instant): Envelope => envelope('run.completed', when, [`lease:${lease}`], { lease })

/** An AgentRuntime that answers from a script and records every call. */
export class FakeRuntime implements RuntimePort {
  calls: { op: string; args: unknown[] }[] = []
  polls = new Map<string, RunPoll>()
  swept: StraySession[] = []
  untracked: UntrackedSession[] = []
  sweepError: Error | null = null
  startError: Error | null = null
  pollError: Error | null = null
  private next = 0

  async start(spec: RunSpec): Promise<{ handle: string }> {
    this.calls.push({ op: 'start', args: [spec] })
    if (this.startError) throw this.startError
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
