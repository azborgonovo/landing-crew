# 0003: Auto or ask in place of blast classes and trust

Status: accepted

## Context

[0002](0002-sources-and-steps-model.md) gave each step a blast class from 1 to 7 and a start level: `act`, `act_and_report`, or `propose`. Clean outcomes raised the level, and one failure lowered it. An answer `run` on a card applied again to the same kind and repository for 90 days. The guard, an Orca plugin hook, checked each tool call of an agent against `autonomy.actionRules`.

In practice, the parts did little:

- Every default step with a run started at `act_and_report`. Only a rebase of a shared branch, and the steps of class 5 or higher, asked.
- Earned trust could only make `verify` silent after 5 clean runs, or make `review` and `triage` ask after one failure.
- The owner runs Claude Code with permission deny rules and `PreToolUse` hooks. These already stop a risky tool call in every session, so the guard did the same job a second time.
- When the clock job stopped, the guard snapshot aged out, and the guard denied every call in the automations worktree.

## Decision

- Each step has `autonomy.start`: `auto` or `ask`. A step with no start asks.
- `autonomy.askWhen` holds conditions. If they hold for the signal of an intent, the intent asks, even on an `auto` step. It replaces `autonomy.raise`.
- The outcomes of runs do not change a verdict. A card covers one intent only.
- `show.notify` alone decides the notification at the start of a run.
- A decision card shows the cost from the `show.card.cost` of its step, or no cost.
- The guard, `landing-crew allow`, `autonomy.actionRules` and `guardTtlSec` are gone. Claude Code permission rules and hooks limit what an agent can do.
- The engine writes `state/session-scope.json`, so the plugin still knows which agents belong to a run.
- The engine ignores the removed keys `autonomy.class`, `autonomy.raise`, `autonomy.promoteAfter` and `autonomy.precedentDays`.

## Options considered

- **Keep three levels and drop only the classes.** Rejected. The difference between `act` and `act_and_report` was one notification, and `show.notify` already chooses it.
- **Keep the precedent.** Rejected. One answer then changed the behavior of a step for 90 days, and nothing in the configuration showed it. To stop the questions, set the step to `auto`.
- **Fail on the removed keys.** Rejected. One person used the tool when this record was written, and that person replaces the local configuration.

## Consequences

- You read the behavior of each step in the configuration alone. The event log no longer changes it.
- A step that asks keeps asking until you set it to `auto`.
- An agent can run `landing-crew answer`. Add a Claude Code deny rule for it, as [Limit what an agent can do](../OPERATIONS.md#limit-what-an-agent-can-do) shows.
