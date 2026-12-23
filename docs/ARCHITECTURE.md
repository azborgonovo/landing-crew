# Architecture

This document explains how the engine works: the modules, the event log, the state of a work unit, and the parts that run outside the engine. It is for people who change the code. For a short introduction, read [How landing-crew works](OVERVIEW.md) first.

## The parts

landing-crew has three parts:

- **The engine** in `src/`. A clock runs it every 5 minutes as `landing-crew tick`. It holds all the logic, and it names no product.
- **The adapters** in `adapters/`. Each adapter is a program that talks to one product, such as GitLab or Orca. The engine runs it with one JSON request on stdin, and reads one JSON answer on stdout. [PORTS.md](PORTS.md) gives each contract.
- **The Orca plugin** in `plugin/`. It holds the Landing crew panel. It reads files that the engine writes, and it calls the engine through the `landing-crew api` command. When an agent in the work folder changes status, it runs `landing-crew tick --follow-only`, so the engine sees a waiting session at once.

## The modules of the engine

Each module is a folder in `src/`. A module imports another module only through its `index.ts`. `tests/boundaries.test.ts` enforces this rule.

| Module | Folder | What it does |
|---|---|---|
| Event store | `src/store/` | Keeps the event log, the lock, the projections, and the shared files. |
| Intake | `src/intake/` | Polls the sources, refuses bad answers, drops duplicates, and marks the signals that a run caused. |
| Delivery | `src/delivery/` | Builds each work unit from the events, and finds its state and the evidence of the state. |
| Steps | `src/steps/` | Plans the intents of the signal triggers and the state triggers of the steps. It reads the units of Delivery. Delivery does not read it. |
| Autonomy | `src/autonomy/` | Gives each intent a verdict: auto, ask, or wait. It opens decision cards. |
| Dispatch | `src/dispatch/` | Starts a run for each approved intent through the runtime adapter, and follows each open run until it closes. |
| Reconcile loop | `src/loop/` | Runs one tick: the lock, then Intake, the planner, Autonomy, and Dispatch, in that order. |
| Engine API | `src/api/` | The one interface for the CLI and the panel: lists, status, answers, pause, stop, and close. |

These folders support the modules:

- `src/core/` holds the shared types, the ids, and the shape tests of each contract.
- `src/config/` holds the default configuration and reads `landing-crew.local.json`. An old key in that file is a configuration error.
- `src/ports/` holds the interface of each port, and the client that runs an adapter program.
- `src/wiring/` builds the engine from the configuration. It gives each module the steps, and the other keys that it reads.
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

A ref names a thing without the name of a product. A ref is `<type>:<id>`. The type is lowercase letters, digits and hyphens, and starts with a letter. The engine knows these types:

| Ref | Thing |
|---|---|
| `change:<host>/<repo>#<n>` | A merge request. |
| `commit:<sha>` | A commit. |
| `item:<tracker>/<key>` | A work item. |
| `deploy:<env>@<sha>` | A deploy. |
| `branch:<host>/<repo>@<branch>` | A branch. |
| `lease:<id>` | A run. |
| `unit:`, `pipeline:`, `workspace:` | The other things. |

A source can use a type of its own, such as `alert:alerts.example/1`.

Each module finds its state again from the log on each tick. The projections in `state/projections/` are copies for fast reads. If you delete them, the engine builds them again from the log.

Only one process writes at a time. A writer takes the lock file `state/engine.lock` first. A tick that finds the lock busy skips its turn. A lock whose process is gone, or that is older than 30 minutes, is stale, and the next writer takes it.

## One tick

1. The loop takes the lock. If the configuration has an error, the tick stops before it acts.
2. Intake polls each enabled source with its last cursor. It adds a `signal.received` event for each new signal.
3. The planner reads all events. Delivery finds the state of each unit. The step evaluator plans the intents of the signal triggers, then of the state triggers.
4. Autonomy gives each intent a verdict, opens and closes decision cards. The loop writes `state/session-scope.json`.
5. Dispatch sends each answer to its run, and follows each open run. Then it starts a run for each intent with the verdict auto.
6. The loop saves the projections and the time of the tick, and sends the notifications.

