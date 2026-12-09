# landing-crew

landing-crew is a delivery controller for one developer. It follows each change from the work item to production. It starts a Claude Code session in Orca for each step that a skill can do, and it asks you before each risky step.

landing-crew does the work of [agent-dispatcher](https://github.com/azborgonovo/agent-dispatcher), and replaces it. It also adds a model of the delivery, a trust model, and a guard on each tool call.

## What it does

A clock runs `landing-crew tick` every 5 minutes. Each tick does these steps:

1. It reads new signals from GitLab, Jira, the deploys, and your machine.
2. It updates the state of each work unit. A work unit is one change, from the work item to production.
3. It plans the next step of each unit.
4. It decides for each step: start it, start it and tell you, or ask you first.
5. It starts a Claude Code session in Orca for each approved step, and it follows the open sessions.

These are the steps that it starts:

| Signal | Default skill |
|---|---|
| Somebody requests your review on an MR. | `/pr-review` |
| An MR assigned to you needs a rebase, has conflicts, or is far behind its target. | `/update-branch` |
| The latest pipeline of an MR assigned to you failed because of the MR. | `/fix-failing-pipeline` |
| A person or a review bot leaves review comments on an MR assigned to you. | `/address-pr-comments` |
| A Jira work item that your query finds has no triage comment. | `/triage-work-item` |
| An MR assigned to you reached production. | None. Set `skills.verify` to check the change in production. |

The default skills come from [ai-skills](https://github.com/azborgonovo/ai-skills). landing-crew only starts the sessions, and the skills do the work.

A work unit has at most one session at a time. landing-crew does not start a session on a branch that has your own uncommitted work or an open agent.

## Decisions and the guard

Each kind of step has a blast class from 1 to 7. The class tells how far a mistake reaches: 1 stays on your machine, and 7 reaches other people. A step of class 5 or higher always waits for your answer. A step of a lower class earns trust after clean outcomes, per kind, repository and skill.

When a step needs you, landing-crew opens a decision card. A card has a question, 2 or 3 options, and a default option. A card with no answer takes its default after 24 hours. Answer a card in the Landing crew panel in Orca, or with `landing-crew answer`.

The guard is an Orca plugin. It checks each tool call of the agents in the automations worktree, before the call runs. A risky call, such as a force-push or an edit to a database migration, stops for a decision card.

## Get started

You need macOS, Node 24 or newer, and the tools in [Configuration](docs/CONFIGURATION.md#requirements).

1. Clone this repository, for example to `~/code/landing-crew`.
2. Run `npm ci` in the clone.
3. Write your local configuration:
   - If you used agent-dispatcher, run `bin/landing-crew import-dispatcher ~/code/agent-dispatcher`.
   - Else, copy `landing-crew.local.example.json` to `landing-crew.local.json`, and set your values.
4. Run `bin/landing-crew install --check`. Fix each problem that it shows.
5. Run `bin/landing-crew install` to load the clock job.
6. Load the Orca plugin, and set its "landing-crew folder" to your clone, as [Operations](docs/OPERATIONS.md#load-the-orca-plugin) describes.

The first tick records the current signals as the baseline, and it starts no session. From the second tick, each new signal can start a session.

To move from agent-dispatcher, follow [Switch from agent-dispatcher](docs/OPERATIONS.md#switch-from-agent-dispatcher).

## Documentation

- [Configuration](docs/CONFIGURATION.md): the requirements and every configuration key.
- [Operations](docs/OPERATIONS.md): the commands, the clock job, the plugin, and how to fix problems.
- [Architecture](docs/ARCHITECTURE.md): the modules, the event log, and the state of a work unit.
- [Ports](docs/PORTS.md): the contract of each adapter.
- [Contributing](docs/CONTRIBUTING.md): how to run the tests and change the code.
- [Decisions](docs/decisions/): the decision records.

## License

MIT. See [LICENSE](LICENSE).
