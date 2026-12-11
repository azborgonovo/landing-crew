# Contributing

This document explains how to change the code and the documentation of landing-crew.

## Run the tests

```sh
npm ci
npm run check
```

`npm run check` runs `npm run typecheck`, then `npm test`. CI runs the two as separate steps, so that a failed step shows which one broke. CI runs on Ubuntu and Windows for each push. To run the same steps on macOS, start the `ci-macos` workflow by hand: `gh workflow run ci-macos`.

`npm test` runs every `tests/*.test.ts` file with the test runner of Node. The tests need no network, and they start no session. Each test that writes files uses a new temporary folder.

The tests of the Orca plugin run in Orca's test kit:

```sh
cd plugin
orca plugin test .
orca plugin check .
```

`orca plugin check` validates the plugin, and renders each panel once.

## How the tests work

`tests/helpers.ts` has the shared parts:

- `at(min)` gives a time a number of minutes after a fixed start.
- `recv(kind, data)` makes a `signal.received` event.
- `runStarted` and `runFinished` make the events of a run.
- `FakeRuntime` stands in for the AgentRuntime port. It records each call, and answers each poll from its `polls` map.
- `deliveryConfig`, `policy`, and `dispatchConfig` give the configuration of each module, with changes.

The adapter tests run the real adapter programs with a fake CLI. `tests/fixtures/fake-cli.mjs` reads a list of routes. The first route whose pattern matches the arguments gives the answer. The test points `LANDING_CREW_BIN_GLAB`, `LANDING_CREW_BIN_ORCA`, or `LANDING_CREW_BIN_TWG` to the fake.

The test files follow the modules:

| File | What it tests |
|---|---|
| `tests/store.test.ts` | The event log, the lock, and the projections. |
| `tests/intake.test.ts` | The adapter client, the baseline, duplicates, and `caused_by`. |
| `tests/delivery.test.ts` | The state of a unit and the intents. |
| `tests/steps.test.ts` | The step evaluator, its operators and modifiers, and the plan of each scenario. |
| `tests/autonomy.test.ts` | Verdicts, trust, precedent, cards, and the guard rules. |
| `tests/dispatch.test.ts` | Leases, starts, and how a run is followed. |
| `tests/loop.test.ts` | A whole tick, and the `tick` command. |
| `tests/api.test.ts` | The Engine API. |
| `tests/guard.test.ts` | The decision of the guard. |
| `tests/adapters.test.ts` | The contract of each adapter. |
| `tests/boundaries.test.ts` | The module boundaries, and that the engine names no product. |
| `tests/cli.test.ts` | The `status` command. |
| `tests/config.test.ts` | The configuration, and the saved tool folders. |

`tests/scenarios.ts` holds the event logs of the delivery tests, by name. `tests/fixtures/scenario-plans.json` holds the expected plan of each scenario: the intent ids, kinds and signals, the events, and the next step of each unit. The scenario tests in `tests/steps.test.ts` plan each scenario, with the default steps and with the late steps on, and require the expected plan.

If you change a behavior on purpose, write the new plans into the file, and read its diff before you commit it:

```sh
UPDATE_EXPECTED=1 node --test tests/steps.test.ts
```

If you move a trigger of a default step from the code to its `on`, add scenarios for its conditions first. Do not put an event of a real log in a scenario.

## Add a test

1. Find the test file for the module that you change.
2. Add a `test` whose name says what it proves.
3. Run `npm test`.

## Rules for the code

`CLAUDE.md` holds the rules for every change: the tests, the module boundaries, the adapters, the configuration keys, and personal data. They apply to people and agents alike. Two more rules apply to the TypeScript:

- The code is TypeScript that Node runs directly. Use only syntax that Node can strip: no `enum`, no `namespace`, and no parameter properties. Each import of a local file ends in `.ts`.
- `bin/landing-crew` has no file extension, so Node runs it as JavaScript. Keep it free of TypeScript syntax.

## Change the Orca plugin

Follow the UI standards of Orca, so that the panel looks like a native part of the Orca sidebar:

- Build the panel only from the components of the `orca` module, such as `List`, `ListItem`, `Badge`, `Collapsible`, `Callout`, and `EmptyState`. Do not add custom HTML, CSS, colors, or fonts.
- Use the `Tone`, `IconName`, size, and gap values that Orca gives. Do not invent new values.
- Show a list of items as `ListItem` rows, as the native Orca sidebar does. Use `Collapsible` for content that is secondary, and `Callout` for a warning or an error.
- Before you write a new pattern, read the typings in `plugin/.orca/types`. `orca plugin types` writes them. Use the component that Orca offers for the job.

Then make sure that the panel is correct:

1. Add a scenario to `plugin/src/panel.check.ts` for each new state of the panel.
2. Run `orca plugin check .` in `plugin/`.
3. Look at the panel with `orca plugin shot . --panel landing-crew-inbox --scenario busy --theme light`, and again with `--theme dark`.

The screenshot in the README comes from the `busy` scenario. That scenario holds placeholder data only. If your change alters it, make the screenshot again. Hide the Orca window, then run this command in `plugin/`:

```sh
orca plugin shot . --panel landing-crew-inbox --scenario busy --theme dark --width 380 --out ../docs/images/panel.png
```

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/). Write the description in the past tense, and say why you made the change:

```
fix: removed redundant token refresh to prevent race condition on concurrent requests
```

## Documentation

Write the documentation in plain English:

- Keep each sentence short: at most 20 words in a procedure, and 25 words in a description.
- Use the imperative in a procedure: "Delete the file."
- Use simple tenses and the active voice.
- Put the condition before the command: "If the test fails, read the log."
- Use one word for one thing in all the documents, as [GLOSSARY.md](GLOSSARY.md) defines it. For example, the documents use "configuration" for the keys in `landing-crew.local.json`.

Put each topic in its document:

| Topic | Document |
|---|---|
| What the tool is, and how to start | `README.md` |
| The three ideas of the design, on one page | `docs/OVERVIEW.md` |
| How to change a step, add a source, or replace an adapter | `docs/EXTENDING.md` |
| The meaning of each term | `docs/GLOSSARY.md` |
| The modules, the event log, and the states | `docs/ARCHITECTURE.md` |
| The requirements and the configuration keys | `docs/CONFIGURATION.md` |
| The commands, the install, and how to fix problems | `docs/OPERATIONS.md` |
| The contract of each adapter | `docs/PORTS.md` |
| The reasons for a decision that is hard to change | `docs/decisions/` |
| How to change the code | `docs/CONTRIBUTING.md` |