A step that fails stops the tick. The events of the earlier steps stay in the log, and the next tick goes on from them.

`landing-crew tick --follow-only` and `landing-crew close-finished` run steps 4 and 5 only. They follow the open runs, and close finished runs. They read no signals and start no run.

### The baseline

Intake keeps the cursor of each source under the name of the source. The default sources keep the port names `codeHost`, `tracker`, and `workstation`, so their cursors stay the same.

The first poll of a source has no cursor. Intake marks the signals of that poll as the baseline, and a baseline signal starts no work. So the first tick after the install starts no session for old merge requests. A new source, or a source with a new name, also starts with a baseline.

### Signals that landing-crew caused

An adapter reports the actor `self` for an action of your own account. A run can cause such a signal while it holds the target, or up to 30 minutes after it closes. In that case, Intake adds `caused_by` with the lease of the run. For example, a pipeline that fails after a run of `/fix-failing-pipeline` does not start the same fix again at once. The daily limits stop a loop.

## The work unit

A work unit is one change of the product, from the work item to production. It holds the work item and every merge request for it. A merge request whose branch or title names a work item key, such as `PROJ-12`, belongs to the unit of that work item. Else it has a unit of its own. A review request on the merge request of another person makes a separate unit with the role reviewer.

A signal without the data of a merge request can name a merge request in its refs. If that merge request is already in a unit, the signal goes to that unit, on that merge request. Any other signal that names no merge request and no work item goes to a unit with the role `signal`, but only if an enabled step triggers on its kind. The engine drops the other kinds. The first ref of the signal is the id of this unit, and the unit keeps the signals. A signal unit has no state and no goal: its view shows `NONE` for both. No state trigger fires on it, but a signal trigger can plan an intent on it. The default lists show it while it has a next step, or while you pause it. `landing-crew status --all` always shows it. A signal with no ref has no unit.

The first ref of such a signal can be the ref of a merge request, such as `change:repo#1`. Then the signals of that merge request, with its change data, can arrive later. If so, the unit takes the role that the change gives it, author or reviewer, and keeps the signals that it holds. So the order of the signals does not change the unit.

These are the states of a unit, in order:

| State | Meaning |
|---|---|
| `NEW` | The unit has a work item with no acceptance criteria. |
| `DEFINED` | The work item has acceptance criteria. |
| `DECIDED` | The approach is decided. No adapter reports a decision, so the engine does not set this state. |
| `IN_REVIEW` | A merge request is open. |
| `MERGED` | All merge requests merged, and one or more are not in production. |
| `DEPLOYED` | Production runs every change. |
| `VERIFYING` | A run of a step that provides `verified` is at work, or it found no traffic on the change yet. |
| `VERIFIED` | That run found the change working in production. |
| `RELEASED` | The feature flag is on, a run of a step that provides `released` succeeded, or the unit has no flag. |
| `ANNOUNCED` | The change was announced, or no enabled step provides `announced`. |
| `CLOSED` | The watch window passed with no regression. |

There are two more states:

- `REGRESSED`: a regression was found, or a change was reverted. The mark says which, and whether it came after `CLOSED`.
- `ABANDONED`: every merge request of the unit closed without a merge.

The goal of a unit is the state where it stops. With `delivery.goal` set to `auto`, the goal is `VERIFIED` if an enabled step with a prompt provides `verified`, else `DEPLOYED`. A reviewer unit stops at the merge or the close of the merge request. A `change.merged` or `change.closed` signal of a change that is not yours goes only to its review unit, and it opens no other unit. A new review request on a closed merge request opens its review unit again.

