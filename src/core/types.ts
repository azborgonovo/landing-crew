// The types that the engine modules share. Each module owns the payloads of its own event types;
// the Store sees only the envelope.

/** An ISO 8601 time in UTC, such as `2026-12-07T10:00:00.000Z`. */
export type Instant = string

/**
 * A neutral reference: `change:<host>/<repo>#<n>`, `commit:<sha>`, `item:<tracker>/<key>`,
 * `deploy:<env>@<sha>`, `branch:<host>/<repo>@<branch>`, `unit:<id>`, `lease:<id>`.
 */
export type Ref = string

export interface Envelope<P = unknown> {
  id: string
  type: string
  at: Instant
  refs: Ref[]
  payload: P
}

/** What an input adapter reports. `data` holds the fields of one signal kind. */
export interface Signal {
  id: string
  source: string
  kind: string
  refs: Ref[]
  actor: string
  at: Instant
  data?: Record<string, unknown>
}

export interface SignalReceived {
  signal: Signal
  /** True for the signals of an adapter's first poll: they describe the past and start no work. */
  baseline: boolean
  caused_by?: string
}

export interface Intent {
  id: string
  kind: string
  unit: string
  repo: string | null
  url: string | null
  refs: Ref[]
  /** The ids of the signals that this intent answers. A started or skipped run consumes them. */
  signals: string[]
  caused_by: string | null
  /** Why the intent exists, for people: `pipeline 9 failed: lint`. */
  reason: string
  /** Facts that change the verdict of the intent: `ask` when the `autonomy.askWhen` of its step holds. */
  facts?: Record<string, boolean>
  /** The value of each path in the `run` of the step, such as `signal.data.env`. Dispatch fills the prompt with them. */
  vars?: Record<string, string>
  /** The name of the intent for people: the `show.label` of its step, filled. */
  label?: string
  /** The words of the decision card of the intent: the `show.card` of its step, filled. */
  card?: { question?: string; cost?: string }
}

export type VerdictLevel = 'auto' | 'ask' | 'wait'

/** A trigger on a signal. Its modifiers are a closed list. */
export interface SignalTrigger {
  signal: string | string[]
  /** Only the latest signal of the kind on the target counts. */
  latest?: boolean
  /** A signal older than the last run on the target does not count, unless that run deferred it. */
  freshSinceRun?: boolean
  /** A planned intent of one of these steps replaces this step on the same target. */
  supersededBy?: string[]
  /**
   * The conditions on the signal hold on the latest pending signal: all pending signals fold into one
   * intent. Else the step skips them all.
   */
  latestDecides?: boolean
}

/** A trigger that fires once each time a unit enters a state, after `for` minutes. */
export interface StateTrigger {
  state: string
  for?: number
}

/** Conditions by path, such as `signal.data.env`. All of them must hold. */
export type Where = Record<string, unknown>

export type StepMoment = 'planned' | 'started' | 'needs_input' | 'finished' | 'failed'

/** One capability: it connects a signal or a unit state to an agent session. */
export interface Step {
  description: string
  /** True when it is not set. */
  enabled?: boolean
  on?: SignalTrigger | StateTrigger
  where?: Where
  target?: 'change' | 'item' | 'unit'
  /** The prompt that starts the session. A step with no run starts nothing. */
  run?: string
  /** `bare`: the prompt is only a slash command, so the session runs alone. */
  session?: 'chain' | 'alone' | 'bare'
  /** Sorts the steps that share one chained session. */
  order?: number
  autonomy?: {
    /** `auto` starts the session, and `ask` opens a decision card first. A step with no start asks. */
    start?: 'auto' | 'ask'
    /** A run of an `auto` step asks when these conditions hold. */
    askWhen?: Where
    /** The most sessions for one target in one UTC day. */
    dailyLimit?: number
  }
  show?: {
    label?: string
    text?: string
    notify?: StepMoment[]
    /** A finished run waits for you to mark it complete. */
    keepOpen?: boolean
    card?: { question?: string; cost?: string }
  }
  /** The evidence that a successful run gives to the state machine, such as `verified`. */
  provides?: string[]
}

/** A program that reports signals, with the poll contract of an input port. */
export interface Source {
  /** The path of the program. An empty path turns the source off. */
  program: string
  /** The options that the engine sends on each poll. */
  options?: Record<string, unknown>
  /** The path of the `source.json` file that declares the signals of the source. */
  manifest?: string
  /** True when it is not set. */
  enabled?: boolean
}

