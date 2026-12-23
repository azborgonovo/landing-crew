# Operations

This document explains how to run landing-crew, answer the agents, and fix problems. Run each command in the clone, or put `bin/` on your `PATH`.

## Commands

| Command | What it does |
|---|---|
| `landing-crew tick` | Runs one tick. The clock job runs this command every 5 minutes. |
| `landing-crew tick --follow-only` | Follows the open sessions. It reads no signals and starts no session. |
| `landing-crew status` | Shows the open sessions, the steps that wait to start, and the active units. A session that needs you shows its question. Add `--all` for every unit, or `--json` for JSON. |
| `landing-crew decisions` | Shows the steps that wait to start: the decision cards of the steps that ask first. |
| `landing-crew answer <card> run\|skip` | Starts or skips a step that waits. The first characters of the card id are enough. |
| `landing-crew pause <unit>` | Stops the planning for one unit. `resume <unit>` starts it again. The name that `status` prints, such as `app!12` or `PROJ-7`, is enough. |
| `landing-crew retry <unit>` | Plans the verify step of a unit in production again, on the next tick. A step of your own with a trigger on `DEPLOYED` plans again too. Use it after a verify run failed, or after you stopped one. |
| `landing-crew stop <session>` | Closes one session on the next tick. The first characters of the session id are enough. |
| `landing-crew complete <session>` | Marks a session that waits for your review complete. It moves to "Completed", and closes after `closeAfterIdleMin`. |
| `landing-crew close <session>` | Closes one completed session on the next tick. If the agent works again before that tick, the session stays open. |
| `landing-crew close-finished` | Closes the finished sessions now. It waits for a running tick. |
| `landing-crew tail <session> [lines]` | Prints the end of the transcript of one session. |
| `landing-crew api <call> [json]` | Calls the Engine API, and prints its JSON answer. The panel uses this command. |
| `landing-crew config --print` | Prints the effective configuration as JSON: the defaults and your own values. Copy a default step from it as the start of your own. |
| `landing-crew install` | Loads the clock job. `--check` finds problems and changes nothing. An old configuration key is one of these problems. `--print` prints the job. |
| `landing-crew repair-runtime` | Starts sessions again after you fix the runtime adapter. |

## Install the clock job

1. Run `bin/landing-crew install --check`. Fix each problem that it shows.
2. Run `bin/landing-crew install`.

On macOS, the command writes the launchd job `local.landing-crew` to `~/Library/LaunchAgents/`, and loads it. The job runs a tick at once, then every 5 minutes. Its output goes to `logs/clock.log`.

On Linux, the command prints a line for `crontab -e`. On Windows, it prints a Task Scheduler command.

To stop the clock job on macOS, run this command:

```sh
launchctl bootout gui/$(id -u)/local.landing-crew
```

To start it again, run `bin/landing-crew install`.

## Load the Orca plugin

The Orca plugin in `plugin/` holds the Landing crew panel. Load it yourself. Do not let an agent load or approve it.

1. Run `orca plugin install ~/code/landing-crew/plugin`. Orca shows what the plugin gets, and the command to run with `--approve <fingerprint>`. The plugin reads the status of the agents (`agent:read`), so that the panel shows a session that waits for you at once.
2. Read the list, then run that command.
3. In the plugin configuration in Orca, set "landing-crew folder" to the full path of your clone, for example `~/code/landing-crew`. `landing-crew install` prints this path on its own line. Copy the path only, with no period at the end.
4. If you use `LANDING_CREW_DATA`, set "Data folder" to the same folder.
5. If Orca does not find Node 24 on its `PATH`, set "Node command" to the full path of `node`.
6. If the panel says that `orca` does not exist, set "Orca command" to the full path of `orca`. Without that setting, the plugin uses `orca` in `ORCA_CLI_BIN_DIR`, or on the `PATH`.

Orca runs a copy of the plugin folder, and not your clone. So "landing-crew folder" is necessary, and a change to `plugin/` applies only after you install the plugin again. After you pull a change to `plugin/`, do step 1 again. If the plugin asks for no new access, Orca keeps your approval. If it asks for new access, do step 2 again too.

