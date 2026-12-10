# CLAUDE.md

landing-crew is a delivery controller. A clock runs `landing-crew tick` every 5 minutes. The tick reads signals from GitLab, Jira, the deploys and your machine. It plans the next step of each work unit, and starts a Claude Code session in Orca for each step. Read `docs/ARCHITECTURE.md` before you change the engine.

## Rules

- Run `npm test` after each change. All tests must pass. Run `npm run typecheck` before you commit.
- Add a test for each change in behavior. See `docs/CONTRIBUTING.md`.
- Keep the module boundaries in `docs/ARCHITECTURE.md`. A module in `src/` imports another module only through its `index.ts`. `tests/boundaries.test.ts` enforces this.
- Keep every product call in an adapter in `adapters/`. The engine never names Orca, GitLab, Jira or macOS. It talks to an adapter through JSON on stdin and stdout.
- If you change a port contract, update its table in `docs/PORTS.md` and the shared contract tests.
- Put new configuration keys in `src/config/defaults.ts` with a default value. If the value of a key belongs to one person or one company, put the key in `landing-crew.local.example.json` with a placeholder value.
- When you change a behavior, update the document that describes it. The table in `docs/CONTRIBUTING.md` shows which document holds each topic.
- Write the documentation in plain English, as `docs/CONTRIBUTING.md` describes.
- Do not write to `state/` or `logs/` of the clone that the live clock job runs from. Tests use a temporary data folder (`LANDING_CREW_DATA`).
- Do not load or approve the Orca plugin in `plugin/`. The owner does this.

## Orca plugin UI

When you change a view in `plugin/`, follow the UI standards of Orca. The panel must look like a native part of the Orca sidebar.

- Build the panel only from the components of the `orca` module, such as `List`, `ListItem`, `Badge`, `Collapsible`, `Callout`, and `EmptyState`. Do not add custom HTML, CSS, colors, or fonts.
- Use the `Tone`, `IconName`, size, and gap values that Orca gives. Do not invent new values.
- Show a list of items as `ListItem` rows, as the native Orca sidebar does. Use `Collapsible` for content that is secondary, and `Callout` for a warning or an error.
- Before you write a new pattern, read the typings in `plugin/.orca/types`. `orca plugin types` writes them. Use the component that Orca offers for the job.
- Run `orca plugin check .` in `plugin/`. Then look at the panel with `orca plugin shot . --panel landing-crew-inbox --scenario busy --theme light`, and again with `--theme dark`.
- Add a scenario to `plugin/src/panel.check.ts` for each new state of the panel.
- If your change alters the `busy` scenario, make `docs/images/panel.png` again. `docs/CONTRIBUTING.md` gives the command.

## No personal or company data

This repository is public. Never commit data that belongs to a person, a team, or a company. This rule applies to code, tests, documentation, and commit messages.

- Do not commit real names, user names, email addresses, GitLab groups, project paths, Jira keys, Jira queries, bot names, hostnames, or tokens.
- Do not commit absolute paths that contain a user name or an organization name, such as `/Users/<name>/` or `~/code/<organization>/`.
- Put each real value in `landing-crew.local.json`. Git ignores this file.
- In tracked files, use placeholders, such as `my-group`, `review-bot`, `PROJ`, `gitlab.example`, and `~/code/landing-crew`.
- Before you commit, read the staged diff. If you find a real value, replace it with a placeholder.

There are two exceptions:

- The copyright line in `LICENSE`.
- Links to the public repositories of the owner on `github.com/azborgonovo`, such as `ai-skills`.