A step adds evidence to the state machine with `provides`, but it never sets the state. A successful run of a step that provides `verified` moves the unit from `DEPLOYED` to `VERIFIED`. If the session of that run closes before the run finishes, the run counts as failed, and the unit goes back to `DEPLOYED` with the mark `verify failed`. If the report of that run has the fact `traffic`, the fact decides: `none` keeps the unit at `VERIFYING`, and any other value lets it pass. If the run has no `traffic` fact, evidence that says "no traffic" or "traffic: none" keeps the unit there. The evidence of a run is the last message of its agent. A successful run of a step that provides `released` moves the unit from `VERIFIED` to `RELEASED`, as a feature flag that turns on does. A successful run of a step that provides `announced` moves the unit from `RELEASED` to `ANNOUNCED`. The default `verify` step provides `verified`, the default `release` step provides `released`, and the default `announce` step provides `announced`. The `release` and `announce` steps are off by default.

A production environment is an available environment with a name in `codeHost.prodEnvironments`. Delivery counts a `deploy.succeeded` signal only if its `env` is in this list. A signal with no `env` counts too. A unit at `MERGED` with no deploy of a production environment gets the mark `no production deploy`. A unit that stays at `MERGED` longer than `delivery.deployStuckMin` goes into one notification each day.

## The steps