## The panel

Open the panel from the right sidebar of Orca. If "landing-crew folder" is empty or wrong, the panel shows the value and the path that it did not find.

The panel reloads on its own when the engine status changes: after each tick, and after each answer, stop, close, or retry. When an agent in the work folder changes status, the plugin runs `landing-crew tick --follow-only` about 2 seconds later. So a session that starts to wait for you shows "Needs you" in a few seconds, and not after the next tick. The refresh button reads the status at once.

Under the title, the panel shows how many agents and steps need you, how many agents are at work, how many runs wait for your review, and when the engine last checked the sessions. "Check now" runs `landing-crew tick --follow-only` at once, and the panel reloads when the tick ends. If no tick checked the sessions for more than 10 minutes, the panel shows "The status is out of date". Then make sure that the clock job runs.

The panel has two sections. Each row has buttons with an icon. Hold the pointer on a button to see its name.

"Dispatched agents" shows a row for each open session that did not finish, and for each run that waits for your review. The rows come in the order of the badges below. A row has these parts:

- The title: the merge request or work item, and the name of the run. The name is the `show.label` of each step of the run, or the step id.
- A badge: "Needs you", "Failed", "State unknown", "Review", "Long run" (more than 90 minutes), or "Working". "Review" marks a finished run of a step with `show.keepOpen`, such as address-comments. It shows the time since the run finished, and it sends no "needs you" notification.
- A summary in two short sentences without links. The first says where the work stands. The second says what the session waits for, or what comes next for a finished run. If landing-crew has no summary, the row shows the first sentence of the question. You read the full question and answer it in the session.
- "Open session", if Orca still has the terminal of the session open. A press brings that terminal to the front.
- "Open MR" and "Open work item", for each one that the run has.
- "Mark complete", for a run in review. Press it after you followed up on the run. The run moves to "Completed".
- "Stop agent", if Orca still has the terminal of the session open. The panel asks you to confirm. Then landing-crew closes the session at once, and not on the next tick. If you closed the terminal yourself, the next tick removes the row.

"Completed" shows the runs that finished, with the badge "Completed" and the time since the run finished. For a run that you marked complete, the time counts from your mark. The list is hidden when the panel opens. Press the expand button beside the heading to show it. The panel hides the section when no run finished. A finished run stays in it until landing-crew closes its session.

To close the session of a completed run before `closeAfterIdleMin`, press the check icon, "Close session". The panel does not ask you to confirm. The engine saves the transcript, then closes the session in a few seconds. If the agent works again before the close, the session stays open. This button takes the place of "Stop agent" on a completed run.

"Stuck units" shows the units that wait for you outside a session. The panel hides the section when no unit waits. These units show:

- A step that asks first and waits to start, with "Start" and "Skip".
- A unit that is stuck at `MERGED`, or that regressed, with its state, its mark, and the time since it became stuck.
- A unit that your own work holds back, with the reason, such as uncommitted changes on its branch.
- A unit where a step on the whole unit waits for the open sessions on its merge requests, or where the merge requests wait for a session on the whole unit.
- A paused unit, with "Resume".

Each stuck unit has "Open MR" and "Open work item", for each one that it has. Orca asks you to allow a host on the first press.

When the panel loads, the plugin asks Orca which terminals are open. If Orca does not answer, "Open session" shows on each run that has a session. If Orca then cannot show the terminal, the panel shows the reason. If you closed the terminal after the panel loaded, the panel says that the session is closed and reads the status again, so the button goes away. `orca plugin logs local.landing-crew` shows the reason of each press that failed.

## Answer the agents

An agent that needs you asks in its own session, and you get a notification. The panel marks the agent "Needs you". Press "Open session", and answer in the session. If the question starts with "The session stopped on an error", do what it says in the session, such as type "continue" or run `/login`.

A step that asks first waits to start under "Stuck units". Press "Start" or "Skip" in the panel, or run `landing-crew decisions`, then `landing-crew answer <card> run` or `skip`. A step with no answer is skipped after `decisionExpiryMin`.

