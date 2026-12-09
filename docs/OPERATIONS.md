# Operations

This document explains how to run landing-crew, switch from agent-dispatcher, answer decisions, and fix problems. Run each command in the clone, or put `bin/` on your `PATH`.

## Commands

| Command | What it does |
|---|---|
| `landing-crew tick` | Runs one tick. The clock job runs this command every 5 minutes. |
| `landing-crew tick --follow-only` | Sends the answers and follows the open sessions. It reads no signals and starts no session. |
| `landing-crew status` | Shows the open sessions, the decision cards, and the active units. Add `--all` for every unit, or `--json` for JSON. The sessions include each agent session in the work folder that no run owns, with the status `not tracked`. A tick closes it after `closeAfterIdleMin` minutes with no output. |
| `landing-crew decisions` | Shows the open decision cards. |
| `landing-crew answer <card> <option>` | Answers a decision card. The first characters of the card id are enough. |
| `landing-crew pause <unit>` | Stops the planning for one unit. `resume <unit>` starts it again. |
| `landing-crew stop <session>` | Closes one session on the next tick. The first characters of the session id are enough. |
| `landing-crew close-finished` | Closes the finished sessions now. It waits for a running tick. |
| `landing-crew tail <session> [lines]` | Prints the end of the transcript of one session. |
| `landing-crew api <call> [json]` | Calls the Engine API, and prints its JSON answer. The panel uses this command. |
| `landing-crew install` | Loads the clock job. `--check` finds problems and changes nothing. `--print` prints the job. |
| `landing-crew repair-runtime` | Starts sessions again after you fix the runtime adapter. |
| `landing-crew import-dispatcher <folder>` | Writes `landing-crew.local.json` from the configuration of an agent-dispatcher clone. |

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

The Orca plugin in `plugin/` holds the guard and the Landing crew panel. Load it yourself. Do not let an agent load or approve it.

1. Run `orca plugin install ~/code/landing-crew/plugin`. Orca shows what the plugin gets, and the command to run with `--approve <fingerprint>`.
2. Read the list, then run that command.
3. In the plugin configuration in Orca, set "landing-crew folder" to the full path of your clone, for example `~/code/landing-crew`. `landing-crew install` prints this path on its own line. Copy the path only, with no period at the end.
4. If you use `LANDING_CREW_DATA`, set "Data folder" to the same folder.
5. If Orca does not find Node 24 on its `PATH`, set "Node command" to the full path of `node`.
6. If the panel says that `orca` does not exist, set "Orca command" to the full path of `orca`. Without that setting, the plugin uses `orca` in `ORCA_CLI_BIN_DIR`, or on the `PATH`.

Open the panel from the right sidebar of Orca. If "landing-crew folder" is empty or wrong, the panel shows the value and the path that it did not find.

The panel shows a card for each running agent. The agents that need you come first, then the agents in an unknown state, then the long runs, and then the other agents at work. A card has these parts:

- A badge: "Needs you", "State unknown", "Long run" (more than 90 minutes), or "Working".
- "Open session", if Orca still has the terminal of the session open. A press brings that terminal to the front.
- "Open" and the name of the merge request, if the run has one.
- "Stop". The panel asks you to confirm. Then landing-crew closes the session at once, and not on the next tick.

A run that finished or failed moves to the "Ended runs" section, which is closed when the panel opens. Its card has the outcome and the links, but no "Stop". A failed run can keep an open terminal, so you can still read what went wrong.

When the panel loads, the plugin asks Orca which terminals are open. If Orca does not answer, "Open session" shows on each run that has a session. If Orca then cannot show the terminal, the panel shows the reason. `orca plugin logs local.landing-crew` shows the reason of each press that failed.

If a session asks the question of a decision, and Orca still has its terminal open, the decision shows an "Open session" link to that terminal. If Orca cannot show that terminal, the merge request opens instead. The "Open" link of a decision, and a press on a stuck unit, open the merge request in your browser. Orca asks you to allow the GitLab host on the first press.

Orca runs a copy of the plugin folder, and not your clone. So "landing-crew folder" is necessary, and a change to `plugin/` applies only after you install the plugin again. After you pull a change to `plugin/`, do steps 1 and 2 again. Orca asks for a new approval, because the files changed.

