# ratchet

The pi package `@srobroek/pi-ratchet` runs a measurable process through repeated rounds. Each
round makes one change. The plugin measures it and keeps it only when a target metric improves
beyond noise and the guard metrics stay within their budgets.

The design is in [`docs/design/pi/ratchet.md`](../../docs/design/pi/ratchet.md).

## Status

The engine, the runner, the git workspace, the approvals and the pi adapter exist. The engine is pure decision logic in `pi-src/engine/`.
This release has no final holdout measurement and does not open pull requests: `final_cases` and `pr` other than `off` are rejected.

## Approval

Any file in the run worktree is writable by the agent's shell, so no file can hold authority. The approval lives only in the memory of the extension process:

- On load the extension makes a random key with `crypto.randomBytes`. The key is never written.
- When the user confirms the setup (or the pilot command), the extension records the HMAC of the digest of the exact approved snapshot: config, command, frozen-file hashes, split and budgets. It keeps the snapshot in memory.
- Every launch (pilot, baseline, round, rerun) verifies that record, checks that `config.json` and the frozen files still equal the snapshot, and runs from the snapshot. The job goes to the detached worker over its stdin, so no file is re-read later.
- The worker enforces the wall and spend caps before each launch, and aborts a running execution when a cap is reached. A round that finished past a cap is discarded.
- Spend under a cap: while a run has `stop.max_usd`, every `subagent` call is blocked except the read-only actions `status`, `list`, `guide` and `doctor`, because a child's cost cannot be measured reliably. The analysis runs in the parent turn, and the parent session's own spend is charged at each assistant message. A foreground workflow does return an aggregate cost, but ratchet does not trust it. Remove `max_usd` to use subagents; their reported cost is then charged best-effort and the final report carries a WARNING for any unknown spend. A run that already holds unknown spend still refuses under a cap.
- After `/reload` or a restart the key is gone. The run holds no approval: nothing launches, no gate runs, and the agent is told to call `ratchet_approve`. The user sees the setup packet again. If it equals the packet the last session approved, the run continues without a new baseline.
- `state.json` records `approval.key` for information only. It is never treated as approval. All run data (config, state, results, reports, approval packets) lives in `<git-common-dir>/ratchet/<run>/`, outside every worktree, so a harness that runs `git clean -xfd` or `git add -A` cannot touch it. The write guard on that directory (write and edit paths by real path, bash commands that name it) stays as defence in depth. `/ratchet status` shows the run dir.

## Engine

The engine in `pi-src/engine/` has no I/O. Every module takes plain values and returns plain values, so tests run it without git or a model.

| Module | Role |
| --- | --- |
| `rows.ts` | The result row of one measured case, and the slots a round schedules. |
| `stats.ts` | Paired comparison of a candidate with a reference, per split, with optional intervals. |
| `power.ts` | Minimum detectable effect at 80% power. The joint power over splits assumes the splits are independent. The Welch effect is conservative: it solves with df = min(n) - 1, a lower bound on the Welch-Satterthwaite df, so power is at least 80% for every df the gate can realise. It is declined below 2 samples per arm. |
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

Measurements are binary floating point; a change whose effect equals a budget or minimum effect exactly in decimal may fall on either side of it. The gate compares with a rounding tolerance that scales with the original measurements, which covers one-ULP artifacts, not every decimal tie.

Each reason has a `redacted` form. Reasons that reveal test-split results read `not kept` there, so the analyzer never learns them.

## Runner

`pi-src/runner.ts` measures a variant. It has no pi imports.

