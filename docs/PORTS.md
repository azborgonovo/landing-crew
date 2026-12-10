# Ports

A port is the contract between the engine and one outside product. An adapter is a program that fulfills one port for one product. This document gives the contract of each port.

If you change a contract, update its table here, and the contract tests in `tests/adapters.test.ts`.

## How the engine calls an adapter

The engine starts the adapter program once for each request. It writes one JSON request on stdin, and reads one JSON answer on stdout. A program whose name ends in `.ts` or `.js` runs on the same Node as the engine.

The engine sets these environment variables:

| Variable | Meaning |
|---|---|
| `LANDING_CREW_ADAPTER_STATE` | A folder where the adapter can keep its own files. |
| `LANDING_CREW_BIN_<NAME>` | Optional. A program that replaces the CLI `<name>`, such as `glab`. The tests use it. |

An adapter that fails writes this answer, and exits with a code that is not 0:

```json
{ "error": { "kind": "auth", "detail": "glab is not logged in" } }
```

| Kind | Meaning | What the engine does |
|---|---|---|
| `auth` | The login is missing or expired. | Skips the adapter for this tick, and logs the detail. |
| `unavailable` | The product did not answer, or the call timed out. | Skips the adapter for this tick. |
| `invalid` | The request or the answer has the wrong shape. | Skips an input adapter. For the runtime, it stops all starts until `repair-runtime`. |

An adapter that takes longer than `adapterTimeoutSec` counts as `unavailable`.

## Input ports

The CodeHost, Tracker, and Workstation ports are input ports. They have one request:

```json
{ "op": "poll", "since_cursor": <the cursor of the last answer, or null>, "options": { ... } }
```

The answer holds a new cursor and a list of signals:

```json
{ "cursor": <any JSON value>, "signals": [ <signal>, ... ] }
```

The engine keeps the cursor, and gives it back on the next poll. If the answer has the wrong shape, the engine keeps the old cursor, so no signal is lost.

Each signal has these fields:

