# 0002: One model of sources and steps

Status: accepted. [0003](0003-auto-or-ask-in-place-of-trust.md) replaces its blast classes, trust, precedent and guard.

## Context

landing-crew connects signals from your tools to agent sessions that run your own agents, commands and skills. Then it shows the result back to you. Today the engine holds that connection in code:

- `src/delivery/plan.ts` holds the trigger of each step. A new step needs TypeScript.
- The configuration of one step is in eight keys: `enabledKinds`, `skills`, `bareCommandKinds`, `unchainableKinds`, `keepOpenKinds`, `dailyLimits`, `autonomy.classes`, and `autonomy.startLevels`.
- More of each step is in code: `CHAIN_ORDER` in Dispatch, and the class 4 of a rebase on a shared branch in Autonomy.
- The wiring polls three fixed input ports. A new kind of source has no place to plug in.

Three limits in the code also block a new kind of signal:

- `src/delivery/model.ts` drops a signal that names no change and no work item.
- `REF` in `src/core/schema.ts` accepts only a fixed list of ref types, so a ref such as `alert:` fails.
- The model counts every `deploy.succeeded` signal as a production deploy. Today this is correct only because the code host adapter reports production environments alone.

So you cannot read what a step does without the code. You cannot change a built-in step beyond its prompt. And you cannot connect a new signal to a session.

## Decision

### Two concepts: sources and steps

The configuration describes two things. Each is a map keyed by id:

- A **source** is a program that reports signals.
- A **step** connects a signal or a unit state to an agent session, and says how you see the result.

Every capability of landing-crew is a step in the default configuration. The defaults are the example for your own steps. In `landing-crew.local.json`, you can do these things:

- Change one field of a default step with one key.
- Turn a default step off with `"enabled": false`.
- Add a step of your own in the same format.

### The format

The configuration stays JSON, in `src/config/defaults.ts` and `landing-crew.local.json`. Maps merge key by key, so one line changes one field. These parts help you write it:

- A published JSON Schema file gives completion in the editor.
- `landing-crew config --print` writes the effective configuration as JSON. You can copy a default step as the start of your own.
- JSON has no comments, so each step has a `description`.

There is no YAML. ADR 0001 rules out dependencies, and Node has no YAML parser.

### A source