## Limit what an agent can do

landing-crew does not check the tool calls of an agent. Each session is a plain Claude Code session, so your Claude Code [permission rules](https://code.claude.com/docs/en/permissions) and [hooks](https://code.claude.com/docs/en/hooks) apply to it. Do these steps when you set up landing-crew.

1. Open `~/.claude/settings.json`. The rules in this file apply to every session. To limit only the sessions of landing-crew, use `.claude/settings.json` in the automations worktree.
2. Add the deny rules for `landing-crew answer`. Without them, an agent can answer its own decision card, and start a step that waits for you.
3. Add ask rules for the commands that reach other people or production. An ask rule stops the call until you approve it in the session, also in auto mode.

The rules of steps 2 and 3 look like this. Change the ask rules to the tools of your team:

```json
{
  "permissions": {
    "deny": ["Bash(*landing-crew answer *)", "Bash(*landing-crew api answer *)"],
    "ask": [
      "Bash(git push *--force*)", "Bash(git push *-f *)",
      "Bash(glab mr merge *)", "Bash(gh pr merge *)",
      "Bash(kubectl apply *)", "Bash(kubectl delete *)", "Bash(terraform apply *)", "Bash(helm upgrade *)"
    ]
  }
}
```

If a rule list already exists in the file, add the rules to it.

## Look at the work

- `landing-crew status` shows the sessions, the steps that wait to start, and the units that need attention.
- `logs/landing-crew.log` has one line for each action of the engine.
- `logs/clock.log` has the output of each tick.
- `logs/transcripts/` has the transcript of each closed session.
- `state/adapters/orca/sessions/` has the saved Claude session of each closed session. The adapter moves it there, so that Orca stops offering to resume it.

`status` also shows each agent session in the work folder that no run owns, with the status `not tracked`. A tick closes it after `closeAfterIdleMin` minutes with no output. Do not start your own sessions in the work folder, because the tick closes them too.

## Fix problems

| Problem | Cause | What to do |
|---|---|---|
| The log says "Skipped the tick: another tick or command holds the engine lock". | A tick or command was still running. | Nothing. The next tick runs. A lock from a dead process is removed. |
| The log says "Skipped the codeHost adapter for this tick". | GitLab did not answer, or `glab` is not logged in. | Run `glab auth status`. The cursor stays, so no signal is lost. |
| `status` says "Sessions do not start". | The runtime adapter answered in an unknown shape. | Read `logs/landing-crew.log`, fix the adapter or update Orca, then run `landing-crew repair-runtime`. |
| The panel says "landing-crew folder" is empty, or that a path does not exist. | Orca runs a copy of the plugin, and the setting does not point to your clone. | Set "landing-crew folder" in the plugin configuration to the full path of your clone. |
| A tick stops with "Stopped: ... in the configuration". | The configuration has an error. | Run `landing-crew install --check`, and fix `landing-crew.local.json`. |
| A unit stays at `MERGED` with the mark `no production deploy`. | The project has no available environment named in `codeHost.prodEnvironments` with a deploy. | Add the name of the production environment of the project to `codeHost.prodEnvironments` in `landing-crew.local.json`, or ignore the unit. |
| A verify run failed, you stopped it, or its session closed before it finished. The unit has the mark `verify failed`. | landing-crew plans one verify run for each deploy. | Run `landing-crew retry <unit>`. |
| `status` says that a URL waits for the open session on another one. | A step on the whole unit, such as `verify` or `triage`, runs alone in its unit. | If the session waits for your review, run `landing-crew complete <session>`. It closes after `closeAfterIdleMin`. Else answer the session, or let it finish. |
| A step does not start on a merge request. | Your own work or agent is on the branch, or the daily limit is reached. | Look under "Stuck units" in the panel, or run `landing-crew status --all`, and read `logs/landing-crew.log`. |
| The panel shows "State unknown" on a session. | The last tick could not read the state of the session. `logs/landing-crew.log` gives the reason. | If the reason says that a tool is missing, run `landing-crew install` again. It saves the folder of each tool. |
