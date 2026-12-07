# 0001: A TypeScript engine with JSON adapters

Status: accepted

## Context

agent-dispatcher is a zsh script. It worked for one developer, but the delivery model of landing-crew needs more than a script can hold: an event log, the state of each work unit, a trust model, and a guard. The design asks for these properties:

- The engine names no product, so that each product can change without a change to the engine.
- The tests run on macOS, Linux, and Windows, with no network.
- The tool starts with one command, with no build step.

## Decision

- The engine is TypeScript, and Node 24 runs it directly. Node strips the types, so there is no build step. `tsc` checks the types in the tests and in CI only.
- Each adapter is a separate program. The engine sends one JSON request on stdin, and reads one JSON answer on stdout. A test replaces a product CLI with a fake program.
- The configuration is JSON: the defaults in `src/config/defaults.ts`, and your values in `landing-crew.local.json`.
- The state is one append-only file of JSON events. Each module finds its state again from the log on each tick.
- The tests use the test runner of Node, with no test library.

## Changes from the plan

- A rule in the guard snapshot matches a path with a regular expression, `path_pattern`, and not a glob. The guard and the engine then use one kind of pattern.
- The plan asked for a switch that moves the ownership of each watcher from agent-dispatcher to landing-crew. landing-crew is a new repository with its own state, so you stop agent-dispatcher first, and the first tick of landing-crew records a baseline. No watcher has two owners.
- The review skill sets `disable-model-invocation`, and an Orca worker wraps its spec as pasted text. So a review starts as a plain agent with its slash command as the first prompt. A `claude -p` call, or `outcome.pattern`, then tells a finished review from a review that waits.
- The rule that tells a worker how to ask a question is in the Orca adapter, and not in the engine. The engine names no product.
- If the guard never read a snapshot, it lets a call pass. A tick writes the snapshot before it starts a run, so no run of landing-crew can be at work then. This keeps the agents of other tools working before the first tick.
- The work unit state `DECIDED` exists, but no adapter reports a decision, so the engine does not set it.

## Consequences

- You need Node 24 or newer.
- The code uses only syntax that Node can strip: no `enum`, no `namespace`, and no parameter properties.
- Each adapter starts a process for each request. A tick runs few requests, so the cost is small.
- To support another product, you write a program for its port. You do not change the engine.
