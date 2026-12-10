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
| Agent | Claude Code. A `claude -p` call tells a finished run from a run that waits for you. | Partly. Set `outcome.pattern` to stop the `claude -p` call. |
| Skills | The defaults name skills from [ai-skills](https://github.com/azborgonovo/ai-skills). | Yes. Set the `skills` keys. |

You need these tools on the `PATH`:

- `node`, `git`, and `glab`. `glab` must be logged in.
- `orca`, with the Orca app open.
- `claude`, to tell a finished run from a run that waits for you. With `outcome.pattern` set, you do not need it.
- `twg`, for the triage step only. `twg` must be logged in.

`landing-crew install` saves the folder of each tool in `state/meta/tool-path.json`. Each landing-crew command puts these folders on its `PATH`. So a command that the Orca plugin starts finds the same tools as the clock job. After you move a tool, run `landing-crew install` again.

To find problems with the tools, the logins, the runtime, and the configuration, run `bin/landing-crew install --check`. It changes nothing.

## The configuration files

The defaults are in `src/config/defaults.ts`. Do not change them for your own use.

Put your own values in `landing-crew.local.json` in the data folder. Git ignores this file. Each key in it replaces the default. An object merges key by key, and every other value replaces the default.

The data folder is the clone. To use another folder, set the environment variable `LANDING_CREW_DATA`. The tests do this.

To start, copy `landing-crew.local.example.json`.

If the configuration has an error, a tick does nothing. `landing-crew install --check` shows each error.

## Keys

### Steps and skills

| Key | Default | Meaning |
|---|---|---|
| `enabledKinds` | all six steps | The intent kinds that the engine plans. Leave a kind out to turn its step off. |
| `skills.<kind>` | see below | The prompt that starts the skill of the kind. `{url}` is the URL of the merge request or work item. An empty prompt starts no session. |
| `bareCommandKinds` | `["review"]` | The kinds whose skill starts only from a bare slash command. These kinds never share a session with another kind. |
| `unchainableKinds` | `[]` | The kinds that never share a session with another kind. |

These are the default skills:

| Kind | Default prompt |
|---|---|
| `review` | `/pr-review {url} comments-only` |
| `rebase` | `/update-branch {url}` |
| `fix-ci` | `/fix-failing-pipeline {url}` |
| `address-comments` | `/address-pr-comments {url}` |
| `triage` | `/triage-work-item {url}` |
| `verify` | empty. |

### Sessions

| Key | Default | Meaning |
|---|---|---|
| `maxRunning` | `3` | The most sessions at work at the same time. A session that waits for you does not count. |
| `closeAfterIdleMin` | `30` | A finished session closes after this many minutes. An idle agent session in the work folder that no run owns closes after this many minutes with no output. |
| `keepOpenKinds` | `["address-comments"]` | Sessions of these kinds wait for your review after they finish. They stay with the dispatched agents until you mark them complete, or until you close the session. After you mark one complete, it closes after `closeAfterIdleMin`. |
| `releaseLockAfterMin` | `1440` | A session that waits for you, or a session that waits for your review, closes after this many minutes with no activity. `0` keeps it open. |
| `jobTimeoutMin` | `90` | A session that works longer sends one notification. |
| `dailyLimits` | `{"fix-ci": 2, "address-comments": 9}` | The most sessions of a kind for one merge request in one UTC day. |
| `blockedNotifyMin` | `30` | A step that waits this long for your own work on the branch sends one notification. |
| `decisionExpiryMin` | `1440` | A step that waits to start, with no answer, is skipped after this many minutes. |
| `automationsWorktree` | `~/code/gitlab.automations` | The Orca worktree where sessions start. The guard tests the calls in this folder. |

### Code host

| Key | Default | Meaning |
|---|---|---|
| `codeHost.group` | empty | Your top-level GitLab group. You must set it. |
| `codeHost.root` | `~/code/gitlab` | The folder that holds your clones. The workstation adapter looks for uncommitted work here. |
| `codeHost.botUsername` | empty | The user name of the review bot. Empty means no bot. |
| `codeHost.botSummaryMarker` | empty | The text that the summary note of the bot starts with. |
| `codeHost.settleMin` | `5` | A review counts after its author posts nothing for this many minutes. |
| `codeHost.reviewMinThreads` | `1` | The unresolved threads from one person that count as a review. |
| `codeHost.rebaseBehindMin` | `2` | In a project that merges with merge commits, a merge request this many commits behind gets a rebase. `0` turns it off. A project with fast-forward merges gets a rebase at 1 commit. |
| `codeHost.prodEnvironments` | `["production", "prod"]` | The names of the GitLab environments that count as production. A list in `landing-crew.local.json` replaces this list. A stopped environment does not count. If more than one environment matches, the latest deploy counts. |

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
| `delivery.goal` | `auto` | The state where a unit stops. `auto` is `VERIFIED` with a verify skill, else `DEPLOYED`. |
| `delivery.verifyAfterMin` | `60` | The verify session starts this many minutes after the deploy. |
| `delivery.deployStuckMin` | `2880` | A merged unit that is not in production after this many minutes goes into the daily notification. |
| `delivery.watchWindowMin` | `10080` | After the release, a unit with no regression for this many minutes closes. |
| `delivery.flags` | `false` | Set it to `true` only with an adapter that reports feature flags. |

### Autonomy

| Key | Default | Meaning |
|---|---|---|
| `autonomy.classes.<kind>` | see `defaults.ts` | The blast class of the kind, from 1 to 7. A kind with no class waits. |
| `autonomy.startLevels.<kind>` | `act_and_report` for the six steps | The level before the kind earns trust: `act`, `act_and_report`, or `propose`. A kind with no level proposes. |
| `autonomy.promoteAfter` | `5` | Clean outcomes in a row that move a kind up one level, per repository and skill. |
| `autonomy.precedentDays` | `90` | An answer applies again to the same kind and repository for this many days. It never applies to class 5 to 7. |
| `autonomy.actionRules` | see `defaults.ts` | The tool calls that need a decision. Each rule has a `tool` pattern, a `pattern` on the command or a `path` pattern, a `class`, and a `reason`. A call of class 4 or more asks. |
| `guardTtlSec` | `900` | The maximum age of the rules snapshot. The guard denies every call with an older snapshot. Keep it above the clock interval. |

To make a step ask you each time, set its start level to `propose`. To let a step act with no notification, set it to `act`.

### Outcome of a session

Each session runs as a plain agent, so it reports no outcome. landing-crew reads the end of its terminal to tell a finished session from a session that waits for you. The `claude -p` call reads the last message of the agent from the saved Claude session, and reads the terminal only when it finds no saved session. The tool output on the terminal above a finished report can look like an open problem to the model.

The model sometimes calls a finished report a question. If it answers INPUT, the adapter asks a second time. If the model answers DONE, or answers INPUT two times, landing-crew keeps the verdict for that message and that prompt. A change to the prompt file makes the model read the message again. In all other cases, the session waits for you, and the next poll asks again. A failed call counts as INPUT for that poll.

| Key | Default | Meaning |
|---|---|---|
| `outcome.pattern` | empty | A regular expression. Its first group captures `done`, `needs-input`, or `failed`. Empty uses a `claude -p` call. |
| `outcome.model` | `haiku` | The model of the `claude -p` call. |
| `outcome.promptFile` | `outcome-prompt.txt` | The system prompt of the `claude -p` call. |
| `outcome.summaryPromptFile` | `summary-prompt.txt` | The system prompt of a second `claude -p` call. It reads the task of a session that waits for you and its last messages. It writes two short sentences without links, at most 160 characters, for the panel and the notification: where the work stands, and what the session waits for. Empty turns the call off. |

### Adapters

| Key | Default | Meaning |
|---|---|---|
| `adapters.codeHost` | `adapters/gitlab/main.ts` | The CodeHost adapter. |
| `adapters.tracker` | `adapters/jira/main.ts` | The Tracker adapter. |
| `adapters.workstation` | `adapters/workstation/main.ts` | The Workstation adapter. |
| `adapters.runtime` | `adapters/orca/main.ts` | The AgentRuntime adapter. |
| `adapters.notify` | `adapters/notify/main.ts` | The adapter for notifications. |
| `adapterTimeoutSec` | `180` | An adapter that takes longer is skipped for the tick. |

A path is relative to the clone, or absolute. An empty path turns the port off. With no runtime adapter, landing-crew plans and decides, and starts no session.

## Use your own tools

To use another product for a port, write an adapter program for it. [PORTS.md](PORTS.md) gives the contract of each port. Then set its path in `adapters`.

To use your own skills, set the `skills` keys. A skill must take the URL as its argument. A skill that needs you asks in its session, and ends its turn. landing-crew finds the question from the end of the terminal, so a skill that ends with a clear question works best.