/** The signal kinds of a source, with the title and the JSON type of each data field. */
export interface SourceManifest {
  signals: Record<string, { data?: Record<string, { title: string; type: string }> }>
}

export interface Verdict {
  intent_id: string
  level: VerdictLevel
  decision_id?: string
}

export interface DecisionCard {
  id: string
  unit: string
  question: string
  options: string[]
  default: string
  expires_at: Instant
  cost_if_wrong: string
  diff_excerpt: string
  precedent: string | null
  url: string | null
  source: 'intent' | 'run'
  intent_id?: string
  lease?: string
  question_id?: string
}

export interface UnitView {
  id: string
  /** A unit with the role `signal` has no lifecycle: its state and goal are `NONE`. */
  role: 'author' | 'reviewer' | 'item' | 'signal'
  title: string
  state: string
  goal: string
  refs: Ref[]
  urls: string[]
  /** The URL of the work item, when the unit has one. */
  item_url: string | null
  next_intent: string | null
  /** The name of the next step: the `show.label` of its intent, or its kind. Null when no intent is next. */
  label: string | null
  stuck_since: Instant | null
  /** Your own work on the branch, or an open run on another change of the unit, holds the next run back. */
  blocked: { reason: string; since: Instant } | null
  paused: boolean
  mark: string | null
}

export interface RunView {
  lease: string
  unit: string
  kinds: string[]
  /** The name of the run: the label of each intent, or its kind, joined with ` + `. */
  label: string
  url: string | null
  reason: string
  spec: string
  handle: string
  runtime: string
  started_at: Instant
  /** review: the run finished, and it waits for you to review it and mark it complete. */
  status: 'working' | 'needs_input' | 'review' | 'finished' | 'failed' | 'unknown'
  status_since: Instant
  outcome: string | null
  /** What the run asks you, while its status is needs_input. */
  question: string | null
  /** While the run waits for you: where the work stands. After it finished: what it did. Null when the runtime gave none. */
  summary: string | null
  /** The evidence links from the report of the run. */
  evidence: EvidenceLink[]
}

/** An adapter that fails answers `{error: {kind, detail}}` and exits with a non-zero code. */
export type AdapterErrorKind = 'auth' | 'unavailable' | 'invalid'

export class AdapterError extends Error {
  kind: AdapterErrorKind
  constructor(kind: AdapterErrorKind, detail: string) {
    super(detail)
    this.kind = kind
  }
}

/** Dispatch writes these run events. Autonomy and Delivery read them, so their payloads are a contract. */
export interface RunStarted {
  lease: string
  unit: string
  kinds: string[]
  intents: string[]
  signals: string[]
  repo: string | null
  url: string | null
  reason: string
  spec: string
  /** The skill command of each kind. */
  skills: Record<string, string>
  handle: string
  runtime: string
  /** The name of the run. An older run has none, and its kinds name it. */
  label?: string
  /** The signals of the other intents of the unit, which wait for a later run. */
  deferred?: string[]
}

/** A link that backs what a run reports. */
export interface EvidenceLink {
  label: string
  url: string
}

/** What the agent of a run reports in the file that the spec of the run names. */
export interface RunReport {
  status: 'succeeded' | 'failed' | 'needs_input'
  /** Only in reports of older runs. The runtime now writes the summary of a run. */
  summary?: string
  /** What the run asks you. A report with the status needs_input must have it. */
  question?: string
  evidence?: EvidenceLink[]
  /** Named facts for the state machine, such as `traffic: none` from a verify run. */
  facts?: Record<string, string>
}

export interface RunFinished {
  lease: string
  outcome: 'succeeded' | 'failed'
  evidence: string
  /** Two short sentences on what the run did, when the runtime gave them. */
  summary?: string
  /** True when the run is of a kind that waits for you to review it and mark it complete. */
  review?: boolean
  /** The report of the run, when its agent wrote a valid one. */
  report?: RunReport
}

export interface RunNeedsInput {
  lease: string
  unit: string
  url: string | null
  question_id: string
  text: string
  summary?: string
  /** The report of the run, when its agent wrote a valid one. */
  report?: RunReport
}

export interface DecisionAnswered {
  id: string
  option: string
  by: string
}