- `buildSchedule` orders the executions. Interleaved rounds run the arms in one balanced block per case and rep (ABBA, then BAAB). Serial rounds finish one arm before the next starts. Batch mode runs one execution per variant and rep, and the case list travels in a file.
- `armsForRound` picks the arms of a round: the parent, the candidate, and the baseline when the round re-measures it. It drops the baseline arm when the parent is the baseline.
- `runMeasurement` starts the approved command for each unit, enforces timeouts and concurrency, and captures stdout and stderr. It writes `results.jsonl` and `errors.jsonl` for each variant, with one current outcome per `(case, rep)`.
  - Each execution gets a fresh output directory, so a retry never reads an earlier execution's files. A batch retry runs only the missing cases.
  - Canonical files (`results.jsonl`, `errors.jsonl`) win over `METRIC` lines. Lines are parsed whatever the log cap.
  - An arm names a `commit`. Arms that share a `cwd` must, and the `checkout` function switches to it before each execution. Interleaved rounds and shared checkouts run one execution at a time, whatever `concurrency` says. Executions of one pinned worktree are also serialized by a lock held from the checkout until the process group is gone, so reps of a single arm never share a tree at once.
  - The harness environment never carries repository-local `GIT_*` variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the rest of `git rev-parse --local-env-vars`), even when the config sets them.
  - A single-case command that succeeds without printing `METRIC` lines is scored on `wall_s` and the `exit_ok` gate. A failed one is not scored.
  - `stage` writes a measurement under `<runDir>/.staging/<stage>`. A stopped or failed re-measurement leaves the prior results alone, and `promoteStage` swaps in the staged results only once the caller accepts them (`dropStage` discards them).
  - A trace in a case that is not a trace case stays a finding while its file exists, including when the execution was stopped.
  - A timeout, abort or stop request ends the process group once, and output is awaited for a bounded time afterwards, so a descendant that holds a pipe cannot stall a measurement.
  - Traces found in the output of a case that is not a trace case come back in `traceViolations`, for the gate to reject.
  - A harness descendant can leave the process group (`setsid`, a daemonizing helper). On Linux the runner and every checkout, reset and restore scan `/proc` for any process of the same user whose working directory or open file is under the run worktree, and refuse, naming the pids, until none remains (the runner waits up to 2 s for them to end by themselves). On a host without `/proc` only the process group is tracked, and an in-flight record that names no group cannot be resolved there: the worktree stays refused until that record is removed by hand.
  - The process group is recorded in `.inflight/` before the harness result counts. Teardown is installed before the record is written; when the write fails the group is killed and the execution fails. A record with no group (`pid: null`) is never treated as settled: recovery finds the attempt's processes by `RATCHET_OUT=<attempt dir>` in their environment and kills them, or refuses the worktree.

Rows are parsed by the engine's `rows.ts`, so one definition of a row serves both.

## Workspace

`pi-src/workspace.ts` holds the git work of a run. Git runs through `execFileSync` with an argument array, so no value passes through a shell.

