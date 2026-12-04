# ratchet

The pi package `@srobroek/pi-ratchet` runs a measurable process through repeated rounds. Each
round makes one change. The plugin measures it and keeps it only when a target metric improves
beyond noise and the guard metrics stay within their budgets.

The design is in [`docs/design/pi/ratchet.md`](../../docs/design/pi/ratchet.md).

## Status

The engine, the runner, the git workspace and the approvals exist, and the pi adapter in
`pi-src/ratchet.ts` registers the tools and the `/ratchet` command. The engine is pure decision logic in `pi-src/engine/`.

## Engine

The engine in `pi-src/engine/` has no I/O. Every module takes plain values and returns plain values, so tests run it without git or a model.

| Module | Role |
| --- | --- |
| `rows.ts` | The result row of one measured case, and the slots a round schedules. |
| `stats.ts` | Paired comparison of a candidate with a reference, per split, with optional intervals. |
| `power.ts` | Minimum detectable effect at 80% power. The joint power over splits assumes the splits are independent. The Welch effect is declined below 5 samples per arm. |
| `budget.ts` | Parses guard budgets (`relative` or `absolute`), resolves them against the baseline mean and checks a guard. |
| `policy-ratchet.ts` | `decideRatchet` maps statistics, guards, gates and slot coverage to one decision. |
| `rigor.ts` | The `light`, `medium` and `full` presets, with overrides, resolved to concrete knobs. |
| `stop.ts` | Stop rules: plateau, maximum rounds, maximum active wall time and maximum spend. |
| `spend.ts` | Prices model usage for the spend rule. |

### Decisions

`decideRatchet` checks these rows in order. The first that applies decides.

1. A scheduled slot has no scored row: `rerun` to resume the missing slots.
2. A gate is false in a scored slot, or a required gate is absent from a scored row: `revert`.
3. A guard loses more than its budget against the baseline: `revert`.
4. A target is down on any split: `revert`.
5. A target is up on every required split: `keep`.
6. With a split, a target is up on train only: `revert` as an overfit suspect.
7. With a split, a target is up on test only: `rerun` once with doubled reps, then `revert`.
8. Otherwise: `revert`.

`requiredSplits` lists the splits the run needs evidence from: `all` without a split, else `train` and `test`. When a target or guard has no comparison for one of them, or intervals are on and the samples are too few, the decision is `refused`. The engine does not guess.

Each reason has a `redacted` form. Reasons that reveal test-split results read `not kept` there, so the analyzer never learns them.

## Runner

`pi-src/runner.ts` measures a variant. It has no pi imports.

- `buildSchedule` orders the executions. Interleaved rounds run the arms in one balanced block per case and rep (ABBA, then BAAB). Serial rounds finish one arm before the next starts. Batch mode runs one execution per variant and rep, and the case list travels in a file.
- `armsForRound` picks the arms of a round: the parent, the candidate, and the baseline when the round re-measures it. It drops the baseline arm when the parent is the baseline.
- `runMeasurement` starts the approved command for each unit, enforces timeouts and concurrency, and captures stdout and stderr. It writes `results.jsonl` and `errors.jsonl` for each variant.

Rows are parsed by the engine's `rows.ts`, so one definition of a row serves both.

## Workspace

`pi-src/workspace.ts` holds the git work of a run. Git runs through `execFileSync` with an argument array, so no value passes through a shell.

- `createRunWorkspace` makes the run worktree and the `ratchet/<run>` branch. Run ids must match `[A-Za-z0-9][A-Za-z0-9._-]*`.
- `commitAttempt` commits an attempt and `saveAttemptRef` keeps a ref to it, so reverted attempts stay reachable.
- `resetToBest` resets the run worktree to the best commit. It never runs outside that worktree.
- `changedFiles` and `checkChangePaths` compare the files changed since the best commit with the allowed change globs and list those outside them.
- `hashFrozenPaths` and `frozenHashChanges` hash the frozen paths and report any that changed between two hashes.

## Approvals

`pi-src/approvals.ts` builds the setup packet, hashes it into the approval key and asks through a channel. `pi-src/approvals-inbox.ts` adds the Plannotator Inbox channel.

- The pi dialog is the default. In the TUI it shows the packet in a custom view. In RPC mode it writes `.ratchet/<run>/setup.md` and asks with a select.
- When `plannotator` is on `PATH`, the Inbox asks first. The plugin spawns `plannotator inbox call <action> <json>` without a shell, one action per call, and sends the packet as a `:::question` with the choices Approve, Revise and Abort. The question text carries the approval key.
- The plugin polls `read_thread` and accepts one reply: a question of that message, with the approval key in its text, in state `sent`, answered with exactly one of the three labels. Any other answer, a skip, free text or a wrong state is not an approval. Waiting ends after 12 hours, without an approval.
- The channel is unavailable, and the pi dialog asks instead, when the Inbox is off, `plannotator` is missing, the version is outside 0.29.17 up to 0.30.0, or a reply cannot be read.
- `relayChannel` is the last resort: the agent relays the person's answer and the setup packet says that the approval rests on the agent. Nothing selects it yet.

Tests use a fake process runner and never contact an Inbox. The read-back shape comes from the CLI's help and tool schemas. A live round trip is untested.

## Prerequisites

`git` is required. `wt`, `gh` and `glab` are optional. The companion `pi-subagents` is required
for the analyzer, and `@plannotator/pi-extension` is optional.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-subagents` | yes | the analyzer subagent of each round | `pi install npm:pi-subagents` |
| `@plannotator/pi-extension` | no | setup approval through the Plannotator Inbox | `pi install npm:@plannotator/pi-extension` |