| Field | Meaning |
|---|---|
| `id` | A stable id. The engine drops a signal whose id it already has. |
| `source` | The name of the adapter. |
| `kind` | What happened, such as `change.opened`. |
| `refs` | Neutral refs, as [ARCHITECTURE.md](ARCHITECTURE.md#the-event-log) describes. |
| `actor` | The user name of the person, or `self` for your own account. |
| `at` | The UTC time when it happened. |
| `data` | The facts. A field name must not name the product. |

A signal must not name the product in its kind, its refs, or the names of its data fields.

### CodeHost

The adapter is `adapters/gitlab/main.ts`. Its options are `wants` (which signals to look for), `bot_username`, `bot_summary_marker`, `settle_min`, `review_min_threads`, `rebase_behind_min`, and `prod_environments`.

A `change` is `{ ref, url, repo, branch, title, mine, draft }`.

| Kind | Data | When |
|---|---|---|
| `change.opened` | `change` | A merge request is assigned to you. |
| `change.closed` | `change` | Your merge request closed with no merge. |
| `change.needs_rebase` | `change`, `sha`, `shared` | Your merge request needs a rebase. If other people pushed to the branch, `shared` is true. |
| `ci.failed` | `change`, `pipeline`, `sha`, `failed_jobs`, `cause` | The latest pipeline failed. `cause` is `own`, `shared` (the target branch fails the same way), or `none`. |
| `review.submitted` | `change`, `reason`, `threads` | A person or the bot left unresolved threads. |
| `review.bot_unmatched` | `change` | The bot posted a review that the adapter cannot read. |
| `review.requested` | `change` | Somebody requests your review. |
| `change.merged` | `change`, `sha`, `merged_at` | Your merge request merged. |
| `deploy.succeeded` | `change`, `env`, `sha` | Production runs the merge commit. |
| `deploy.unavailable` | `change`, `env`, `reason` | The project has no deploy to the production environment. |

### Tracker

The adapter is `adapters/jira/main.ts`. Its options are `name`, `triage_query`, and `triage_done_marker`.

| Kind | Data | When |
|---|---|---|
| `item.created` | `item` (`key`, `url`, `title`), `triaged` | The query finds a work item. If it has a triage comment, `triaged` is true. |

### Workstation

The adapter is `adapters/workstation/main.ts`. Its option is `root`, the folder of the clones. It reports a change of state only.

| Kind | Data | When |
|---|---|---|
| `workspace.dirty` | `reason` | Uncommitted work is on a branch. |
| `workspace.clean` | `reason` | The branch has no uncommitted work again. |
| `agent.active` | `reason` | An agent of your own runs on a branch. |
| `agent.gone` | `reason` | The agent stopped. |

The ref of each signal is `branch:<host>/<repo>@<branch>`.

## AgentRuntime

The adapter is `adapters/orca/main.ts`. Each request also holds `options`: `outcome_pattern`, `outcome_model`, `outcome_prompt_file`, and `outcome_summary_prompt_file`.

| Request | Answer | Meaning |
|---|---|---|
| `{ "op": "start", "spec", "workdir", "title" }` | `{ "handle" }` | Starts a run: one agent session in `workdir`, with the spec as its first prompt. You answer its questions in that session. |
| `{ "op": "poll", "handle" }` | a run state | Gives the state of the run. |
| `{ "op": "stop", "handle" }` | `{ "ok": true }` | Closes the run. If the run is still open after the close, it fails with `unavailable`. |
| `{ "op": "transcript", "handle" }` | `{ "text" }` | Gives the transcript of the run. |
| `{ "op": "sweep", "workdir", "keep", "idle_min" }` | `{ "sessions" }` | Closes each idle agent session in `workdir` that no handle in `keep` owns, and that had no output for `idle_min` minutes. Each session is `{ title, text, closed }`, where `text` is its transcript. |
| `{ "op": "strays", "workdir", "keep" }` | `{ "sessions" }` | Lists each agent session in `workdir` that no handle in `keep` owns, and closes nothing. Each session is `{ title, idle_min }`, where `idle_min` is the minutes since its last output. |
| `{ "op": "ready" }` | `{ "ok": true }` | If the runtime is not ready, it fails with `unavailable`. |

A run state has these fields:

| Field | Meaning |
|---|---|
| `state` | `working`, `needs_input`, `done`, `lost`, `stopped`, or `unknown`. `lost` means that the run stopped, but the runtime lost its window, so nobody can answer it. The engine closes a lost run at once. |
| `outcome` | For `done`: `succeeded` or `failed`. |
| `evidence` | For `done`: the report of the run. |
| `question` | For `needs_input`: `{ id, text, summary? }`. `text` is what the run asks. `summary` is optional: two short sentences that say where the work stands and what the run waits for. The `id` stays the same while the same question waits. |

The Orca adapter also does these things:

- It starts each run as a plain Claude terminal with `orca agent launch`. A finished run and a run that waits for you look the same in a terminal, so it reads the end of the terminal with `outcome_pattern`, or asks `outcome_model` with `outcome_prompt_file`. The model reads the last message of the agent from the saved Claude session, or the end of the terminal if it finds no saved session. Tool output above a finished report can look like an open problem to the model.
- If the model answers INPUT, the adapter asks a second time. If the model answers DONE, or INPUT two times, the adapter keeps the verdict for that message and that prompt. A change to the prompt file makes the model read the message again. In all other cases, the run waits for you, and the next poll asks again. A failed call counts as INPUT for that poll.
- For the `question`, it takes the recap of Claude when it shows one. Else it takes the start of the last message of the agent. The `id` stays the same when Claude shows its recap later.
- If `outcome_summary_prompt_file` is set, it asks `outcome_model` for the `summary` once per question. The model reads the task of the run and the last turns of its saved session, and writes at most 160 characters without links. If that call fails, the question has no `summary`, and the next poll tries again.
- A `worker:<id>` handle from an earlier version is followed until it closes. No new worker starts.
- A terminal whose tab you closed still runs, so the adapter follows it like any other terminal. It never reports `lost`.
- If a close with `--tab` leaves the terminal open, it closes the terminal without `--tab`.
- When a run stops or closes, it moves the saved Claude session of the run to `state/adapters/orca/sessions/`. Else Orca offers to resume it in the work folder.
- The sweep never closes the terminal of an Orca worker, or a session that a tool prompt keeps waiting for you.

## Notify

The adapter is `adapters/notify/main.ts`. It shows a notification on macOS and Linux, and does nothing on other systems.

| Request | Answer |
|---|---|
| `{ "op": "notify", "title", "text" }` | `{ "ok": true }` |

## Clock

The clock runs `landing-crew tick` every 5 minutes. `adapters/clock/install.ts` writes a launchd job on macOS. On other systems, it prints the job to add. The clock has no JSON contract.

## Guard

The engine writes `state/guard-rules.json` on each tick. The guard reads it on each tool call.

| Field | Meaning |
|---|---|
| `version` | `1`. The guard denies every call in scope for another version. |
| `generated_at` | The UTC time of the tick. |
| `ttl_s` | The maximum age of the file. The guard denies every call in scope for an older file. |
| `scope.workspaces` | The folders whose agents the guard tests. |
| `rules` | The rules, in order. The first rule that matches wins. |

A rule is `{ "match": { "tool", "args_pattern", "path_pattern", "call" }, "verdict", "reason" }`. Each match field is optional, and each given field must match. `tool`, `args_pattern`, and `path_pattern` are regular expressions. `call` is the hash of one exact tool call. `verdict` is `allow`, `ask`, or `deny`. A call that no rule matches is denied.

The rules come in this order: a deny rule for an agent call to `landing-crew allow` or `landing-crew answer`, an allow rule for each call that you allowed in the last 24 hours, the rules of `autonomy.actionRules`, and an allow rule for every other call.

## Engine API

The panel and the CLI call the Engine API through `landing-crew api <call> [json]`. The answer is `{ "ok": true, ... }`, or `{ "ok": false, "error" }`.

| Call | Arguments | Answer |
|---|---|---|
| `status` | `all` | `units`, `decisions`, `runs`, `health`, `last_tick`. Each run also has `item_url`, the work item of its unit, and `summary`, the summary of its question or `null`. With `all`, `units` holds every unit, and not only the active ones. |
| `list_units` | `all` | `units` |
| `list_decisions` | none | `decisions` |
| `list_runs` | none | `runs` |
| `answer` | `id`, `option`, `by` | `event` |
| `pause`, `resume` | `unit` | `event` |
| `retry` | `unit`, a unit at `DEPLOYED` or `VERIFYING` | `event` |
| `stop` | `lease` | `event` |
| `complete` | `lease`, a run with the status `review` | `event` |
| `allow` | `call`, the 16 hexadecimal characters of a `guard-call` | `event` |
| `repair_runtime` | none | `event` |
