# Architecture

This document explains how landing-crew works: the modules, the event log, the state of a work unit, and the parts that run outside the engine.

## The parts

landing-crew has three parts:

- **The engine** in `src/`. A clock runs it every 5 minutes as `landing-crew tick`. It holds all the logic, and it names no product.
- **The adapters** in `adapters/`. Each adapter is a program that talks to one product, such as GitLab or Orca. The engine runs it with one JSON request on stdin, and reads one JSON answer on stdout. [PORTS.md](PORTS.md) gives each contract.
- **The Orca plugin** in `plugin/`. It holds the guard and the Landing crew panel. It reads files that the engine writes, and it calls the engine through the `landing-crew api` command. When an agent in the work folder changes status, it runs `landing-crew tick --follow-only`, so the engine sees a waiting session at once.

## The modules of the engine

Each module is a folder in `src/`. A module imports another module only through its `index.ts`. `tests/boundaries.test.ts` enforces this rule.

| Module | Folder | What it does |
|---|---|---|
| Event store | `src/store/` | Keeps the event log, the lock, the projections, and the shared files. |
| Intake | `src/intake/` | Runs the input adapters, refuses bad answers, drops duplicates, and marks the signals that a run caused. |
| Delivery | `src/delivery/` | Builds each work unit from the events, finds its state, and plans the next intents. |
| Autonomy | `src/autonomy/` | Gives each intent a verdict: act, act and report, propose, or wait. It opens decision cards and writes the guard rules. |
| Dispatch | `src/dispatch/` | Starts a run for each approved intent through the runtime adapter, and follows each open run until it closes. |
| Reconcile loop | `src/loop/` | Runs one tick: the lock, then Intake, Delivery, Autonomy, and Dispatch, in that order. |
| Engine API | `src/api/` | The one interface for the CLI and the panel: lists, status, answers, guard approvals, pause, and stop. |

These folders support the modules:

- `src/core/` holds the shared types, the ids, and the shape tests of each contract.
- `src/config/` holds the default configuration and reads `landing-crew.local.json`.
- `src/ports/` holds the interface of each port, and the client that runs an adapter program.
- `src/wiring/` builds the engine from the configuration.
- `src/cli/` holds the `landing-crew` command.

## The event log

The engine keeps one file, `state/events.jsonl`. Each line is one event, and the engine only adds lines. Each event has the same envelope:

| Field | Meaning |
|---|---|
| `id` | A UUID. |
| `type` | What happened, such as `signal.received` or `run.started`. |
| `at` | The UTC time when the engine wrote the event. |
| `refs` | Neutral references to the things that the event is about. |
| `payload` | The data of the event. The store does not read it. |

A ref names a thing without the name of a product. These are the forms:

| Ref | Thing |
|---|---|
| `change:<host>/<repo>#<n>` | A merge request. |
| `commit:<sha>` | A commit. |
| `item:<tracker>/<key>` | A work item. |
| `deploy:<env>@<sha>` | A deploy. |
| `branch:<host>/<repo>@<branch>` | A branch. |
| `lease:<id>` | A run. |
| `unit:`, `pipeline:`, `workspace:` | The other things. |

Each module finds its state again from the log on each tick. The projections in `state/projections/` are copies for fast reads. If you delete them, the engine builds them again from the log.

Only one process writes at a time. A writer takes the lock file `state/engine.lock` first. A tick that finds the lock busy skips its turn. A lock whose process is gone, or that is older than 30 minutes, is stale, and the next writer takes it.

## One tick

1. The loop takes the lock. If the configuration has an error, the tick stops before it acts.
2. Intake runs each input adapter with its last cursor. It adds a `signal.received` event for each new signal.
3. Delivery reads all events, finds the state of each unit, and plans the intents.
4. Autonomy gives each intent a verdict, opens and closes decision cards, and writes `state/guard-rules.json`.
5. Dispatch sends each answer to its run, and follows each open run. Then it starts a run for each intent with the verdict act or act and report.
6. The loop saves the projections and the time of the tick, and sends the notifications.

