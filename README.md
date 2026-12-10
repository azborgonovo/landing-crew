<div align="center">

# landing-crew

**Your changes, landed. From the work item to production, with Claude Code agents and you in control.**

[![CI](https://github.com/azborgonovo/landing-crew/actions/workflows/ci.yml/badge.svg)](https://github.com/azborgonovo/landing-crew/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24+](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)
![macOS · Linux · Windows](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-lightgrey)

[Get started](#get-started) · [How it works](#how-it-works) · [Commands](#commands) · [Documentation](#documentation)

</div>

---

landing-crew is a delivery controller (a loop that moves your work forward) for a software engineer on a team. It follows each of your changes from the work item to production. When a signal arrives, it starts a Claude Code session in Orca with the skill that you prefer for that step. The agent finishes the work, or it prepares the work so that you start with the context ready. Before each risky step, it asks you.

## Why landing-crew

You spend your time on the work with the most impact, and the agents do the delivery work around it. landing-crew runs where you already work. It comes ready for GitLab, Jira, Claude Code, and Orca. To use another code host, tracker, or agent runtime, write an [adapter](docs/PORTS.md) that talks JSON on stdin and stdout. It also connects to [the skills that you prefer](docs/CONFIGURATION.md#steps-and-skills).

## Highlights

- **One loop for the full delivery.** From the work item to production.
- **Skills do the work.** You choose the skill for each step.
- **Trust that you give step by step.** Risky steps always wait for you.
- **A guard on each tool call.** Risky agent calls, such as a force-push, stop before they run.
- **Your work comes first.** No session starts on a branch with your uncommitted work.
- **A panel in Orca.** See each agent at work, and open its session, MR, or work item.

<p align="center">
  <img src="docs/images/panel.png" alt="The Landing crew panel in Orca. It shows the agents at work, an agent that needs you, a run that waits for your review, the completed runs, and the stuck units." width="380">
</p>

## Get started

You need Node 24 or newer, and the tools in [Requirements](docs/CONFIGURATION.md#requirements).

```sh
git clone https://github.com/azborgonovo/landing-crew.git ~/code/landing-crew
cd ~/code/landing-crew
npm ci

cp landing-crew.local.example.json landing-crew.local.json   # then set your values
bin/landing-crew install --check                              # fix each problem that it shows
bin/landing-crew install                                      # load the clock job
```

On macOS, `install` loads the clock job. On Linux and Windows, it prints the job for you to add. [Install the clock job](docs/OPERATIONS.md#install-the-clock-job) gives the steps. On Windows, run each command as `node bin/landing-crew`.

Then load the Orca plugin, and set its "landing-crew folder" to your clone. [Load the Orca plugin](docs/OPERATIONS.md#load-the-orca-plugin) gives the steps.

The first tick records the current signals as the baseline, and it starts no session. From the second tick, each new signal can start a session.

## How it works

A clock job runs `landing-crew tick` every 5 minutes. A work unit is one change, from the work item to production.

```mermaid
flowchart LR
    S[Signals<br/>GitLab · Jira · deploys · machine] --> U[Update<br/>each work unit]
    U --> P[Plan<br/>the next step]
    P --> D{Decide}
    D -->|start| R[Claude Code session<br/>in Orca]
    D -->|start and tell you| R
    D -->|ask first| C[Start or skip<br/>in the panel]
    C -->|start| R
    R -.->|asks you| Y[You answer<br/>in the session]
    R -->|finishes| F[Completed<br/>closes when idle]
```

Each tick does these steps:

1. It reads new signals.
2. It updates the state of each work unit.
3. It plans the next step of each unit.
4. It decides for each step: start it, start it and tell you, or ask you first.
5. It starts a session for each approved step, and it follows the open sessions.

A work unit has at most one session at a time. landing-crew closes a finished session after 30 minutes. [Load the Orca plugin](docs/OPERATIONS.md#load-the-orca-plugin) tells which sessions wait for your review first, and what the panel shows.

### What it handles

| Signal | Default skill |
|---|---|
| Somebody requests your review on an MR. | `/pr-review` |
| An MR assigned to you needs a rebase, has conflicts, or is far behind its target. | `/update-branch` |
| The latest pipeline of an MR assigned to you failed because of the MR. | `/fix-failing-pipeline` |
| A person or a review bot leaves review comments on an MR assigned to you. | `/address-pr-comments` |
| A Jira work item that your query finds has no triage comment. | `/triage-work-item` |
| An MR assigned to you reached production. | None. Set `skills.verify` to check the change in production. |

The default skills come from [ai-skills](https://github.com/azborgonovo/ai-skills). landing-crew only starts the sessions. The skills do the work.

### Trust and the guard

Each kind of step has a blast class from 1 to 7. The class tells how far a mistake reaches: 1 stays on your machine, and 7 reaches other people.

- A step of class 5 or higher always waits for your answer.
- A step of a lower class earns trust after clean outcomes, per kind, repository, and skill.

A step that waits for your answer shows under "Stuck units" in the panel, with "Start" and "Skip". If nobody answers in 24 hours, the step is skipped.

When an agent needs you during its work, it asks in its own session. The panel marks the agent "Needs you", and "Open session" takes you there.

The guard is an Orca plugin. It checks each tool call of the agents in the automations worktree, before the call runs. A risky call, such as a force-push or an edit to a database migration, stops. The agent then asks you in its session. To approve the call, type the `! landing-crew allow <guard-call>` command that the agent gives you.

## Commands

```sh
landing-crew status                  # the open sessions, the steps that wait to start, and the active units
landing-crew decisions               # the steps that wait to start
landing-crew answer <card> run|skip  # start or skip a step that waits
landing-crew allow <guard-call>      # approve one tool call that the guard stopped
landing-crew tail <session> [lines]  # the end of the transcript of one session
landing-crew pause <unit>            # stop the planning for one unit (resume <unit> starts it again)
landing-crew retry <unit>            # verify a unit in production again
landing-crew stop <session>          # close one session on the next tick
landing-crew complete <session>      # mark a session in review complete
```

[Operations](docs/OPERATIONS.md#commands) lists every command.

## Documentation

| Document | Contents |
|---|---|
| [Configuration](docs/CONFIGURATION.md) | The requirements and every configuration key. |
| [Operations](docs/OPERATIONS.md) | The commands, the clock job, the plugin, and how to fix problems. |
| [Architecture](docs/ARCHITECTURE.md) | The modules, the event log, and the state of a work unit. |
| [Ports](docs/PORTS.md) | The contract of each adapter. |
| [Contributing](docs/CONTRIBUTING.md) | How to run the tests and change the code. |
| [Decisions](docs/decisions/) | The decision records. |

## License

MIT. See [LICENSE](LICENSE).
