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

The CodeHost, Tracker, and Workstation ports are input ports. Each entry in `sources` is an input port, as [CONFIGURATION.md](CONFIGURATION.md#sources) describes. An input port has one request:

```json
{ "op": "poll", "since_cursor": <the cursor of the last answer, or null>, "kinds": [ ... ], "options": { ... } }
```

`kinds` lists the signal kinds that the engine uses. A source can skip the work for the other kinds. It can also report them, and the engine keeps them.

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
| `refs` | Neutral refs, as [ARCHITECTURE.md](ARCHITECTURE.md#the-event-log) describes. Any ref type is allowed, such as `alert:alerts.example/1`. |
| `actor` | The user name of the person, or `self` for your own account. |
| `at` | The UTC time when it happened. |
| `data` | The facts. A field name must not name the product. |

A signal about a merge request carries the change data of the merge request in `data.change`, as the CodeHost signals below do. Else the signal reaches only the item and unit targets of its unit, and not the target of the merge request.

A signal must not name the product in its kind, its refs, or the names of its data fields.

### The manifest of a source

A source can have a manifest: a `source.json` file next to its program. The manifest declares the signal kinds of the source, and the data fields of each kind. `landing-crew install --check` uses it to check the steps.

```json
{
  "signals": {
    "alert.fired": {
      "data": {
        "title": { "title": "The title of the alert", "type": "string" },
        "severity": { "title": "low, high or critical", "type": "string" }
      }
    }
  }
}
```

Each data field has a `title`, and a `type`: `string`, `number`, `boolean`, `object`, or `array`. Each default adapter has a manifest. The contract tests check that each signal of a default adapter is in its manifest.

### CodeHost

The adapter is `adapters/gitlab/main.ts`, with the manifest `adapters/gitlab/source.json`. Its options are `bot_username`, `bot_summary_marker`, `settle_min`, `review_min_threads`, `rebase_behind_min`, `prod_environments`, `include_drafts`, `failure_patterns`, and `quiet_hours`. `failure_patterns` comes from [`codeHost.failurePatterns`](CONFIGURATION.md#failures-of-a-shared-environment). `quiet_hours` comes from [`quietHours`](CONFIGURATION.md#quiet-hours), and the adapter uses only the `causes` of a window. Without `include_drafts`, the adapter reports no reviews, threads or review requests on draft merge requests.

The adapter reads `kinds` to find what to look for:

| Kinds | What it looks for |
|---|---|
| `review.requested` | Review requests, and the merge or close of each merge request that you review. |
| `change.needs_rebase` | Merge requests that need a rebase. |
| `ci.failed` | Failed pipelines. |
| `review.submitted` or `review.bot_unmatched` | Reviews and threads. |
| `change.merged`, `deploy.succeeded`, or `deploy.unavailable` | Merges and deploys. |
| `change.opened` or `change.closed` | The merge requests assigned to you. Each row above, except the first, also reports them. |

A request with no `kinds` fails with the error `invalid`. The adapter does not read the option `wants` of earlier versions.

A `change` is `{ ref, url, repo, branch, title, mine, draft }`.

| Kind | Data | When |
|---|---|---|
| `change.opened` | `change` | A merge request is assigned to you. |
| `change.closed` | `change` | Your merge request closed with no merge. With `review.requested`, a merge request that you review also closed with no merge, and its `change.mine` is false. |
| `change.needs_rebase` | `change`, `sha`, `shared` | Your merge request needs a rebase. If other people pushed to the branch, `shared` is true. |
| `ci.failed` | `change`, `pipeline`, `sha`, `failed_jobs`, `cause`, `detail` | The latest pipeline failed. `cause` is `own`, `shared` (the target branch fails the same way), `none`, or a cause of `failure_patterns`. Only a cause of `failure_patterns` has a `detail`, the log line that matched. |
| `review.submitted` | `change`, `reason`, `threads` | A person or the bot left unresolved threads. |
| `review.bot_unmatched` | `change` | The bot posted a review that the adapter cannot read. |
| `review.requested` | `change` | Somebody requests your review. |
| `change.merged` | `change`, `sha`, `merged_at` | Your merge request merged. With `review.requested`, a merge request that you review also merged, and its `change.mine` is false. |
| `deploy.succeeded` | `change`, `env`, `sha` | The environment `env` runs the merge commit. Delivery counts it only if `env` is in `codeHost.prodEnvironments`. |
| `deploy.unavailable` | `change`, `env`, `reason` | The project has no deploy to the production environment. |

### Tracker

The adapter is `adapters/jira/main.ts`, with the manifest `adapters/jira/source.json`. Its options are `name`, `triage_query`, and `triage_done_marker`.

| Kind | Data | When |
|---|---|---|
| `item.created` | `item` (`key`, `url`, `title`), `triaged` | The query finds a work item. If it has a triage comment, `triaged` is true. |

### Workstation

The adapter is `adapters/workstation/main.ts`, with the manifest `adapters/workstation/source.json`. Its option is `root`, the folder of the clones. It reports a change of state only.

| Kind | Data | When |
|---|---|---|
| `workspace.dirty` | `reason` | Uncommitted work is on a branch. |
| `workspace.clean` | `reason` | The branch has no uncommitted work again. |
| `agent.active` | `reason` | An agent of your own runs on a branch. |
| `agent.gone` | `reason` | The agent stopped. |

The ref of each signal is `branch:<host>/<repo>@<branch>`.

## AgentRuntime

The adapter is `adapters/orca/main.ts`. Each request also holds `options`: `outcome_pattern`, `outcome_model`, `outcome_prompt_file`, `outcome_summary_prompt_file`, and `finish_hold_min`.

| Request | Answer | Meaning |
|---|---|---|
| `{ "op": "start", "spec", "workdir", "title", "report_path" }` | `{ "handle" }` | Starts a run: one agent session in `workdir`, with the spec as its first prompt. You answer its questions in that session. `report_path` is optional. It is the file where the spec asks the agent to write its report. The runtime makes the folder of the file, and deletes the file when the run closes. |
| `{ "op": "poll", "handle" }` | a run state | Gives the state of the run. |
| `{ "op": "stop", "handle" }` | `{ "ok": true }` | Closes the run. If the run is still open after the close, it fails with `unavailable`. |
| `{ "op": "transcript", "handle" }` | `{ "text" }` | Gives the transcript of the run. |
| `{ "op": "sweep", "workdir", "keep", "idle_min" }` | `{ "sessions" }` | Closes each idle agent session in `workdir` that no handle in `keep` owns, and that had no output for `idle_min` minutes. Each session is `{ title, text, closed }`, where `text` is its transcript. |
| `{ "op": "strays", "workdir", "keep" }` | `{ "sessions" }` | Lists each agent session in `workdir` that no handle in `keep` owns, and closes nothing. Each session is `{ title, idle_min }`, where `idle_min` is the minutes since its last output. |
| `{ "op": "ready" }` | `{ "ok": true }` | If the runtime is not ready, it fails with `unavailable`. |

A run state has these fields:

| Field | Meaning |
|---|---|
| `state` | `working`, `needs_input`, `done`, `lost`, `stopped`, or `unknown`. A run that ended its turn but waits for its own background work is `working`. `lost` means that the run stopped, but the runtime lost its window, so nobody can answer it. The engine closes a lost run at once. |
| `outcome` | For `done`: `succeeded` or `failed`. |
| `evidence` | For `done`: the last message of the agent. |
| `summary` | Optional, for `done`: two short sentences that say what the run did. |
| `question` | For `needs_input`: `{ id, text, summary? }`. `text` is what the run asks. `summary` is optional: two short sentences that say where the work stands and what the run waits for. The `id` stays the same while the same question waits. If the run was `working` in between, the engine counts the same `id` as a new question. |
| `report` | Optional. The report that the agent wrote, if the runtime read a valid one. |

A report is a JSON object with these fields:

| Field | Meaning |
|---|---|
| `status` | `succeeded`, `failed`, or `needs_input`. |
| `question` | What the run asks you. A report with the status `needs_input` must have it. |
| `evidence` | Optional. A list of links that back the result of the run. Each link is `{ label, url }`, and `url` starts with `http://` or `https://`. |
| `facts` | Optional. Names that map to text values, for the engine. A verify run that saw no traffic in production writes `"traffic": "none"`. |

A report of an older run can also have `summary`, and the engine shows it for that run. A runtime uses a report only if all fields are valid. Else it uses its own way to tell the state of the run. The engine reads the `report` only to show the run and to read its facts. The `state` and the `outcome` decide what the engine does.

The Orca adapter also does these things:

- It starts each run as a plain Claude terminal with `orca agent launch`. It keeps the `report_path` of the run.
- Before the start, it makes the folder of the report file. If the file is in the work folder, it adds the top folder of the file to the git exclude file of the work folder, once. It finds that file with `git rev-parse --git-path info/exclude`, so a work folder that is a git worktree works too. When the run stops or closes, it deletes the report file.
- Orca can see activity in a terminal whose session waits, for example when the screen redraws. So a run that asked a question stays at `needs_input` while its saved Claude session shows no new turn. A finished run counts as `working` during such activity, because you can be typing a reply.
- When the terminal is idle, it reads the report file first. If the report is valid, the report gives the state, with the two exceptions for background work and API errors below, and the adapter does not call the outcome model. The `question` of the report gives the question `text`. For a finished run, the last message of the agent in the saved Claude session gives the `evidence`. A report describes only the stop that wrote it. So the adapter ignores the report and reads the terminal, as below, in two cases. You typed a message in the session after the report file changed, or the session started background work after that change and the work still runs. A last message that ends in a question mark also overrides a report that says the run finished.
- If the run has no valid report, the adapter reads the terminal. A finished run and a run that waits for you look the same in a terminal, so it reads the end of the terminal with `outcome_pattern`, or asks `outcome_model` with `outcome_prompt_file`. The model reads the last message of the agent from the saved Claude session, or the end of the terminal if it finds no saved session. Tool output above a finished report can look like an open problem to the model.
- If the last message ends in a question mark, the run waits for you, and the adapter does not call the model. Else the model answers INPUT, WAIT, or DONE. WAIT means that the session goes on after its own background work.
- The saved Claude session shows which background commands, monitors, and subagents started and did not end. While one of them runs, the run is `working` even if a report, the pattern, or the model says that it finished, because the end of the work wakes the session. A question still gives `needs_input`. If none runs, WAIT counts as a question. A command that never ends, such as a server, holds back a finished run for `finish_hold_min` minutes after the last record of the session. The wiring sets it to `jobTimeoutMin`. A run that waits with no end also reaches you through `jobTimeoutMin`.
- If the session stopped on an API error, the run waits for you, and the `question` gives the error. Claude Code already retried, and in most cases nothing else wakes the session. The adapter does not type in the session, because Orca advises against it. The `id` comes from the error, so each error asks once. If background work still runs, or the error is a usage limit, the run is `working`, because the session goes on by itself. An API error after a report with the status `succeeded` or `failed` also counts, but a reported question stays.
- If the model answers INPUT, the adapter asks a second time. If the model answers WAIT or DONE, or INPUT two times, the adapter keeps the verdict for that message and that prompt. A change to the prompt file makes the model read the message again. In all other cases, the run waits for you, and the next poll asks again. A failed call counts as INPUT for that poll.
- For the `question`, it takes the recap of Claude when it shows one. Else it takes the start of the last message of the agent. The `id` stays the same when Claude shows its recap later.
- If `outcome_summary_prompt_file` is set, it asks `outcome_model` for the `summary` once per question, and once for a finished run. This applies with a report and without one. The model reads the task of the run and the last turns of its saved session, and writes at most 160 characters without links. If that call fails, the run state has no `summary`, and the next poll tries again.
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

## Session scope

The engine writes `state/session-scope.json` on each tick. The plugin reads it when an agent changes status.

| Field | Meaning |
|---|---|
| `workspaces` | The folders whose agents the engine follows. A status change of an agent in one of them starts `landing-crew tick --follow-only`. |

## Engine API

The panel and the CLI call the Engine API through `landing-crew api <call> [json]`. The answer is `{ "ok": true, ... }`, or `{ "ok": false, "error" }`.

| Call | Arguments | Answer |
|---|---|---|
| `status` | `all` | `units`, `decisions`, `runs`, `health`, `last_tick`. Each run also has `item_url`, the work item of its unit. While the run waits for you, `summary` is the summary of its question. After the run finished, it is the summary of its report. Else it is `null`. `evidence` is the list of links of that report, or an empty list. Each run has `label`: the `show.label` of each step of the run, or the step id, joined with ` + `. Each unit has `label`: the `show.label` of its next intent, or its kind, or `null` if no intent is next. With `all`, `units` holds every unit, and not only the active ones. |
| `list_units` | `all` | `units` |
| `list_decisions` | none | `decisions` |
| `list_runs` | none | `runs` |
| `answer` | `id`, `option`, `by` | `event` |
| `pause`, `resume` | `unit` | `event` |
| `retry` | `unit`, a unit at `DEPLOYED` or `VERIFYING` | `event` |
| `stop` | `lease` | `event` |
| `complete` | `lease`, a run with the status `review` | `event` |
| `close` | `lease`, a run with the status `finished` | `event` |
| `repair_runtime` | none | `event` |
