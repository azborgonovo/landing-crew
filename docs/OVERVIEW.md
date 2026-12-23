# How landing-crew works

This page explains landing-crew in three ideas. Read it first. Then go to the other documents for the details.

landing-crew is a delivery controller (a loop that moves your work forward). It follows each of your changes from the work item to production. When something happens to a change, it starts a Claude Code session to do the next step.

The design has three parts:

1. A development cycle for each unit of work.
2. One configuration file, where you choose the signals and the actions.
3. An extension model, where you connect landing-crew to other tools.

```mermaid
flowchart LR
    T[Your tools<br/>code host · tracker · deploys] -->|signals| A[Adapters]
    A --> E[Engine<br/>work units and their states]
    C[Configuration<br/>sources and steps] --> E
    E -->|start a step| A2[Runtime adapter]
    A2 --> S[Agent session<br/>runs a skill]
    S -.->|asks| Y[You]
```

## 1. The development cycle

A work unit is one change, from the work item to production. It holds the work item and every merge request for it.

Each unit moves through a fixed list of states:

```text
NEW → DEFINED → IN_REVIEW → MERGED → DEPLOYED → VERIFIED → RELEASED → ANNOUNCED → CLOSED
```

A unit can also become `REGRESSED` (a problem appeared in production) or `ABANDONED` (every merge request closed without a merge). The goal of a unit is the state where landing-crew stops working on it.

A clock runs `landing-crew tick` every 5 minutes. Each tick does the same work:

1. It reads the new signals, such as a failed pipeline or a review request.
2. It updates the state of each unit.
3. It plans the next step of each unit.
4. It gives each step a verdict: start at once, or wait for your answer.
5. It starts an agent session for each approved step, and follows the open sessions.

Each merge request of a unit has at most one session at a time. A step on the whole unit, such as `verify`, runs alone. A step set to ask waits for your answer. A step set to auto starts by itself. [The work unit](ARCHITECTURE.md#the-work-unit) and [One tick](ARCHITECTURE.md#one-tick) give the details.

## 2. The configuration file

You choose what landing-crew does in one file, `landing-crew.local.json`. The defaults come from the code, and your file changes only the keys that you set. Run `landing-crew config --print` to see the full result.

The file has two main parts:

- Sources: the programs that report signals, such as GitLab, Jira, or an alert system.
- Steps: the rules that connect a signal, or a state of a unit, to an agent session.

A step answers four questions:

| Question | Field | Example |
|---|---|---|
| When does it start? | `on` | The signal `pipeline.failed`, or the state `DEPLOYED`. |
| For which changes? | `where` | Only the repositories of your group. |
| What does the agent do? | `run` | The skill `/fix-failing-pipeline {url}`. |
| Does it wait for you? | `autonomy` | `auto` starts by itself. `ask` waits for your answer. |

Each capability of landing-crew is a step. You can change a default step, turn it off, or add a step of your own. [Steps](CONFIGURATION.md#steps) gives every field.

## 3. The extension model

The engine names no product. It talks to each product through a port (a contract for one kind of tool). An adapter is a program that fulfills one port for one product. The engine runs it with one JSON request on stdin, and reads one JSON answer on stdout. So you can write an adapter in any language.

landing-crew comes with adapters for these tools:

| Port | Job | Adapter |
|---|---|---|
| Code host | Merge requests, pipelines, deploys | GitLab |
| Tracker | Work items | Jira |
| Agent runtime | Start and follow agent sessions | Orca with Claude Code |
| Workstation | Your uncommitted work and your own agents | Your clones |
| Notify | Messages to you | Desktop notifications on macOS and Linux |
| Clock | Runs a tick every 5 minutes | launchd on macOS |

You can extend landing-crew at three levels:

- Change a skill. Set the `run` of a step to the skill that you prefer.
- Add a source. Write a program that reports new signals, and add a step that uses them.
- Replace an adapter. Write an adapter for another code host, tracker, or agent runtime.

[Extend landing-crew](EXTENDING.md) gives the steps of each level, with an example. [Ports](PORTS.md) gives the contract of each port.

## Where to go next

| To | Read |
|---|---|
| Install and start | [Get started](../README.md#get-started) |
| Change what landing-crew does | [Extend landing-crew](EXTENDING.md) |
| Look up a configuration key | [Configuration](CONFIGURATION.md) |
| Use the commands and the panel | [Operations](OPERATIONS.md) |
| Connect a new tool | [Ports](PORTS.md) |
| Change the engine | [Architecture](ARCHITECTURE.md) |
| Find the meaning of a term | [Glossary](GLOSSARY.md) |