A step that fails stops the tick. The events of the earlier steps stay in the log, and the next tick goes on from them.

`landing-crew tick --follow-only` and `landing-crew close-finished` run steps 4 and 5 only. They write the guard rules, follow the open runs, and close finished runs. They read no signals and start no run.

### The baseline

The first poll of an adapter has no cursor. Intake marks the signals of that poll as the baseline, and a baseline signal starts no work. So the first tick after the install starts no session for old merge requests.

### Signals that landing-crew caused

An adapter reports the actor `self` for an action of your own account. A run can cause such a signal while it holds the target, or up to 30 minutes after it closes. In that case, Intake adds `caused_by` with the lease of the run. For example, a pipeline that fails after a run of `/fix-failing-pipeline` does not start the same fix again at once. The daily limits stop a loop.

## The work unit

A work unit is one change of the product, from the work item to production. It holds the work item and every merge request for it. A merge request whose branch or title names a work item key, such as `PROJ-12`, belongs to the unit of that work item. Else it has a unit of its own. A review request on the merge request of another person makes a separate unit with the role reviewer.

These are the states of a unit, in order:

| State | Meaning |
|---|---|
| `NEW` | The unit has a work item with no acceptance criteria. |
| `DEFINED` | The work item has acceptance criteria. |
| `DECIDED` | The approach is decided. No adapter reports a decision, so the engine does not set this state. |
| `IN_REVIEW` | A merge request is open. |
| `MERGED` | All merge requests merged, and one or more are not in production. |
| `DEPLOYED` | Production runs every change. |
| `VERIFYING` | A verify run is at work, or it found no traffic on the change yet. |
| `VERIFIED` | The verify run found the change working in production. |
| `RELEASED` | The feature flag is on, or the unit has no flag. |
| `ANNOUNCED` | The change was announced, or the announce step is off. |
| `CLOSED` | The watch window passed with no regression. |

There are two more states:

- `REGRESSED`: a regression was found, or a change was reverted. The mark says which, and whether it came after `CLOSED`.
- `ABANDONED`: every merge request of the unit closed without a merge.

The goal of a unit is the state where it stops. If `delivery.goal` is `auto` and the verify skill is set, the goal is `VERIFIED`. If `delivery.goal` is `auto` and the verify skill is empty, the goal is `DEPLOYED`. A reviewer unit stops at the merge or the close of the merge request.

A production environment is an available environment with a name in `codeHost.prodEnvironments`. A unit at `MERGED` with no deploy of a production environment gets the mark `no production deploy`. A unit that stays at `MERGED` longer than `delivery.deployStuckMin` goes into one notification each day.

## The intents

Delivery plans these intent kinds:

| Kind | When |
|---|---|
| `review` | Somebody requests your review. |
| `rebase` | Your merge request needs a rebase. The latest signal wins. |
| `fix-ci` | The latest pipeline failed because of your change. A pending rebase replaces it. A failure that the target branch has too is skipped with a notification. |
| `address-comments` | A person or the review bot left unresolved threads. |
| `triage` | The query finds a work item with no triage comment. |
| `verify` | The change is in production for `delivery.verifyAfterMin`. Each deploy gets one verify run. After `landing-crew retry`, the unit gets one more, and the engine forgets the verify runs before the retry. |
| `release`, `announce`, `close`, `open-regression` | The later steps of the delivery. They are off by default. |

An intent has a stable id that comes from its kind, its unit, and its signals. So a second tick plans the same intent with the same id, and Dispatch starts it once.

## Autonomy

Each intent kind has a blast class from 1 to 7 in `autonomy.classes`. A rebase of a branch that other people pushed to is class 4.

The verdict comes from these rules, in order:

