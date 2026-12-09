# Contributing

This document explains how to change the code and the documentation of landing-crew.

## Run the tests

```sh
npm ci
npm test
npm run typecheck
```

`npm test` runs every `tests/*.test.ts` file with the test runner of Node. The tests need no network, and they start no session. Each test that writes files uses a new temporary folder.

The tests of the Orca plugin run in Orca's test kit:

```sh
cd plugin
orca plugin test .
orca plugin validate .
```

The screenshot in the README comes from the `busy` scenario in `plugin/src/panel.check.ts`. That scenario holds placeholder data only. To make the screenshot again, hide the Orca window, then run this command in `plugin/`:

```sh
orca plugin shot . --panel landing-crew-inbox --scenario busy --theme dark --width 380 --out ../docs/images/panel.png
```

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
| `tests/autonomy.test.ts` | Verdicts, trust, precedent, cards, and the guard rules. |
| `tests/dispatch.test.ts` | Leases, starts, and how a run is followed. |
| `tests/loop.test.ts` | A whole tick, and the `tick` command. |
| `tests/api.test.ts` | The Engine API. |
| `tests/guard.test.ts` | The decision of the guard. |
| `tests/adapters.test.ts` | The contract of each adapter. |
| `tests/boundaries.test.ts` | The module boundaries, and that the engine names no product. |

## Add a test

1. Find the test file for the module that you change.
2. Add a `test` whose name says what it proves.
3. Run `npm test`.

## Rules for the code

- The code is TypeScript that Node runs directly. Use only syntax that Node can strip: no `enum`, no `namespace`, and no parameter properties. Each import of a local file ends in `.ts`.
- `bin/landing-crew` has no file extension, so Node runs it as JavaScript. Keep it free of TypeScript syntax.
- A module in `src/` imports another module only through its `index.ts`.
- The engine never names a product. Each product call goes in an adapter in `adapters/`.
- Put each new configuration key in `src/config/defaults.ts`, with a default.
- Do not commit personal or company data. Use placeholders, such as `my-group`, `review-bot`, `PROJ`, and `gitlab.example`.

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
- Use one word for one thing in all the documents. For example, the documents use "configuration" for the keys in `landing-crew.local.json`.

Put each topic in its document:

| Topic | Document |
|---|---|
| What the tool is, and how to start | `README.md` |
| The modules, the event log, and the states | `docs/ARCHITECTURE.md` |
| The requirements and the configuration keys | `docs/CONFIGURATION.md` |
| The commands, the install, and how to fix problems | `docs/OPERATIONS.md` |
| The contract of each adapter | `docs/PORTS.md` |
| The reasons for a decision that is hard to change | `docs/decisions/` |
| How to change the code | `docs/CONTRIBUTING.md` |