A step connects a signal or a unit state to an agent session. Each step plans intents of one kind: the id of the step. [CONFIGURATION.md](CONFIGURATION.md#steps) gives the fields of a step.

The step evaluator in `src/steps/` plans the intents of each step with an `on`. For each target of a unit, it takes the signals of the kinds in `on.signal`. Then it applies the modifiers and the conditions of `where`, and keeps the signals that are not used. These rules hold for every step:

- A baseline signal never triggers a step.
- A signal that a run caused does not trigger a step, unless the `where` of the step names `signal.caused`.
- Each step uses a signal once. Two steps can match the same signal, and each one plans its own intent.
- All pending signals of one step on one target fold into one intent.
- A step with no `run` and no `autonomy.start` plans no intent. It records its signals as skipped. If its `show.notify` has `planned`, it also sends a notification.

The targets of a unit are each of its merge requests, then its work item, then the unit itself. A unit with the role `signal` has only the unit target.

Each target takes its steps in the order of the configuration. So the intents and events of one tick keep their order. The scenario tests in `tests/steps.test.ts` keep the plan of each scenario of `tests/scenarios.ts` the same.

A state trigger fires once each time a unit enters a state, after its delay. Delivery gives the evidence of each entry, and the evaluator plans the intent. The intent holds the ids of that evidence, so its id stays the same on each tick. The rules of a state trigger are in [CONFIGURATION.md](CONFIGURATION.md#state-triggers). The steps of the lifecycle are `verify`, `release`, `announce`, `close`, and `open-regression`. Their state triggers come after the signal triggers of the unit. Delivery also gives the next step `wait` to a unit that waits for evidence from outside: a deploy, the end of a run, or a feature flag.

These are the triggers of the default steps. Each default step has its trigger in the configuration.

| Kind | When |
|---|---|
| `review` | Somebody requests your review. |
| `rebase` | Your merge request needs a rebase. The latest signal wins. |
| `fix-ci` | The latest pipeline failed because of your change. A pending rebase replaces it. The `fix-ci-shared` step skips a failure that the target branch has too, and notifies you. The `fix-ci-none` step records a failure with no failed job in the code as skipped. A failure with a cause of `codeHost.failurePatterns` triggers only a step of your own. |
| `address-comments` | A person or the review bot left unresolved threads. |
| `review-bot-unmatched` | The review bot posted no note that starts with its summary marker. The step skips the signal, and notifies you. |
| `triage` | The query finds a work item with no triage comment. |
| `verify` | The unit is at `DEPLOYED` for 60 minutes. Each deploy gets one verify run. After `landing-crew retry`, the unit gets one more, and the engine forgets the verify runs before the retry. |
| `release` | The unit is at `VERIFIED`: it is verified, and its feature flag is off. It is off by default. |
| `announce` | The unit is at `RELEASED`. It is off by default. |
| `close` | The unit of your merge request is at `CLOSED`, and has a work item. It is off by default. |
| `open-regression` | The unit is at `REGRESSED`. Each new regression or revert gets one run. It is off by default. |

An intent has a stable id that comes from its kind, its unit, and its signals. So a second tick plans the same intent with the same id, and Dispatch starts it once.

A started run uses its signals for each kind of the run. It also records in `deferred` the signals of the other intents of the unit. The `freshSinceRun` modifier does not drop a deferred signal, so the signal stays pending until a run uses it or a step skips it. There is one exception. A step on a merge request drops a signal from before a run on that merge request, because that run can push. A skipped intent uses its signals for its kind. A step that skips signals writes a `unit.trigger_skipped` event with its id in `step`. Another step can still use these signals. The id of the event comes from the unit and the signals. For a step of your own, it also comes from the step id, so two steps that skip the same signals write two events. A default step keeps the id of earlier versions, so an older log folds the same. An older skip event has no `step`, so it uses its signals for every step.

## Autonomy

Autonomy reads the step of each intent kind. The verdict comes from these rules, in order:

1. An intent with a decision card follows the card. The answer `run` gives auto. The answer `skip`, or the default `skip`, gives wait.
2. If the `autonomy.askWhen` of the step holds for the signal of the intent, the verdict is ask. For example, a rebase of a branch that other people pushed to asks, from the `askWhen` of the `rebase` step.
3. If `steps.<kind>.autonomy.start` is `auto`, the verdict is auto.
4. Else the verdict is ask, and Autonomy opens a decision card.

The outcomes of earlier runs do not change a verdict. Each card covers one intent only.

A decision card holds a question, the options `run` and `skip`, the default option `skip`, and what goes wrong with the wrong answer. The `show.card` of the step can give the words of the question and of the cost. It cannot open or close a card. A card with no answer takes its default after `decisionExpiryMin`. The first answer wins. A card whose intent leaves the plan closes.

A run asks its questions in its own session, and you answer there. The engine makes no card for such a question, and it sends nothing to the run.

## Dispatch

Dispatch takes a lease for each run. A run of steps with the target `change` holds one merge request, so each merge request of a unit can have its own session at the same time. A run with a step of the target `item` or `unit` holds the whole unit, and runs alone. [0004](decisions/0004-one-session-per-change.md) gives the reasons. Each run is one plain agent session, with the spec as its first prompt. Dispatch reads the step of each intent kind. The `run` of the step gives the spec. Dispatch fills `{url}` with the URL of the intent, and each other path with the value that the step evaluator found. A run can chain more than one kind in one session:

- The kinds run in the order of `steps.<kind>.order`, from low to high. A kind with no order comes last. The default order is rebase, fix-ci, address-comments, because a rebase starts a new pipeline.
- A kind whose `session` is `alone` or `bare` runs alone. A review is `bare`, because its skill starts only from a bare slash command.
- The chain stops at the first kind that must run alone. That kind waits for a later run.
- A run takes the intents of one URL only. If a unit has intents on two merge requests, each one gets a run of its own.
- If a unit has one merge request, a step on the whole unit can chain onto it. If it has more, that step gets a run of its own.
- The URL whose last run started the longest ago goes first, and a URL with no run goes before it. So new work on one merge request cannot take each free slot from the other one.
- If the start for one URL fails, Dispatch tries the next URL of the unit in the same tick. It tries no other URL when the runtime is not available, or when it answers in an unknown shape.

A step on the whole unit waits while a session of the unit is open, also when the session is finished and waits for your review. The merge requests of the unit wait while a session on the whole unit is open. A waiting step on the whole unit does not hold new sessions on merge requests back.

For such a wait, Dispatch writes one `intent.blocked` event with the leases of the open sessions, and one line in the log. `landing-crew status` shows the reason in the note of the unit. Dispatch writes them again only if the reason changes. It sends no notification for this wait. The start time of the wait stays the same while one session closes and another one is open. The wait ends when all the sessions close, or when the waiting URLs have no more work. New work on the merge request of an open session waits for that session without a message.

Dispatch adds one sentence to the spec of each run that is not `bare`. The sentence asks the agent to write a report to a file each time it stops, except when it waits for its own background work. The wiring puts the files in the folder `.landing-crew/reports/` of the work folder, and the name of each file is the lease of the run. The runtime reads the report, and the events of the run keep it. [PORTS.md](PORTS.md#agentruntime) gives the fields of a report.

Dispatch does not start a run in these conditions:

- Your own uncommitted work or open agent is on the branch. The other merge requests of the unit still start.
- The kind reached `steps.<kind>.autonomy.dailyLimit` for the merge request.
- A window of `quietHours` names the step and holds the current time.
- `maxRunning` runs are at work.
- Another run started in the same repository in this tick.
- The runtime adapter answered in an unknown shape. Starts stay off until `landing-crew repair-runtime`.

For each open run, Dispatch asks the runtime for its state on each tick. A run closes at these times:

| Run | Closes |
|---|---|
| Finished | After `closeAfterIdleMin`, or on the next tick after you ask for the close. If the agent works again before that tick, Dispatch drops your request. |
| Finished, of a step with `show.keepOpen` | It gets the status `review`, and stays open until you mark it complete. Then it closes after `closeAfterIdleMin`. |
| Failed, in review, or waits for you | After `releaseLockAfterMin` without activity. A failed run stays open so that you can read it. |
| Lost by the runtime | At once, because nobody can answer it. |
| Closed by you | Dispatch releases its lease on the next tick. It sends a notification only if the session was at work. |

The transcript of each closed run goes to `logs/transcripts/`.

After it follows the open runs, Dispatch asks the runtime to close each idle agent session in the work folder that no open run owns, such as a closed session that the runtime resumed on its own. Such a session closes after `closeAfterIdleMin` minutes with no output, and its transcript goes to `logs/transcripts/untracked-*.txt`.

## Notifications

The loop sends each `notice.requested` event of a tick to the notify port. The `show.notify` of a step picks some of the notifications of the step. The engine always sends the others.

| Notification | Module | When |
|---|---|---|
| Claude skipped `<step>` | Steps | A step with no `run` skips its signals, and its `show.notify` has `planned`. |
| Claude plans `<step>` | Steps | A step with a `run` plans an intent, and its `show.notify` has `planned`. It is sent once for each intent. |
| Claude `<kind>` started | Dispatch | A run starts, and a step of the run has `started` in its `show.notify`, |
| Claude `<kind>` finished, or waits for your review | Dispatch | A run succeeds, and a step of the run has `finished` in its `show.notify`. |
| Claude `<kind>` needs you: the run failed | Dispatch | A run fails, and a step of the run has `failed` in its `show.notify`. |
| Claude `<kind>` needs you | Dispatch | A run asks a question. A step cannot turn it off. |
| Decision needed, Decision took its default | Autonomy | A decision card opens, or takes its default. A step cannot turn it off. |

A step cannot turn off these notifications about the health of the engine or of a unit:

- The runtime answered in an unknown shape, and the engine stopped all starts.
- A run works longer than `jobTimeoutMin` since it started or last resumed, or the runtime gives no state of the run for that long. A session that waits for its own background work counts as at work.
- The runtime lost a run, or a run closes after `releaseLockAfterMin` with no activity.
- The runtime cannot close a session.
- You close a session while it is at work.
- A step reaches its daily limit on a target.
- Your own work on the branch holds a run back for `blockedNotifyMin`.
- The daily list of merged units that are not in production.
- A unit reaches `DEPLOYED`, and its goal is `DEPLOYED`.
- A unit regresses.

## The files

| File | Who writes it | What it holds |
|---|---|---|
| `state/events.jsonl` | the engine | The event log. |
| `state/projections/*.json` | the engine | The units, cards, runs, and health, for the API. |
| `state/meta/*.json` | the engine | The cursors of the adapters and the time of the last tick. |
| `state/session-scope.json` | the engine | The work folders whose agents the plugin follows. |
| `state/adapters/` | the adapters | Their own files, such as the runs of the Orca adapter. `state/adapters/orca/sessions/` holds the saved Claude session of each closed run. |
| `logs/landing-crew.log` | the engine | One line for each action. |
| `logs/clock.log` | the clock job | The output of each tick. |
| `logs/transcripts/` | the engine | The transcript of each closed run. |
