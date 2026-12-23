# Configuration

This document gives the requirements of landing-crew and every configuration key.

## Requirements

| Part | Choice | Can you replace it? |
|---|---|---|
| Runtime | Node 24 or newer. Node runs the TypeScript files directly, with no build step. | No. |
| Clock | launchd on macOS. On Linux and Windows, `landing-crew install` prints a cron line or a Task Scheduler command. | Yes. Any clock that runs `landing-crew tick` every 5 minutes works. |
| Code host | GitLab, through `glab`. | Yes. Write an adapter for the CodeHost port. |
| Tracker | Jira, through `twg`. Only the triage step uses it. | Yes. Write an adapter for the Tracker port, or turn triage off. |
| Agent runtime | Orca, through `orca`. | Yes. Write an adapter for the AgentRuntime port. |
| Agent | Claude Code. A `claude -p` call tells a finished run from a run that waits for you or for its own work. | Partly. Set `outcome.pattern` to stop the `claude -p` call. |
| Skills | The defaults name skills from [ai-skills](https://github.com/azborgonovo/ai-skills). | Yes. Set `run` of each step. |

You need these tools on the `PATH`:

- `node`, `git`, and `glab`. `glab` must be logged in.
- `orca`, with the Orca app open.
- `claude`, to tell a finished run from a run that waits for you. With `outcome.pattern` set, you do not need it.
- `twg`, for the triage step only. `twg` must be logged in.

To find problems with the tools, the logins, the runtime, and the configuration, run `bin/landing-crew install --check`. It changes nothing.

`landing-crew install` saves the folder of each tool in `state/meta/tool-path.json`. Each landing-crew command puts these folders on its `PATH`. So a command that the Orca plugin starts finds the same tools as the clock job. After you move a tool, run `landing-crew install` again.

## The configuration files

To start, copy `landing-crew.local.example.json` to `landing-crew.local.json`. If the configuration has an error, a tick does nothing. `landing-crew install --check` shows each error.

The defaults are in `src/config/defaults.ts`. Do not change them for your own use.

Put your own values in `landing-crew.local.json` in the data folder. Git ignores this file. Each key in it replaces the default. An object merges key by key, and every other value replaces the default.

The data folder is the clone. To use another folder, set the environment variable `LANDING_CREW_DATA`. The tests do this.

To see the effective configuration, run `landing-crew config --print`. It writes the defaults and your own values as JSON.

## Keys

### Steps

A step connects a signal or a unit state to an agent session. `steps` is a map, keyed by the step id. The id of a default step is also its intent kind, and in the event log.

In `landing-crew.local.json`, one key changes one field of a step. For example, this turns review off:

```json
{ "steps": { "review": { "enabled": false } } }
```

The engine reads these fields of a step:

| Field | Meaning |
|---|---|
| `description` | What the step does, in one sentence. |
| `enabled` | `false` turns the step off. The default is `true`. |
| `on` | The trigger. A [signal trigger](#signal-triggers) is `{ "signal": <kind or list of kinds> }`, with its modifiers. A [state trigger](#state-triggers) is `{ "state": <state>, "for": <minutes> }`. |
| `where` | The conditions on the signal, the target, and the unit. All of them must hold. |
| `target` | What the step acts on: `change`, `item`, or `unit`. The default is `unit`. The target gives `{url}`, the refs of the intent, and the lease. A session on a `change` can run at the same time as a session on another change of the unit. A session on an `item` or a `unit` runs alone in its unit. A state trigger acts on the `item` or the `unit`. |
| `run` | The prompt that starts the skill, as a [template](#templates). `{url}` is the URL of the merge request or work item. A prompt must hold `{url}` or another path. An empty prompt, or no prompt, starts no session. |
| `session` | `chain`, `alone`, or `bare`. A `chain` step can share a session with other steps. An `alone` step never shares a session. A `bare` prompt is only a slash command, for a skill that starts only that way, and the session runs alone. |
| `order` | The order of the steps in one shared session, from low to high. A step with no order comes last. |
| `autonomy.start` | `auto` starts the session. `ask` opens a decision card, and the session starts only after you answer `run`. With no start, the step asks. |
| `autonomy.askWhen` | Conditions, as in `where`. If they hold for the latest signal of an intent, the intent asks, even when `start` is `auto`. |
| `autonomy.dailyLimit` | The most sessions of the step for one target in one UTC day. At the limit, the step skips the signal and notifies you. The next signal can start it on the next day. For `rebase`, the next signal comes only after a push to the branch. If it is not set, a default step has no daily limit, and a step of your own gets 3. |
| `show.text` | Why the step runs, as a template. The intent shows it as its reason. If it is not set, the reason is the `description`. |
| `provides` | The evidence that a successful run of the step gives to the state machine: `verified`, `released`, or `announced`, in a list. [ARCHITECTURE.md](ARCHITECTURE.md#the-work-unit) says how each one moves a unit. |
| `show.label` | The name of a run of the step, as a [template](#templates). The panel shows it in place of the step id. If it is not set, the name is the step id. |
| `show.notify` | The moments when the step notifies you, in a list: `planned`, `started`, `finished`, or `failed`. If it is not set, the step sends none of these notifications. [Notifications](#notifications) gives each moment. |
| `show.card` | `{ "question": <template>, "cost": <template> }`. The words of the decision card of an intent of the step: the question, and what goes wrong with the wrong answer. If a field is not set, the card has the default words. Autonomy decides whether a card opens. |
| `show.keepOpen` | `true`: a finished session waits for your review. It stays with the dispatched agents until you mark it complete, or until you close the session. After you mark it complete, it closes after `closeAfterIdleMin`. |

The steps of one target act in the order of `steps`, so a step of your own comes after the default steps.

A step with no `run` and no `autonomy.start` plans no intent. It records its signals as skipped, with `show.text` as the reason. If its `show.notify` has `planned`, it also sends the notification "Claude skipped <step id>", with the URL and the reason.

#### Errors in a step

If a step has an error, the tick stops, and `landing-crew install --check` shows the error. The error names the field, for example `steps.mine.autonomy.start must be auto or ask`. These are errors:

- The step is not an object, or its `description` is missing or empty.
- `enabled`, `show.keepOpen`, `on.latest`, `on.freshSinceRun`, or `on.latestDecides` is not `true` or `false`.
- `session` is not `chain`, `alone`, or `bare`. `target` is not `change`, `item`, or `unit`. `order` is not a number.
- `run`, `show.text`, `show.label`, or a field of `show.card` is not a string, or it has an unknown path.
- `run` has no path, such as `{url}`.
- `autonomy.start` is not `auto` or `ask`. `autonomy.dailyLimit` is not an integer of 0 or more.
- `on` has an unknown modifier or field, or `on.supersededBy` names a step that does not exist.
- `on.state` is not a state of a unit, or `on.for` is not a number of minutes. Or a state trigger has the target `change`.
- `where` has an unknown path. Or a condition is an object, but not exactly one operator: `in` with a list, `not`, or `matches` with a regular expression.
- A state trigger has a `signal.*` or `target.*` path in `where`, in `autonomy.askWhen`, or in a template of `run` or `show`. A state trigger has no signal and no merge request target, so these paths never have a value there.
- `provides` or `show.notify` has a value that is not in its list.

#### Notifications

`show.notify` picks the moments when a step notifies you:

| Moment | The step notifies you when |
|---|---|
| `planned` | It plans an intent, once for each intent. A step with no `run` notifies you when it skips its signals. |
| `started` | A run of the step starts. |
| `finished` | A run of the step succeeds. A run of a step with `show.keepOpen` waits for your review. |
| `failed` | A run of the step fails. |

If a run chains more than one step, a moment counts when one of the steps has it. A question of a run always notifies you, so `needs_input` in the list changes nothing. The engine also sends notifications about its own health, and no step can turn them off. [ARCHITECTURE.md](ARCHITECTURE.md#notifications) lists every notification.

Each default step with a `run` or an `autonomy.start` has `"notify": ["started", "finished", "failed"]`.

#### Signal triggers

A signal trigger takes the signals of its kinds on each target. These modifiers change which signals count:

| Modifier | Meaning |
|---|---|
| `latest` | `true`: only the latest signal of the kinds on the target counts. |
| `freshSinceRun` | `true`: a signal older than the last run on the target does not count. A signal that this run left for a later run still counts, but not if the run worked on the same merge request as the step. |
| `supersededBy` | A list of step ids. If one of these steps plans an intent on the same target, this step plans nothing. |
| `latestDecides` | `true`: the conditions on the signal must hold for the latest pending signal only. Then all pending signals fold into one intent. If they do not hold, the step skips all pending signals with the reason `<step id>: the latest signal does not meet the conditions`. The conditions on the target and the unit must hold, else the step does nothing. |

These modifiers are a closed list. A change to the list needs a review, a test, and an update of this table.

Then the conditions of `where` must hold for each signal, unless the trigger has `latestDecides`. A signal that is a baseline, or that the step used before, does not count. A signal that a run caused counts only if `where` names `signal.caused`. All signals that count fold into one intent for each target.

#### State triggers

A state trigger fires once each time a unit enters a state. `state` is one of the [states of a unit](ARCHITECTURE.md#the-work-unit). `for` is a delay in minutes. The step waits until the unit is in the state for this long. Until then, the next step of the unit is `wait`. These rules hold for every state trigger:

- The evidence of the entry identifies the entry. For `DEPLOYED`, the evidence is the production deploys of the live merge requests. A new deploy is a new entry. For `REGRESSED`, each regression and each revert is an entry.
- A state that no signal proves, such as `VERIFIED`, fires once for each unit.
- An entry from baseline evidence never fires. So a unit that was in production at the first poll gets no verify run.
- `landing-crew retry` arms the trigger again, if the retry came after the unit entered the state. The command accepts only a unit at `DEPLOYED` or `VERIFYING`.
- The unit stops at its goal. So a state trigger does not fire on a state from the goal up to `CLOSED`. It fires on `CLOSED`, and on `REGRESSED`. If an enabled step of your own has such a state, `landing-crew install --check` prints a warning that names the step, the state, and the goal. It is a warning and not an error, because you can change the goal. A review unit has the goal `CLOSED`, so `IN_REVIEW` gives no warning.
- The conditions of `where` can use only the paths of the unit. A path of the target or of a signal has no value. A `signal.*` or `target.*` path in `where`, in `autonomy.askWhen`, or in a template of `run` or `show` is an [error](#errors-in-a-step).
- With the `item` target, the step fires only for a unit with a work item.

This step of your own replaces the default `verify` step:

```json
{
  "steps": {
    "verify": { "enabled": false },
    "my-verify": {
      "description": "When my change is in production, run my own check.",
      "on": { "state": "DEPLOYED", "for": 30 },
      "where": { "unit.mark": { "not": "verify failed" } },
      "run": "/my-verify {url}",
      "autonomy": { "start": "auto" },
      "provides": ["verified"]
    }
  }
}
```

With `delivery.goal` set to `auto`, the goal is `VERIFIED`, because an enabled step with a prompt provides `verified`.

#### Conditions

`where` maps a path to a condition. These are the paths:

| Path | Value |
|---|---|
| `signal.kind`, `signal.actor` | The kind and the actor of the signal. |
| `signal.data.<field>` | A field of the data of the signal. A dot reads a field inside a field. |
| `signal.caused` | `true` if a run of landing-crew caused the signal. |
| `target.mine`, `target.open`, `target.repo` | Of a merge request target: yours, open, and its repository. |
| `unit.role` | `author`, `reviewer`, `item`, or `signal`. |
| `unit.state`, `unit.mark` | The state and the mark of the unit. A unit with the role `signal` has the state `NONE`. |

A condition is one of these:

| Condition | Holds when the value |
|---|---|
| A plain value | equals it. |
| `{ "in": [...] }` | equals one value of the list. |
| `{ "not": <value> }` | does not equal it. |
| `{ "matches": "<regular expression>" }` | is text that the expression matches. |

If the signal or the target has no value at the path, the condition does not hold. There is no `or`, and no expression. If a step needs more logic, ask the source to report the result as a field.

#### Templates

A template replaces each `{path}` with its value. The paths are the paths of the conditions, and `{url}`. A list gives its items, joined with a comma. A missing value gives nothing. Templates hold no logic.

In `run`, each backtick in a value from a signal becomes a single quote. A chained run puts each prompt between backticks, so a title cannot end that code span. `{url}` stays as it is.

A path of a signal in `run` puts text that other people wrote into the prompt of the agent, such as a title, a comment, or a job name. The agent can read that text as an instruction. Use such a path only in a step whose `autonomy.start` is `ask`, or only for a field that people outside your team cannot write.

This step of your own runs a smoke test when a deploy to staging succeeds:

```json
{
  "steps": {
    "smoke-staging": {
      "description": "When a deploy to staging succeeds, run the smoke test.",
      "on": { "signal": "deploy.succeeded" },
      "where": { "signal.data.env": "staging", "target.mine": true },
      "target": "change",
      "run": "/smoke-test {url} {signal.data.env}",
      "session": "alone",
      "autonomy": { "start": "auto" }
    }
  }
}
```

The engine also reads `on.signal` to find the `kinds` of the [sources](#sources), and to check the manifests.

The default order is `rebase`, then `fix-ci`, then `address-comments`. A rebase comes first, because it starts a new pipeline. The numbers 10, 20 and 30 leave room for a step of your own between them.

These are the default steps:

| Step | Enabled | Prompt | Session | Start | Daily limit |
|---|---|---|---|---|---|
| `review` | yes | `/pr-review {url} comments-only` | `bare` | `auto` | none |
| `rebase` | yes | `/update-branch {url}` | `chain`, order 10 | `auto`, and `ask` on a branch that other people push to | none |
| `fix-ci` | yes | `/fix-failing-pipeline {url}` | `chain`, order 20 | `auto` | 2 |
| `fix-ci-shared` | yes | none. It notifies you. | | | |
| `fix-ci-none` | yes | none. It records a failure with no failed job in the code. | | | |
| `address-comments` | yes | `/address-pr-comments {url}` | `chain`, order 30, kept open | `auto` | 9 |
| `review-bot-unmatched` | yes | none. It notifies you. | | | |
| `triage` | yes | `/triage-work-item {url}` | `chain` | `auto` | none |
| `verify` | yes | empty | `chain` | `auto` | none |
| `release` | no | none | | `ask` | |
| `announce` | no | none | | `ask` | |
| `close` | no | none | | `ask` | |
| `open-regression` | no | none | | `ask` | |

These default steps have their trigger in the configuration:

| Step | `on.signal` | `where` | `target` | `show.text` |
|---|---|---|---|---|
| `review` | `review.requested` | `unit.role` is `reviewer`, and `target.open` is `true`. | `change` | `review requested` |
| `rebase` | `change.needs_rebase`, `latest` | `unit.role` is not `reviewer`, `target.mine` is `true`, and `target.open` is `true`. | `change` | `needs rebase at {signal.data.sha}` |
| `fix-ci` | `ci.failed`, `latest`, `freshSinceRun`, `supersededBy` `rebase` | `unit.role` is not `reviewer`, `target.mine` is `true`, `target.open` is `true`, and `signal.data.cause` is `own`. | `change` | `pipeline {signal.data.pipeline} failed: {signal.data.failed_jobs}` |
| `fix-ci-shared` | `ci.failed`, `latest`, `freshSinceRun`, `supersededBy` `rebase` | `unit.role` is not `reviewer`, `target.mine` is `true`, `target.open` is `true`, and `signal.data.cause` is `shared`. | `change` | `the target branch fails the same jobs` |
| `fix-ci-none` | `ci.failed`, `latest`, `freshSinceRun`, `supersededBy` `rebase` | `unit.role` is not `reviewer`, `target.mine` is `true`, `target.open` is `true`, and `signal.data.cause` is `none`. | `change` | `fix-ci: no job failed in the code` |
| `address-comments` | `review.submitted`, `latestDecides` | `unit.role` is not `reviewer`, `target.mine` is `true`, `target.open` is `true`, and `signal.data.threads` is not `0`. | `change` | `{signal.data.threads} unresolved threads` |
| `review-bot-unmatched` | `review.bot_unmatched` | `unit.role` is not `reviewer`, `target.mine` is `true`, and `target.open` is `true`. | `change` | `the review bot posted no note that starts with its summary marker` |
| `triage` | `item.created` | `signal.data.triaged` is `false`, and `unit.role` is not `reviewer`. | `item` | `matched the triage query` |

These default steps have a state trigger:

| Step | `on` | `where` | `target` | `provides` |
|---|---|---|---|---|
| `verify` | `DEPLOYED` for 60 minutes | `unit.mark` is not `verify failed`. | `unit` | `verified` |
| `release` | `VERIFIED` | none | `unit` | `released` |
| `announce` | `RELEASED` | none | `unit` | `announced` |
| `close` | `CLOSED` | `unit.role` is `author`. | `item` | none |
| `open-regression` | `REGRESSED` | none | `unit` | none |

The `where` of each default signal step except `address-comments` also holds `"signal.caused": { "in": [true, false] }`, so a signal that a run caused still counts. For `address-comments`, a review that a run caused does not count. The `rebase` step has `"raise": { "class": 4, "where": { "signal.data.shared": true } }`: a rebase of a branch that other people pushed to rewrites shared history. The steps `fix-ci-shared` and `review-bot-unmatched` have `"notify": ["planned"]` in `show`. Each one has its own `enabled`. `landing-crew config --print` shows every field of the steps.

#### Old keys

Earlier versions kept the fields of a step, and the program of each input port, in separate keys. landing-crew no longer reads these keys. If `landing-crew.local.json` has one, it is a configuration error, and the tick stops. The error names the new key, for example `enabledKinds is an old key: use steps.<id>.enabled`. `landing-crew install --check` shows each error.

To fix the error, move the value of each old key to its new key, and delete the old key.

| Old key | New key |
|---|---|
| `enabledKinds` | `steps.<id>.enabled`. The steps `fix-ci-shared`, `fix-ci-none`, and `review-bot-unmatched` have their own `enabled`, which decides their scans and notices. So if you turn off only `fix-ci` or `address-comments`, the pipeline scan and the comment scan go on. To stop a scan, turn off each step that uses its signals. |
| `skills.<kind>` | `steps.<id>.run` |
| `bareCommandKinds` | `steps.<id>.session`, with the value `bare` |
| `unchainableKinds` | `steps.<id>.session`, with the value `alone` |
| `keepOpenKinds` | `steps.<id>.show.keepOpen` |
| `dailyLimits.<kind>` | `steps.<id>.autonomy.dailyLimit` |
| `autonomy.classes.<kind>` | `steps.<id>.autonomy.start` |
| `autonomy.startLevels.<kind>` | `steps.<id>.autonomy.start` |
| `adapters.codeHost` | `sources.codeHost.program` |
| `adapters.tracker` | `sources.tracker.program` |
| `adapters.workstation` | `sources.workstation.program` |
| `delivery.verifyAfterMin` | `steps.verify.on.for` |

### Sources

A source is a program that reports signals. `sources` is a map, keyed by the source name. Intake keeps the cursor of each source under its name. So if you rename a source, its next poll is a new baseline, and starts no work.

A source has these fields:

| Field | Meaning |
|---|---|
| `program` | The path of the program. It fulfills the poll contract of an input port, as [PORTS.md](PORTS.md#input-ports) describes. An empty path turns the source off. |
| `options` | The options that the engine sends on each poll. |
| `manifest` | Optional. The path of a `source.json` file that declares the signals of the source. [PORTS.md](PORTS.md#the-manifest-of-a-source) gives its format. |
| `enabled` | `false` turns the source off. The default is `true`. |

A path is relative to the clone, or absolute, or starts with `~`.

These are the default sources:

| Source | Program | Options |
|---|---|---|
| `codeHost` | `adapters/gitlab/main.ts` | From the `codeHost` keys. |
| `tracker` | `adapters/jira/main.ts` | From the `tracker` keys. It polls only if the `triage` step is enabled and `tracker.triageQuery` is set. |
| `workstation` | `adapters/workstation/main.ts` | `root`, from `codeHost.root`. |

The default sources ignore `options`. A source of your own gets its `options` as they are. For example, this adds a source of alerts:

```json
{
  "sources": {
    "alerts": { "program": "~/lc-sources/alerts/poll.ts", "manifest": "~/lc-sources/alerts/source.json",
                "options": { "base_url": "https://alerts.example" } }
  }
}
```

On each poll, the engine also sends `kinds` to each source: the signal kinds that the enabled steps use. If `delivery.goal` is not `IN_REVIEW`, the list also holds the kinds that follow a merge request to production: `change.merged`, `deploy.succeeded`, and `deploy.unavailable`.

`landing-crew install --check` prints a warning for a manifest that it cannot read. It also prints a warning for a step whose `on.signal` is in no manifest of an enabled source.

### Sessions

| Key | Default | Meaning |
|---|---|---|
| `maxRunning` | `3` | The most sessions at work at the same time. A session that waits for you does not count. |
| `closeAfterIdleMin` | `10` | A finished session closes after this many minutes. An idle agent session in the work folder that no run owns closes after this many minutes with no output. |
| `releaseLockAfterMin` | `1440` | A session that waits for you, or a session that waits for your review, closes after this many minutes with no activity. `0` keeps it open. |
| `jobTimeoutMin` | `90` | A session that works longer sends one notification. The time starts again when the session resumes after a question or a finish. The wait for its own background work counts as work. |
| `blockedNotifyMin` | `30` | A step that waits this long for your own work on the branch sends one notification. |
| `decisionExpiryMin` | `1440` | A step that waits to start, with no answer, is skipped after this many minutes. |
| `automationsWorktree` | `~/code/gitlab.automations` | The Orca worktree where sessions start. The plugin follows the agents in this folder. The report files of the runs go in its folder `.landing-crew/reports/`. |

### Code host

| Key | Default | Meaning |
|---|---|---|
| `codeHost.group` | empty | Your top-level GitLab group. You must set it. |
| `codeHost.root` | `~/code/gitlab` | The folder that holds your clones. The workstation adapter looks for uncommitted work here. |
| `codeHost.botUsername` | empty | The user name of the review bot. Empty means no bot. |
| `codeHost.botSummaryMarker` | empty | The text that the summary note of the bot starts with. |
| `codeHost.settleMin` | `5` | A review counts after its author posts nothing for this many minutes. |
| `codeHost.reviewMinThreads` | `1` | The unresolved threads from one person that count as a review. |
| `codeHost.includeDrafts` | `false` | If `true`, the reviews, the threads and the review requests on draft merge requests count. If `false`, they count only after the merge request is ready. |
| `codeHost.rebaseBehindMin` | `2` | In a project that merges with merge commits, a merge request this many commits behind gets a rebase. `0` turns it off. A project with fast-forward merges gets a rebase at 1 commit. |
| `codeHost.prodEnvironments` | `["production", "prod"]` | The names of the GitLab environments that count as production. Delivery ignores a deploy to any other environment. A list in `landing-crew.local.json` replaces this list. A stopped environment does not count. If more than one environment matches, the latest deploy counts. |
| `codeHost.failurePatterns` | `{}` | Names a cause of a failed pipeline from its logs. See [Failures of a shared environment](#failures-of-a-shared-environment). |

#### Failures of a shared environment

Some failures come from an environment that all merge requests share, such as a development database that is off at night. A change to the code cannot fix them. `codeHost.failurePatterns` gives such a failure a cause of its own, so that `fix-ci` does not start for it.

Each key is the name of a cause, and its value is a regular expression. You choose the name, but not `own`, `shared`, or `none`. The adapter reads the last 200 lines of the log of each failed job. If the log of every failed job has a line that matches the same expression, the `ci.failed` signal has that `cause`. If such a pipeline fails again after a retry, the adapter reports it again. The field `detail` holds the line that matched. If a job does not match, or has no log, the cause stays `own` or `shared`. If GitLab does not answer, the next poll tries again. With no patterns, the adapter reads no logs.

No default step takes a cause that you name. Add a step of your own with the condition `"signal.data.cause": "<name>"`. `landing-crew install --check` shows a warning for a cause that no enabled step takes. `landing-crew.local.example.json` has one step that starts a session, and one step that only notifies you.

### Quiet hours

A rebase or a fix starts a pipeline. If the pipeline needs an environment that is off, the pipeline fails. `quietHours` is a list of windows that hold such work until the environment is on again. The default is `[]`.

| Field | Meaning |
|---|---|
| `from`, `to` | The start and the end of the window, such as `20:00` and `07:00`. If `to` is before `from`, the window ends on the next day. A whole day is `00:00` to `24:00`. |
| `days` | The days on which the window starts, such as `["sat", "sun"]`. If it is not set, the window starts each day. |
| `timezone` | The time zone, such as `Europe/Paris`. If it is not set, it is the time zone of your machine. |
| `repos` | The repositories, as in `target.repo`, such as `gitlab.example/my-group/app`. If it is not set, the window applies to all repositories. |
| `steps` | The steps that start no session during the window, such as `["rebase"]`. Add each step that needs the environment. Their work stays planned, and starts after the window. |
| `causes` | The causes of failed pipelines that wait, such as a cause of `codeHost.failurePatterns`. The first poll after the window reports a failure only if it is still the latest pipeline. |

A session that is already open goes on during the window. A step that waits still replaces the steps that name it in `supersededBy`. For example, while a rebase waits, `fix-ci` does not start on the same merge request.

### Tracker

| Key | Default | Meaning |
|---|---|---|
| `tracker.name` | `jira` | The tracker name in `item:` refs. |
| `tracker.triageQuery` | empty | The query for the work items to triage. The triage step does nothing while it is empty. |
| `tracker.triageDoneMarker` | `Triaged with` | The text of the triage comment. It must not contain a double quote. |
| `tracker.keyPattern` | `\b[A-Z][A-Z0-9]+-\d+\b` | A merge request whose branch or title matches this pattern belongs to the unit of that work item. |

### Delivery

| Key | Default | Meaning |
|---|---|---|
| `delivery.goal` | `auto` | The state where a unit stops. `auto` is `VERIFIED` if an enabled step with a prompt provides `verified`, else `DEPLOYED`. |
| `delivery.deployStuckMin` | `2880` | A merged unit that is not in production after this many minutes goes into the daily notification. |
| `delivery.watchWindowMin` | `10080` | After the release, a unit with no regression for this many minutes closes. |
| `delivery.flags` | `false` | Set it to `true` only with an adapter that reports feature flags. |

### Autonomy

The `autonomy.start` of each step is in [Steps](#steps). To make a step ask you each time, set its `autonomy.start` to `ask`. To let it start without you, set it to `auto`. To stop a notification at the start of a run, remove `started` from its `show.notify`.

### Outcome of a session

Each session runs as a plain agent. The spec of each run that is not `bare` asks the agent to write a report each time it stops, except when it waits for its own background work. The report file is `<automationsWorktree>/.landing-crew/reports/<lease>.json`. Git ignores the folder `.landing-crew/` in that clone, and the file goes away when the run closes. The report gives the status, the question, evidence links, and facts. The runtime reads a valid report first, and then needs no outcome model call. The panel shows the evidence links of the run, and a summary that the runtime writes with `outcome.summaryPromptFile`. [PORTS.md](PORTS.md#agentruntime) gives the fields of a report.

A verify run that finds no traffic in production writes the fact `"traffic": "none"`. The unit then stays at `VERIFYING`. If the `traffic` fact has another value, the unit moves on. If the run has no `traffic` fact, the unit stays there when its evidence says "no traffic" or "traffic: none". The evidence is the last message of the agent.

If a run has no valid report, these keys select how landing-crew tells a finished session from a session that waits for you. [PORTS.md](PORTS.md#agentruntime) tells how the Orca adapter uses them.

| Key | Default | Meaning |
|---|---|---|
| `outcome.pattern` | empty | A regular expression. Its first group captures `done`, `needs-input`, or `failed`. Empty uses a `claude -p` call. |
| `outcome.model` | `haiku` | The model of the `claude -p` call. |
| `outcome.promptFile` | `outcome-prompt.txt` | The system prompt of the `claude -p` call. |
| `outcome.summaryPromptFile` | `summary-prompt.txt` | The system prompt of the call that writes a two-sentence summary of a session that waits for you or that finished, for the panel and the notification. Empty turns the call off. |

### Adapters

| Key | Default | Meaning |
|---|---|---|
| `adapters.runtime` | `adapters/orca/main.ts` | The AgentRuntime adapter. |
| `adapters.notify` | `adapters/notify/main.ts` | The adapter for notifications. |
| `adapterTimeoutSec` | `180` | An adapter that takes longer is skipped for the tick. |

A path is relative to the clone, or absolute. An empty path turns the port off. With no runtime adapter, landing-crew plans and decides, and starts no session.

## Use your own tools

To use another skill, add a source, or replace an adapter, follow [Extend landing-crew](EXTENDING.md). [PORTS.md](PORTS.md) gives the contract of each port.
