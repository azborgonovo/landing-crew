// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

export interface Card {
  id: string
  question: string
  options: string[]
  default: string
  expires_at: string
  cost_if_wrong: string
  diff_excerpt: string
  url: string | null
  /** The unit that the step belongs to. */
  unit: string
}

export interface Unit {
  id: string
  title: string
  state: string
  mark: string | null
  stuck_since: string | null
  blocked: { reason: string; since: string } | null
  paused: boolean
  urls: string[]
  item_url: string | null
}

export interface Run {
  lease: string
  unit: string
  kinds: string[]
  /** The name of the run, from the labels of its steps. Absent from an engine that names no run. */
  label?: string
  url: string | null
  handle: string
  /** Whether Orca still has an open terminal for the run. Absent when the plugin could not ask Orca. */
  session_open?: boolean
  status: string
  status_since: string
  outcome: string | null
  started_at: string
  reason: string
  /** What the run asks you, while its status is needs_input. */
  question: string | null
  /** While the run waits for you: where the work stands. After it finished: what it did. */
  summary?: string | null
  /** The links that back the summary, from the report of the run. Absent from an engine that keeps no report. */
  evidence?: { label: string; url: string }[]
  item_url: string | null
}

export interface Status {
  ok: boolean
  error?: string
  units?: Unit[]
  decisions?: Card[]
  runs?: Run[]
  health?: { runtime_broken: string | null }
  /** When the engine last followed the sessions, in a full tick or a follow-only tick. */
  last_tick?: string | null
}

declare module 'orca' {
  interface PluginPanelEvents {
    /** The engine status changed: a tick ran, or the engine took an answer, a stop, a completion, a close or a retry. */
    'inbox.changed': Record<string, never>
  }
  interface PluginRequests {
    /** The engine status, from `landing-crew api status`. */
    'inbox.status': { output: Status }
    /** Answers the card of a step that waits to start, through `landing-crew api answer`. */
    'inbox.answer': { input: { id: string; option: string }; output: { ok: boolean; error?: string } }
    /** Starts the planning of a paused unit again, through `landing-crew api resume`. */
    'inbox.resume': { input: { unit: string }; output: { ok: boolean; error?: string } }
    /** Asks the engine to stop a run, through `landing-crew api stop`. */
    'inbox.stop': { input: { lease: string }; output: { ok: boolean; error?: string } }
    /** Marks a run that waits for your review complete, through `landing-crew api complete`. */
    'inbox.complete': { input: { lease: string }; output: { ok: boolean; error?: string } }
    /** Closes the session of a completed run, through `landing-crew api close`. */
    'inbox.close': { input: { lease: string }; output: { ok: boolean; error?: string } }
    /** Starts one follow-only tick. The panel reloads when the tick rewrites the projections. */
    'inbox.follow': { output: { ok: boolean; error?: string } }
    /** Brings the Orca terminal of a run to the front. `closed` says that Orca no longer has the terminal. */
    'inbox.focus': { input: { handle: string }; output: { ok: boolean; closed?: boolean; error?: string } }
  }
}