1. A kind with no class waits, and the engine logs a warning.
2. A class of 5 or more always proposes: it opens a decision card.
3. An answer to the same kind and repository in the last 90 days is a precedent. The engine follows it for classes below 5.
4. Else the trust level applies. It starts at `autonomy.startLevels`, rises one level after `autonomy.promoteAfter` clean outcomes in a row, and drops one level after a failure above class 2. Trust counts per kind, repository and skill command.

A decision card holds a question, the options `run` and `skip`, the default option `skip`, and what goes wrong with the wrong answer. A card with no answer takes its default after `decisionExpiryMin`. The first answer wins. A card whose intent leaves the plan closes.

A run asks its questions in its own session, and you answer there. The engine makes no card for such a question, and it sends nothing to the run. A card that a run asked in an earlier version stays in the log, but it is not open.

### The guard

Autonomy writes `state/guard-rules.json` on each tick, before Dispatch acts. The file holds rules only: no classes, trust, or precedent. Each rule has a match on the tool, the command or the path, and a verdict: allow, ask, or deny. The first rule that matches wins.

The guard in the Orca plugin reads the file on each tool call of an agent in the automations worktree. It denies a call in these conditions:

- The file is missing, cannot be read, has an unknown version, or is older than `guardTtlSec`.
- The rule is deny.
- The rule is ask. The reason tells the agent to explain the call in its session, and to end its turn. It also gives the command that you type to approve the call: `! landing-crew allow <guard-call>`. The `guard-call` is a hash of the tool and its input.

`landing-crew allow` adds a `guard.allowed` event, and writes the snapshot at once. The snapshot then allows that exact call for 24 hours, and the agent repeats the call. The first rule of each snapshot denies an agent call to `landing-crew allow` or `landing-crew answer`, so an agent cannot approve its own call. A command that you type with `!` is not a tool call, so the guard does not see it.

## Dispatch

Dispatch takes a lease on a unit for each run. A unit has one lease at a time. Each run is one plain agent session, with the spec as its first prompt. A run can chain more than one kind in one session, in this order: rebase, fix-ci, address-comments. A review runs alone, because its skill starts only from a bare slash command.

Dispatch does not start a run in these conditions:

- Your own uncommitted work or open agent is on the branch.
- The kind reached its daily limit for the merge request.
- `maxRunning` runs are at work.
- Another run started in the same repository in this tick.
- The runtime adapter answered in an unknown shape. Fix the adapter, then run `landing-crew repair-runtime`.

For each open run, Dispatch asks the runtime for its state on each tick. A finished run closes after `closeAfterIdleMin`, and its transcript goes to `logs/transcripts/`. A failed run stays open for you to read. A finished run of a kind in `keepOpenKinds` gets the status `review`: it stays open until you mark it complete with the `complete` call. Then it closes `closeAfterIdleMin` after you marked it. A failed run, a run in review, and a run that waits for you close after `releaseLockAfterMin` without activity. A run that the runtime lost closes at once, because nobody can answer it. If you close a session yourself, Dispatch releases its lease on the next tick. It sends a notification only when the session closed while it was at work.

After it follows the open runs, Dispatch asks the runtime to close each idle agent session in the work folder that no open run owns. For example, Orca can resume a closed session on its own. Such a session closes after `closeAfterIdleMin` minutes with no output, and its transcript goes to `logs/transcripts/untracked-*.txt`. Do not start your own sessions in the work folder, because the sweep closes them too.

## The files

| File | Who writes it | What it holds |
|---|---|---|
| `state/events.jsonl` | the engine | The event log. |
| `state/projections/*.json` | the engine | The units, cards, runs, and health, for the API. |
| `state/meta/*.json` | the engine | The cursors of the adapters and the time of the last tick. |
| `state/guard-rules.json` | the engine | The guard rules snapshot. |
| `state/adapters/` | the adapters | Their own files, such as the runs of the Orca adapter. `state/adapters/orca/sessions/` holds the saved Claude session of each closed run. |
| `logs/landing-crew.log` | the engine | One line for each action. |
| `logs/clock.log` | the clock job | The output of each tick. |
| `logs/transcripts/` | the engine | The transcript of each closed run. |