- `createRunWorkspace` makes the run worktree and the `ratchet/<run>` branch. Run ids must match `[A-Za-z0-9][A-Za-z0-9._-]*`.
- `commitAttempt` commits an attempt and `saveAttemptRef` keeps a ref to it, so reverted attempts stay reachable.
- `commitAttempt` and `saveAttemptRef` first prove ownership as well. `resetToBest` resets the run worktree to the best commit. `checkoutCommit` and `restoreBranch` switch it to a commit and back. Every destructive command first proves that the path is the registered linked worktree of the repository, on the right branch, and git runs without the repository-local `GIT_*` variables.
- Every checkout, reset and restore runs from a clean tree: `git clean -ffdx`, which also removes ignored build outputs, so one execution cannot read what another built. The `keepIgnored` globs of `createRunWorkspace` (root-relative, for example `node_modules`) are kept. `verifyPinned` fails when any other ignored file remains.
- Run data (results, errors, traces, journals, in-flight records, stages, the attempt counter and every `RATCHET_OUT`) lives in `<git-common-dir>/ratchet/<run>/`, outside every worktree (`paths.ts`: `runDir`, `reserveRunDir`; `RunWorkspace.runDir`). `createRunWorkspace` reserves a new run directory exclusively and refuses an id that an earlier run used; `openRunWorkspace` resumes an existing run, checking `run.json` (run id, creation time, worktree identity). After each execution the runner stops any process still marked `RATCHET_OUT=<attempt dir>` (or with its cwd or an open file there) on Linux, and keeps the in-flight record while one remains. A harness that runs `git clean -xfd` or `git add -A` in the measured checkout can neither delete nor stage it. `runMeasurement` refuses a `runDir` inside the tree of a measured arm.
- `$RATCHET_OUT` is not inside any repository: the runner sets `GIT_CEILING_DIRECTORIES` (appended to an existing value with `:`) to the real path of `<git-common-dir>/ratchet`, so git discovery from the run directory stops before the main `.git`. A harness that needs git must use `git -C <its start directory>` (the measured arm's cwd), never `cd "$RATCHET_OUT" && git ...`, which would otherwise read the main checkout's HEAD instead of the pinned commit.
- After teardown the runner waits for the harness's process group to have no live member; a defunct (unreaped) member does not count. While one is live the in-flight record stays, and the runner publishes nothing, and does not restore the branch.
- v1 measures a complete checkout: `core.sparseCheckout` and skip-worktree entries (`git ls-files -v` lines starting with `S`) are refused, because `git status` does not report the files they omit.
- `changedFiles` and `checkChangePaths` compare the files changed since the best commit (renames count as a deletion and an addition) with the allowed change globs and list those outside them.
- `hashFrozenPaths` and `frozenHashChanges` hash the frozen paths and report any that changed between two hashes. A symlink in a frozen path, in any ancestor of it, or at a place a frozen glob could match (a wildcard segment included) is refused, and so is an unreadable path.

## Approvals

`pi-src/approvals.ts` builds the setup packet, hashes it into the approval key and asks through a channel. `pi-src/approvals-inbox.ts` adds the Plannotator Inbox channel.

- The pi dialog is the fallback. In the TUI it shows the packet in a custom view. In RPC mode the confirm text carries the whole packet: the command, the config summary, the full frozen-file hashes, the budgets and the approval digest. `<git-common-dir>/ratchet/<run>/setup.md` is an audit copy only.
- When `plannotator` is on `PATH`, the Inbox asks first, for the pilot command and for the setup. The plugin spawns `plannotator inbox call <action> <json>` without a shell, one action per call, and sends the packet as a `:::question` with the choices Approve, Revise and Abort. The question text carries the approval key and a fresh nonce for each attempt, so an answer from an earlier attempt or session never counts.
- An Inbox answer is trusted as the user's: it comes from the same-user Inbox on this machine. The approval record in `state.json` marks `channel: inbox` (or `pi-dialog`).
- The plugin polls `read_thread` with `format: "full"`, the shape of Plannotator 0.29.17, and accepts one reply: the question of the message it sent, with the question key that `send_message` returned and the exact prompt (approval key and nonce), in state `sent`, with an answer of `selected` holding exactly one of the three labels and no free text. Any other answer, a skip, or a wrong state is not an approval. One exception: a `closed` (archived) question counts when its current revision was sent, a reply id exists and it was not set aside; an unsent draft never counts. A run that finished while the answer was pending ignores it. An answer that is read after the 12-hour deadline, or after the tool call was cancelled, is not accepted. The tool call's abort signal stops the wait.
- The channel is unavailable, and the pi dialog asks instead, when the Inbox is off, `plannotator` is missing, the version is not 0.29.17 (a prerelease or any other release is not trusted until its replies are checked), the sent question cannot be found in the reply, or three reads in a row fail. An open question that has no answer yet is not unavailable.
- `relayChannel` is the last resort: the agent relays the person's answer and the setup packet says that the approval rests on the agent. Nothing selects it yet.

Tests use a fake process runner and never contact an Inbox. The fixtures follow the 0.29.17 serializer and help text. A live round trip is untested.

## Prerequisites

`git` is required. `wt`, `gh` and `glab` are optional. The companion `pi-subagents` is required
for the analyzer, and `@plannotator/pi-extension` is optional.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-subagents` | yes | the analyzer subagent of each round | `pi install npm:pi-subagents` |
| `@plannotator/pi-extension` | no | setup approval through the Plannotator Inbox | `pi install npm:@plannotator/pi-extension` |
