# 0004: One session per merge request in place of one per unit

Status: accepted

## Context

A unit had one lease at a time. When a work item had two merge requests, the second one waited until the session on the first one closed. A session that waits for your review stays open for up to `releaseLockAfterMin`, which is 24 hours by default. So the second merge request could wait for a day, while no agent was at work.

## Decision

- A run of steps with the target `change` holds one merge request. Two merge requests of one unit can have open sessions at the same time.
- A run with a step of the target `item` or `unit` holds the whole unit. It starts only when no session of the unit is open, and no other session of the unit starts while it is open.
- A kind that is no longer in the configuration counts as a step on the whole unit, because its target is not known.
- Your own work on a branch holds back only the merge request of that branch.

## Options considered

- **Keep one lease per unit.** Rejected by the owner, because of the wait.
- **Let only a session in review stop holding the unit.** Rejected. A merge request still waits while an agent works on the other one.
- **Let a waiting step on the whole unit hold back new sessions on merge requests.** Rejected. A session in review then makes a merge request wait again.

## Consequences

- Two agents can work on related merge requests at the same time, and neither one knows about the other. They can make choices that do not fit together.
- One unit can use more than one slot of `maxRunning`.
- A step on the whole unit can wait for a long time, if there is always an open session on one of the merge requests. `landing-crew status` shows that it waits.
