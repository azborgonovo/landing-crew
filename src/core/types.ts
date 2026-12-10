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
  /** Facts that change the class of the intent, such as `shared_branch`. */
  facts?: Record<string, boolean>
}

export type VerdictLevel = 'act' | 'act_and_report' | 'propose' | 'wait'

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
  role: 'author' | 'reviewer' | 'item'
  title: string
  state: string
  goal: string
  refs: Ref[]
  urls: string[]
  /** The URL of the work item, when the unit has one. */
  item_url: string | null
  next_intent: string | null
  stuck_since: Instant | null
  /** Your own work on the branch holds the next run back. */
  blocked: { reason: string; since: Instant } | null
  paused: boolean
  mark: string | null
}

export interface RunView {
  lease: string
  unit: string
  kinds: string[]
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
  /** Where the work stands and what it waits for, while its status is needs_input and the runtime gave one. */
  summary: string | null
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
  /** The skill command of each kind, so trust is kept for each (kind, repository, skill). */
  skills: Record<string, string>
  handle: string
  runtime: string
}

export interface RunFinished {
  lease: string
  outcome: 'succeeded' | 'failed'
  evidence: string
  /** True when the run is of a kind that waits for you to review it and mark it complete. */
  review?: boolean
}

export interface RunNeedsInput {
  lease: string
  unit: string
  url: string | null
  question_id: string
  text: string
  summary?: string
}

export interface DecisionAnswered {
  id: string
  option: string
  by: string
}

export interface ActionRule {
  tool: string
  pattern?: string
  path?: string
  class: number
  reason: string
}
