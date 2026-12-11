# Extend landing-crew

This guide shows how to change what landing-crew does, and how to connect it to other tools. Each task changes only `landing-crew.local.json` or a program of your own. None of them changes the engine.

Before you start, read [How landing-crew works](OVERVIEW.md). It explains signals, steps, sources, and adapters.

| To | Do this | Section |
|---|---|---|
| Use another skill for a step | Change one key. | [Change the skill of a step](#change-the-skill-of-a-step) |
| Stop a capability | Change one key. | [Turn a step off](#turn-a-step-off) |
| React to a signal in a new way | Add a step. | [Add a step](#add-a-step) |
| React to a signal from a new tool | Write a source, then add a step. | [Add a source](#add-a-source) |
| Use another code host, tracker, or agent runtime | Write an adapter. | [Replace an adapter](#replace-an-adapter) |

After each task, run `landing-crew install --check`, and fix each problem that it shows. A tick does nothing while the configuration has an error.

## Change the skill of a step

The `run` of a step is the prompt that starts the agent session. To use your own skill, set it in `landing-crew.local.json`:

```json
{ "steps": { "fix-ci": { "run": "/my-fix-pipeline {url}" } } }
```

`{url}` is the URL of the merge request or the work item. [Templates](CONFIGURATION.md#templates) gives the other values that a prompt can use.

A skill that needs you must ask in its session, and end its turn. landing-crew reads the question from the end of the terminal, so end the skill with a clear question.

A new `run` starts with no trust. The step proposes, or acts at its `autonomy.start` level, until it earns trust again.

## Turn a step off

Set `enabled` to `false`:

```json
{ "steps": { "review": { "enabled": false } } }
```

To see the id of each step, run `landing-crew config --print`.

## Add a step

A step connects a signal, or a state of a work unit, to an agent session.

1. Run `landing-crew config --print`. Find a default step that is close to what you need.
2. Copy it under `steps` in `landing-crew.local.json`, with a new id.
3. Change its trigger `on`, its conditions `where`, and its prompt `run`.
4. Set `autonomy.class` from 1 to 7. Class 1 stays on your machine. Class 7 reaches other people. A step of class 5 or higher always waits for your answer.
5. Run `landing-crew install --check`.

This step asks you, then investigates each high alert on a service of your group. The `alert.fired` signal comes from the source in [Add a source](#add-a-source).

```json
{
  "steps": {
    "investigate-alert": {
      "description": "When a high alert fires on a service of my group, ask me, then investigate.",
      "on": { "signal": "alert.fired" },
      "where": {
        "signal.data.repo": { "matches": "^gitlab\\.example/my-group/" },
        "signal.data.severity": { "in": ["high", "critical"] }
      },
      "target": "unit",
      "run": "/investigate {signal.data.url}",
      "session": "alone",
      "autonomy": { "class": 1, "start": "propose" },
      "show": { "label": "Alert: {signal.data.title}", "notify": ["planned", "finished", "failed"] }
    }
  }
}
```

A step of your own with no `autonomy.dailyLimit` starts at most 3 sessions for each target in one UTC day. [Steps](CONFIGURATION.md#steps) gives every field. [Conditions](CONFIGURATION.md#conditions) gives every operator of `where`.

## Add a source

A source is a program that reports signals from one tool. The engine runs it on each tick with one JSON request on stdin, and reads one JSON answer on stdout. You can write it in any language.

1. Write the program. It reads the request, and answers with a new cursor and the new signals.
2. Write a manifest, `source.json`, that declares the signal kinds and their data fields. The manifest is optional, but `install --check` uses it to check your steps.
3. Add the source under `sources` in `landing-crew.local.json`.
4. Add a step that triggers on the new signal kind.

This is a sketch of a source of alerts in TypeScript. The cursor is the time of the newest alert that it reported.

```ts
#!/usr/bin/env node
const request = JSON.parse(await new Response(process.stdin).text())
const since = request.since_cursor ?? new Date().toISOString()
const response = await fetch(`${request.options.base_url}/alerts?since=${since}`)
const alerts: { id: string; repo: string; severity: string; title: string; url: string; at: string }[] = await response.json()

process.stdout.write(JSON.stringify({
  cursor: alerts.at(-1)?.at ?? since,
  signals: alerts.map((alert) => ({
    id: `alert-${alert.id}`,
    source: 'alerts',
    kind: 'alert.fired',
    refs: [`alert:alerts.example/${alert.id}`],
    actor: 'alerts',
    at: alert.at,
    data: { repo: alert.repo, severity: alert.severity, title: alert.title, url: alert.url },
  })),
}))
```

This is its manifest:

```json
{
  "signals": {
    "alert.fired": {
      "data": {
        "repo": { "title": "The repository of the service", "type": "string" },
        "severity": { "title": "low, high or critical", "type": "string" },
        "title": { "title": "The title of the alert", "type": "string" },
        "url": { "title": "The page of the alert", "type": "string" }
      }
    }
  }
}
```

Add the source to `landing-crew.local.json`:

```json
{
  "sources": {
    "alerts": {
      "program": "~/lc-sources/alerts/poll.ts",
      "manifest": "~/lc-sources/alerts/source.json",
      "options": { "base_url": "https://alerts.example" }
    }
  }
}
```

The first poll of a new source is a baseline: its signals start no work. From the second tick, each new signal can start a step.

If the tool fails, write an error answer and exit with a code that is not 0. The engine skips the source for that tick and keeps the old cursor, so no signal is lost. [Input ports](PORTS.md#input-ports) gives the full contract, and [How the engine calls an adapter](PORTS.md#how-the-engine-calls-an-adapter) gives the error kinds.

## Replace an adapter

An adapter fulfills one port for one product. To use another product, write a program that fulfills the same port, and point the configuration to it:

| Port | Configuration key | Contract |
|---|---|---|
| CodeHost | `sources.codeHost.program` | [CodeHost](PORTS.md#codehost) |
| Tracker | `sources.tracker.program` | [Tracker](PORTS.md#tracker) |
| Workstation | `sources.workstation.program` | [Workstation](PORTS.md#workstation) |
| AgentRuntime | `adapters.runtime` | [AgentRuntime](PORTS.md#agentruntime) |
| Notify | `adapters.notify` | [Notify](PORTS.md#notify) |

A signal must not name the product in its kind, its refs, or its data fields. If your adapter reports the same signal kinds as the default adapter, the default steps work with it.

To share the adapter with other users, add it to `adapters/` in a merge request, with contract tests in `tests/adapters.test.ts`. [Contributing](CONTRIBUTING.md) gives the steps.
