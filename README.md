<div align="center">

# landing-crew

**Your changes, landed. From the work item to production, with Claude Code agents and you in control.**

[![CI](https://github.com/azborgonovo/landing-crew/actions/workflows/ci.yml/badge.svg)](https://github.com/azborgonovo/landing-crew/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24+](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)
![macOS · Linux · Windows](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-lightgrey)

[Overview](docs/OVERVIEW.md) · [Get started](#get-started) · [How it works](#how-it-works) · [Commands](#commands) · [Documentation](#documentation)

</div>

---

landing-crew is a delivery controller (a loop that moves your work forward) for a software engineer on a team. It follows each of your changes from the work item to production. When a signal arrives, it starts a Claude Code session in Orca with the skill that you prefer for that step. The agent finishes the work, or it prepares the work so that you start with the context ready. Before each risky step, it asks you.

New to landing-crew? [How landing-crew works](docs/OVERVIEW.md) explains the development cycle, the configuration file, and the extension model on one page.

## Why landing-crew

You spend your time on the work with the most impact, and the agents do the delivery work around it. landing-crew runs where you already work. It comes ready for GitLab, Jira, Claude Code, and Orca. To use another code host, tracker, or agent runtime, write an [adapter](docs/EXTENDING.md#replace-an-adapter) that talks JSON on stdin and stdout. It also connects to [the skills that you prefer](docs/CONFIGURATION.md#steps).

## Highlights

- **One loop for the full delivery.** From the work item to production.
- **Skills do the work.** You choose the skill for each step.
- **You choose what waits for you.** Each step starts by itself or asks you first.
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

Then add Claude Code permission rules, so that an agent cannot answer its own decision card and asks you before a risky command. landing-crew does not check the tool calls of an agent. [Limit what an agent can do](docs/OPERATIONS.md#limit-what-an-agent-can-do) gives the rules.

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

Each merge request of a work unit has at most one session at a time, and a step on the whole unit runs alone. [How landing-crew works](docs/OVERVIEW.md) explains the cycle on one page, and [The panel](docs/OPERATIONS.md#the-panel) tells what the panel shows.

### What it handles

| Signal | Default skill |
|---|---|
| Somebody requests your review on an MR. | `/pr-review` |
| An MR assigned to you needs a rebase, has conflicts, or is far behind its target. | `/update-branch` |
| The latest pipeline of an MR assigned to you failed because of the MR. | `/fix-failing-pipeline` |
| A person or a review bot leaves review comments on an MR assigned to you. | `/address-pr-comments` |
| A Jira work item that your query finds has no triage comment. | `/triage-work-item` |
| An MR assigned to you reached production. | None. Set `steps.verify.run` to check the change in production. |

The default skills come from [ai-skills](https://github.com/azborgonovo/ai-skills). landing-crew only starts the sessions. The skills do the work.

### Change it, or connect your own tools

Each capability is a step in the configuration. You can change the skill of a step, turn it off, or add a step of your own. To react to a signal from another tool, write a source: a program that reports signals as JSON. [Extend landing-crew](docs/EXTENDING.md) gives the steps and a full example.

### You stay in control

Each step starts by itself (`auto`) or asks you first (`ask`). A step that asks waits for your answer in the panel. The release and announce steps ask by default, and so does a rebase of a branch that other people push to. Your Claude Code permission rules and hooks apply to each session. [Limit what an agent can do](docs/OPERATIONS.md#limit-what-an-agent-can-do) tells how.

## Commands

```sh
landing-crew status                  # the open sessions, the steps that wait to start, and the active units
landing-crew answer <card> run|skip  # start or skip a step that waits
landing-crew pause <unit>            # stop the planning for one unit (resume <unit> starts it again)
```

[Operations](docs/OPERATIONS.md#commands) lists every command.

## Documentation

Start with the overview, then pick the document for your task.

| Document | Read it to |
|---|---|
| [How landing-crew works](docs/OVERVIEW.md) | Understand the development cycle, the configuration file, and the extension model. Start here. |
| [Extend landing-crew](docs/EXTENDING.md) | Change a step, add a step or a source, or replace an adapter. |
| [Configuration](docs/CONFIGURATION.md) | Look up the requirements and every configuration key. |
| [Operations](docs/OPERATIONS.md) | Run the commands, install the clock job and the plugin, and fix problems. |
| [Ports](docs/PORTS.md) | Look up the contract of each adapter. |
| [Architecture](docs/ARCHITECTURE.md) | Change the engine: the modules, the event log, and the states of a work unit. |
| [Contributing](docs/CONTRIBUTING.md) | Run the tests, and change the code or the documents. |
| [Glossary](docs/GLOSSARY.md) | Find the meaning of a term, such as step, run, or work unit. |
| [Decisions](docs/decisions/) | Read why the design is as it is. |

## License

MIT. See [LICENSE](LICENSE).
