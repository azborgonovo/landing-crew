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
  /** The run that asks the question. Only a card that a running session asks has one. */
  lease?: string
}

export interface Unit {
  id: string
  title: string
  state: string
  mark: string | null
  stuck_since: string | null
  paused: boolean
  urls: string[]
}

export interface Run {
  lease: string
  unit: string
  kinds: string[]
  url: string | null
  handle: string
  /** Whether Orca still has an open terminal for the run. Absent when the plugin could not ask Orca. */
  session_open?: boolean
  status: string
  status_since: string
  outcome: string | null
  started_at: string
  reason: string
}

export interface Status {
  ok: boolean
  error?: string
  units?: Unit[]
  decisions?: Card[]
  runs?: Run[]
  health?: { runtime_broken: string | null }
}

declare module 'orca' {
  interface PluginRequests {
    /** The engine status, from `landing-crew api status`. */
    'inbox.status': { output: Status }
    /** Answers one decision card through `landing-crew api answer`. */
    'inbox.answer': { input: { id: string; option: string }; output: { ok: boolean; error?: string } }
    /** Asks the engine to stop a run, through `landing-crew api stop`. */
    'inbox.stop': { input: { lease: string }; output: { ok: boolean; error?: string } }
    /** Brings the Orca terminal of a run to the front. */
    'inbox.focus': { input: { handle: string }; output: { ok: boolean; error?: string } }
  }
}