The guard tests the tool calls of agents in the automations worktree only. If the clock job stops, the rules snapshot gets old after 15 minutes. The guard then denies every call in that worktree, until a tick runs again.

## Switch from agent-dispatcher

Do these steps in this order, so that the two tools never run at the same time:

1. Stop the agent-dispatcher job, and disable it so that it does not start again when you log in:

   ```sh
   launchctl bootout gui/$(id -u)/local.automations
   launchctl disable gui/$(id -u)/local.automations
   ```

2. Wait for its open sessions to finish, or close them in Orca.
3. In the landing-crew clone, run `npm ci`.
4. Run `bin/landing-crew import-dispatcher ~/code/agent-dispatcher`. Read the `landing-crew.local.json` that it writes. If the file exists, the command stops and changes nothing. Compare the file with the agent-dispatcher configuration yourself, or move the file away and run the command again.
5. Run `bin/landing-crew install --check`, and fix each problem.
6. Run `bin/landing-crew install`.
7. Load the Orca plugin, as [Load the Orca plugin](#load-the-orca-plugin) describes.

landing-crew does not read the state of agent-dispatcher. Its first tick records the open merge requests, failed pipelines, and comments as the baseline, and it starts no session. So no event that agent-dispatcher handled starts again.

To go back to agent-dispatcher, do these steps:

1. Stop the landing-crew job:

   ```sh
   launchctl bootout gui/$(id -u)/local.landing-crew
   ```

2. Enable the agent-dispatcher job again:

   ```sh
   launchctl enable gui/$(id -u)/local.automations
   ```

3. Run `./install.sh` in the agent-dispatcher clone.

The guard of the plugin denies every call in the automations worktree 15 minutes after the landing-crew job stops. So disable the plugin too, with `orca plugin disable local.landing-crew`.

## Answer a decision

A step that needs you opens a decision card, and you get a notification. These are the ways to answer:

- In the Landing crew panel in Orca, press the option.
- In a terminal, run `landing-crew decisions`, then `landing-crew answer <card> <option>`.

The panel runs a follow-only tick at once, so the session gets the answer in a few seconds. An answer from the terminal reaches the session on the next tick.

A card with no answer takes its default after `decisionExpiryMin`. For a step, the default is skip.

## Look at the work

- `landing-crew status` shows the sessions, the cards, and the units that need attention.
- `logs/landing-crew.log` has one line for each action of the engine.
- `logs/clock.log` has the output of each tick.
- `logs/transcripts/` has the transcript of each closed session.
- `state/adapters/orca/sessions/` has the saved Claude session of each closed session. The adapter moves it there, so that Orca stops offering to resume it.

## Fix problems

| Problem | Cause | What to do |
|---|---|---|
| The log says "Skipped the tick: another tick or command holds the engine lock". | A tick or command was still running. | Nothing. The next tick runs. A lock from a dead process is removed. |
| The log says "Skipped the codeHost adapter for this tick". | GitLab did not answer, or `glab` is not logged in. | Run `glab auth status`. The cursor stays, so no signal is lost. |
| `status` says "Sessions do not start". | The runtime adapter answered in an unknown shape. | Read `logs/landing-crew.log`, fix the adapter or update Orca, then run `landing-crew repair-runtime`. |
| The panel says "landing-crew folder" is empty, or that a path does not exist. | Orca runs a copy of the plugin, and the setting does not point to your clone. | Set "landing-crew folder" in the plugin configuration to the full path of your clone, with no period at the end. |
| An agent in the automations worktree gets "the guard snapshot is older than its ttl". | The clock job does not run. | Run `launchctl print gui/$(id -u)/local.landing-crew`, or `landing-crew install` again. |
| A tick stops with "Stopped: ... in the configuration". | The configuration has an error. | Run `landing-crew install --check`, and fix `landing-crew.local.json`. |
| A unit stays at `MERGED` with the mark `no production deploy`. | The project has no available environment named in `codeHost.prodEnvironments` with a deploy. | Add the name of the production environment of the project to `codeHost.prodEnvironments` in `landing-crew.local.json`, or ignore the unit. |
| A step does not start on a merge request. | Your own work or agent is on the branch, or the daily limit is reached. | Run `landing-crew status --all`, and read `logs/landing-crew.log`. |