A source is an adapter program with the existing poll contract in [PORTS.md](../PORTS.md#input-ports). It has these fields:

| Field | Meaning |
|---|---|
| `program` | The path of the program. |
| `options` | The options that the engine sends on each poll. |
| `manifest` | Optional. A `source.json` file that declares the signal types of the source, and the fields of their data, with a title for each field. |

The engine uses the manifest to check the steps that use the source, and the panel uses the titles. The code host, the tracker and the workstation become the default sources. The runtime and the notify ports stay single ports.

### A step

| Field | Meaning |
|---|---|
| `description` | What the step does, in one sentence. |
| `enabled` | `true` by default. |
| `on` | The trigger: a signal trigger or a state trigger. |
| `where` | The conditions on the signal, the target and the unit. All of them must hold. |
| `target` | What the step acts on: `change`, `item`, or `unit`. It gives `{url}` and the lease. |
| `run` | The prompt that starts the session, as a template. A step with no `run` starts nothing: it records the signals as skipped, and shows them to you. |
| `session` | `chain`, `alone`, or `bare`. A `bare` prompt is only its slash command, and the session runs alone. |
| `order` | The order of the steps in one chained session, from low to high. |
| `autonomy` | `class` from 1 to 7, `start` level, `raise` (a higher class under a condition), and `dailyLimit`. |
| `show` | `label`, `text`, `notify`, `keepOpen`, and `card`. |
| `provides` | The evidence that a successful run gives to the state machine, such as `verified`. |

A **signal trigger** is `{ "signal": <kind or list>, "latest", "freshSinceRun", "latestDecides", "supersededBy": [<step ids>] }`:

- `latest`: only the latest signal of the kind on the target counts.
- `freshSinceRun`: a signal older than the last run on the target does not count.
- `latestDecides`: the conditions on the signal are checked on the latest pending signal only. If they hold, all pending signals fold into one intent.
- `supersededBy`: a planned intent of one of these steps replaces this step on the same target.

A **state trigger** is `{ "state": <unit state>, "for": <minutes> }`. It fires once each time a unit enters the state, after the delay. An entry that comes from baseline evidence never fires. `landing-crew retry` arms the trigger again.

These modifiers are a closed list. Each one is engine code with its own tests. A new modifier needs a code change and a review.

`where` has four operators: a plain value (equal), `{ "in": [...] }`, `{ "not": <value> }`, and `{ "matches": <regular expression> }`. The paths are `signal.kind`, `signal.actor`, `signal.data.<field>`, `signal.caused`, `target.mine`, `target.open`, `target.repo`, `unit.role`, `unit.state`, and `unit.mark`. There is no `or` and no expression. If a step needs more logic, the source reports a computed fact. The code host adapter already does this with `cause`.

Templates only replace paths, such as `{url}` and `{signal.data.env}`. They hold no logic.

### Rules that hold for every step

These rules are engine code, and the configuration cannot change them:

- A baseline signal never triggers a step.
- A signal that a run of landing-crew caused does not trigger a step, unless its `where` names `signal.caused`. Then that condition decides, as for any other path.
- Each step uses a signal once. Two steps can match the same signal, and each one plans its own intent. They share the lease of their target, as [0004](0004-one-session-per-change.md) describes. If the `session` of each step allows it, they chain into one session.
- All pending signals of one step on one target fold into one intent.
- The id of an intent comes from the step id, the unit and the signals. The ids of the default steps are the intent kinds of today. So the intent ids, the trust keys, the precedents and the daily limits stay the same, and the event log needs no migration.
- A step with `run` must have `autonomy.class`. A step with no `start` proposes. A step of class 5 or more always proposes.
- A step of your own with no `dailyLimit` gets 3 sessions for each target in one UTC day.
- The guard checks every tool call, whatever step started the session.

### What stays in code

- **The delivery state machine** (`unitState`). It folds the evidence of many changes and runs into one state. Steps read the state, and add evidence through `provides`, but they never set it.
- **Autonomy**: the order of the verdict rules, trust, precedent, and decision cards. A step cannot open or close a card.
- **The guard** and `autonomy.actionRules`. They apply to a tool call, not to a step.
- **Engine health notifications**: a broken runtime, the daily digest of stuck units, a blocked branch, and a run past `jobTimeoutMin`.

A signal without change data can name a merge request in its refs. If that merge request is already in a unit, the signal joins that unit. Any other signal that names no change and no work item gets a unit with the role `signal`, keyed by its first ref, but only if an enabled step triggers on its kind. The engine drops the other kinds, so the signals that the engine reads itself, such as those of the workstation, make no unit. This unit has no state. It holds the lease, the history and the row in the panel.

### What you see

- **The panel** shows every run, and no step can hide one. `show.label` names the run in place of the list of kinds.
- **Notifications**: `show.notify` picks the moments, from `planned`, `started`, `needs_input`, `finished`, and `failed`. A question of a run and an engine health problem always notify.
- **Decision cards**: Autonomy opens them. `show.card` only gives the words of the question and of the cost of a wrong answer.
- **Review**: `show.keepOpen` keeps a finished run open until you mark it complete. It replaces `keepOpenKinds`.

### The run report

The AgentRuntime port gets an optional typed report of a run: the status, a summary, the question, a list of evidence links, and facts. The spec of a run asks the agent to write the report to a path that the engine gives. The engine passes the same path to the runtime. A runtime that has a structured status of its agents reports it there. The reading of the terminal stays as the fallback. A fact `traffic: none` takes the place of the `NO_TRAFFIC` pattern, which stays as the fallback.

### The default steps

The table gives the trigger of each default step. The exact conditions are in `src/config/defaults.ts`, and the scenario tests guard them.

| Step | Trigger | Main conditions | Run |
|---|---|---|---|
| `review` | `review.requested` | The unit role is reviewer. The change is open. | `/pr-review {url} comments-only`, bare |
| `rebase` | `change.needs_rebase`, latest | Your change is open. | `/update-branch {url}`. Class 4 on a shared branch. |
| `fix-ci` | `ci.failed`, latest, fresh since run, superseded by `rebase` | Your change is open. `cause` is `own`. | `/fix-failing-pipeline {url}` |
| `fix-ci-shared` | `ci.failed`, latest, fresh since run, superseded by `rebase` | Your change is open. `cause` is `shared`. | None. It notifies you. |
| `fix-ci-none` | `ci.failed`, latest, fresh since run, superseded by `rebase` | Your change is open. `cause` is `none`. | None. It records the skip. |
| `address-comments` | `review.submitted`, latest decides | Your change is open. `threads` is not 0. | `/address-pr-comments {url}`, kept open |
| `review-bot-unmatched` | `review.bot_unmatched` | Your change is open. | None. It notifies you. |
| `triage` | `item.created` | `triaged` is false. | `/triage-work-item {url}` |
| `verify` | state `DEPLOYED` for 60 minutes | The mark is not `verify failed`. | Empty. Provides `verified`. |
| `release` | state `VERIFIED` | None. | Off. Provides `released`. |
| `announce` | state `RELEASED` | None. | Off. Provides `announced`. |
| `close` | state `CLOSED` | The unit role is author. The unit has a work item. | Off. |
| `open-regression` | state `REGRESSED` | None. | Off. |

### An example of your own configuration

```json
{
  "sources": {
    "alerts": { "program": "~/lc-sources/alerts/poll.ts", "manifest": "~/lc-sources/alerts/source.json",
                "options": { "base_url": "https://alerts.example" } }
  },
  "steps": {
    "review": { "enabled": false },
    "fix-ci": { "run": "/my-fix-pipeline {url}" },
    "smoke-staging": {
      "description": "When a deploy to staging succeeds, run the smoke test.",
      "on": { "signal": "deploy.succeeded" },
      "where": { "signal.data.env": "staging", "target.mine": true },
      "target": "change",
      "run": "/smoke-test {url}",
      "session": "alone",
      "autonomy": { "start": "auto" },
      "show": { "label": "Staging smoke test", "notify": ["failed"] }
    },
    "investigate-alert": {
      "description": "When a high alert fires on a service of my group, ask me, then investigate.",
      "on": { "signal": "alert.fired" },
      "where": { "signal.data.repo": { "matches": "^gitlab\\.example/my-group/" },
                 "signal.data.severity": { "in": ["high", "critical"] } },
      "target": "unit",
      "run": "/investigate {signal.data.url}",
      "session": "alone",
      "autonomy": { "start": "ask", "dailyLimit": 2 },
      "show": { "label": "Alert: {signal.data.title}", "notify": ["planned", "finished"] }
    }
  }
}
```

## Options considered

- **A rule for every step, the defaults included.** This is the base of the decision. The defaults and your own steps then use one model.
- **A step catalog, with the built-in triggers in code.** It is the smallest change. It was rejected because the built-in steps stay hidden, and you can change only their prompt. From this option, the decision keeps the order of the migration, the shim for the old keys, and the fix of the deploy environment.
- **Standards first.** From this option, the decision keeps the manifest of a source and the typed run report. It rejects three parts:
  - A CloudEvents envelope has no consumer here.
  - JSON Schema as the language of `where` needs a validator that the repository has to write and keep. Four operators do the same job.
  - JSON Pointer bindings are harder to read than templates.
- **Compile the steps into Orca automations.** Rejected, for four reasons:
  - The automations of Orca 1.4 have event triggers only for bot automations, from GitHub, Slack, Linear, mail, calendar and webhooks. They have no GitLab, Jira or workstation source.
  - They keep no state across runs.
  - They have no autonomy, guard policy or limit on concurrent runs.
  - The engine then names a product.

  From this option, the shape of the Orca event filter informs `where`. The Orca adapter does not read the structured agent status of Orca, as "Changes from the plan" explains.
- **Delivery states as configuration.** Rejected. The state folds evidence from many changes and runs. A language for that needs expressions. You react to the states with state triggers and add evidence with `provides`.

## Migration

`npm run check` passes after each step.

1. Fix the limits in the code. Count a deploy as production only for an environment in `codeHost.prodEnvironments`. Keep a signal with no change and no work item in a unit with the role `signal`. Accept any ref type in `REF`.
2. Add `steps` to the defaults, with today's values, and no change in behavior. A shim builds the steps from the old keys. A test proves that the derived values equal today's defaults. Add `landing-crew config --print`.
3. Make Autonomy and Dispatch read the fields of the step. Remove `CHAIN_ORDER`.
4. Add `sources` and manifests. The wiring polls each source, and a shim maps the old `adapters.*` input keys.
5. Move the signal triggers to a new module `src/steps/`, one default step at a time. The `rebase` step gets a `raise` in place of the special class of a shared rebase. Scenario tests, and a read-only comparison on a live event log, require the same intent ids and events before and after.
6. Move the state triggers, and add `provides`. The state machine stops looking for runs of the kinds `verify` and `announce`.
7. Add `show`, and the label in the panel.
8. Add the typed run report to the AgentRuntime port and the Orca adapter.
9. Remove the shims. `landing-crew install --check` warns about the old keys from step 2 until then.

If a default step cannot give the same intent ids in step 5, it stays in code under its id until it can.

## Changes from the plan

The work followed the nine steps of the migration. This section lists where the result differs from the decision above. The statements above that became false are changed, and the last list names them.

### Decisions of the owner during the work

- The parity test compares the intent ids, kinds and signals, the events, and the next intent of each unit. The reason text of an intent can differ from the old code.
- The skip reason of a step is a fixed text of the engine, or the text of the step. The parity test does not compare skip reasons.
- The signal trigger has a new modifier, `latestDecides`, for `address-comments`. The conditions on the signal are checked on the latest pending signal. If they hold, all pending signals fold into one intent.
- A 13th default step, `fix-ci-none`, has no run. It records the skip of a pipeline that failed with no failed job in the code.
- `fix-ci-shared` and `review-bot-unmatched` moved to the configuration in step 7, and not in step 5. `fix-ci-shared` has its own `enabled`.
- Before the old planner was deleted, a read-only comparison ran on the live event log. It compared 29 ticks and found 0 differences. Now the scenario tests guard the plans with stored expected plans, and the comparison script is gone.
- A step of your own with no `dailyLimit` gets 3 sessions for each target in one UTC day. Step 5 added this rule.
- The reason of an intent comes from `show.text`, else from `description`. Each default step that counted signals that a run caused in the old code has `"signal.caused": { "in": [true, false] }`.
- The default `release` step provides `released`. A successful run of such a step moves a `VERIFIED` unit to `RELEASED`.
- `started` in `show.notify` notifies only when the verdict is `act_and_report`. With the verdict `act`, the step acts with no notice.
- The run report file is in the work folder, at `<automationsWorktree>/.landing-crew/reports/<lease>.json`. `.git/info/exclude` keeps it out of git. The file is deleted when the run closes.
- The Orca adapter does not read the structured agent status of Orca. No documented command maps the terminal of a run to an agent session. Also, the states cannot tell a finished run from a failed run or a question.

### Other differences

- The classes of `define` and `merge` are gone. No step and no planner used them.
- `verify` has no condition on the role of the unit, because the old code had none.
- `close` has the condition that the unit role is author, as the old code had.
- `fix-ci-shared` has the same trigger as `fix-ci`. It and `review-bot-unmatched` act only on your own open change, as the old code did.
- The state triggers of `VERIFIED`, `RELEASED` and `CLOSED` fire once for each unit, and not once for each entry. No signal proves these states, so their intents keep the old ids.
- A state trigger does not fire while a unit is at its goal or past it, except in `CLOSED`. A unit with the role `signal` has no state, so no state trigger fires on it.
- A regression from baseline evidence no longer plans `open-regression`, because an entry from baseline evidence never fires. The step is off by default.
- A step with no `show.notify` sends no step notifications. Before, a step of your own notified you when its run finished or failed.
- A decision card always notifies. The notice that a unit is in production at its goal, and the notice that a unit regressed, are engine notices. So they always notify too.
- `delivery.verifyAfterMin` became `steps.verify.on.for`. It is one more old key.
- `provides` accepts only `verified`, `released` and `announced`, the evidence that the state machine reads.
- `order` is a field of its own, next to `session`. The default order numbers are 10, 20 and 30 for `rebase`, `fix-ci` and `address-comments`.
- A `deploy.succeeded` signal with no environment still counts as a production deploy.
- The default code host source reports only the deploys to an environment in `codeHost.prodEnvironments`. So the example step `smoke-staging` needs a source that reports the deploys to staging.
- A `bare` session gets no request for a run report, because its prompt is only its slash command.
- The record says that `landing-crew retry` arms a state trigger again. But the retry command accepts only a unit at `DEPLOYED` or `VERIFYING`, as before.
- An old key in `landing-crew.local.json` is a configuration error that names the new key, and the tick stops. Until step 9, the engine moved each old key, and `install --check` warned about it.
- No published JSON Schema file exists, and the panel does not show the titles of a manifest. No step of the migration held them. They stay planned work in [issue 1](https://github.com/azborgonovo/landing-crew/issues/1).

### Statements of this record that changed

- The table of a step: `session` no longer holds the order, and `order` has its own row.
- The signal trigger: the modifier `latestDecides`.
- The rules for every step: the rule for a signal that a run caused.
- The run report: the engine gives the path of the report.
- The table of the default steps: the conditions of `verify`, `close`, `fix-ci-shared` and `review-bot-unmatched`, the trigger of `address-comments`, the row of `fix-ci-none`, and the place of the exact conditions.
- The options considered: the structured agent status of Orca.
- The migration: steps 3 and 5, for the class of a shared rebase and the parity test.
- The example of your own configuration: the `autonomy` of each step, in the shape of [0003](0003-auto-or-ask-in-place-of-trust.md).

## Consequences

- You can read and change every capability of landing-crew in the configuration. The defaults are the examples.
- To add a source, you write a program and a manifest, and add an entry in `sources`. The engine does not change.
- The planner becomes a general evaluator of steps. The code of `plan.ts` that is not the state machine moves to `src/steps/`.
- The closed list of modifiers and operators is a contract. A change to it needs a review, a test, and an update of `docs/CONFIGURATION.md`.
- A change to the `run` prompt of a step resets the trust that the step earned, because the trust key holds the skill.
- When each migration step ships, it updates `docs/CONFIGURATION.md`, `docs/ARCHITECTURE.md`, and `docs/PORTS.md` for the source manifest, the `signal` unit, and the run report.
