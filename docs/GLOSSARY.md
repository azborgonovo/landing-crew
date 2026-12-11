# Glossary

The documents of landing-crew use each of these words with one meaning only.

| Term | Meaning |
|---|---|
| Adapter | A program that fulfills one port for one product, such as GitLab for the CodeHost port. It reads one JSON request on stdin, and writes one JSON answer on stdout. |
| Autonomy | The module that gives each intent a verdict: start, start and tell you, or wait for your answer. |
| Baseline | The signals of the first poll of a source. A baseline signal starts no work. |
| Blast class | A number from 1 to 7 that tells how far a mistake of a step reaches. Class 1 stays on your machine. Class 7 reaches other people. |
| Decision card | A question to you about a step that waits to start, with the options "run" and "skip". |
| Engine | The code in `src/`. It holds all the logic, and it names no product. |
| Event log | The file `state/events.jsonl`. The engine only adds lines to it, and finds all its state from it. |
| Goal | The state of a work unit where landing-crew stops working on it. |
| Guard | The part of the Orca plugin that checks each tool call of an agent before the call runs. |
| Intent | A plan to run one step on one target. Autonomy gives each intent a verdict. |
| Lease | The hold of one run on one work unit. A unit has one lease at a time. |
| Manifest | The `source.json` file that declares the signal kinds of a source and their data fields. |
| Port | The contract between the engine and one kind of tool, such as a code host or a tracker. |
| Run | One agent session that landing-crew started for one or more steps. |
| Session | A Claude Code session in the agent runtime. A run has one session. |
| Signal | A fact from a tool, such as "a pipeline failed" or "a review was requested". |
| Skill | The instructions that an agent follows to do a step, such as `/fix-failing-pipeline`. |
| Source | A program that reports signals from one tool. |
| State | The position of a work unit in the development cycle, such as `IN_REVIEW` or `DEPLOYED`. |
| Step | A rule in the configuration that connects a signal, or a state of a work unit, to an agent session. |
| Target | The thing that a step acts on: a merge request, a work item, or the whole work unit. |
| Tick | One pass of the loop. A clock runs a tick every 5 minutes. |
| Trust | The level that a step earns after clean outcomes. With more trust, a step of a low blast class starts without your answer. |
| Work unit | One change, from the work item to production. It holds the work item and every merge request for it. |
