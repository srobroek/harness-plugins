# ratchet

The pi package `@srobroek/pi-ratchet` runs a measurable process through repeated rounds. Each
round makes one change. The plugin measures it and keeps it only when a target metric improves
beyond noise and the guard metrics stay within their budgets. The plugin, not the agent, decides
whether a round is kept, and it decides from repeated measurements with stated noise.

The design is in [`docs/design/pi/ratchet.md`](../../docs/design/pi/ratchet.md). Two policies exist: `ratchet` (one best variant, the default) and `frontier` (several targets on a Pareto front, with a pick at finish; see [Frontier policy](#frontier-policy)).

## Quick start

### Install

Install the package in pi, and the companion that runs the analyzer:

```sh
pi install npm:pi-subagents
pi install npm:@srobroek/pi-ratchet        # or, from a checkout: pi install /path/to/harness-plugins/plugins/ratchet/pi
```

`git` is required. `wt` (Worktrunk) is optional: without it the run worktree comes from `git worktree add`. `gh` or `glab` is optional and opens the pull request at finish. `@plannotator/pi-extension` is optional and adds the Inbox as an approval channel. The measurement worker runs under `node`, so `node` must be on `PATH`.

### Walkthrough on `examples/ratchet-search`

The example is a small search engine with four levers in four files (`index`, `cache`, `rank` and `batch`), twelve benchmark cases, two targets (`ops` and `wall_s`), a memory guard and a checksum gate. Its README lists what an analyzer can try and what ratchet should keep or revert. The one-constant [`examples/ratchet-toy`](../../examples/ratchet-toy) is the minimal case.

1. Copy the example into a scratch repository, so the run changes nothing you care about:

   ```sh
   cp -r examples/ratchet-search /tmp/ratchet-search && cd /tmp/ratchet-search
   git init -q -b main && git add -A && git commit -qm "search example"
   pi
   ```

2. Start the run. The command loads the `ratchet` skill and begins the setup interview:

   ```text
   /ratchet make the search do less work without using much more memory
   ```

   The agent reads the code and asks one round of questions: command, cases, metrics and roles, budgets, change and frozen paths, rigor, stop rules, and the pull request setting. For this example, answer with the values in `./ratchet.config.json` (the file sits in the scratch repo you are in now), or tell the agent to use that file.

3. The agent calls `ratchet_init`. It creates the worktree and the branch `ratchet/search-tuning` from your current commit and writes the config. Rounds change files only in that worktree.

4. The agent calls `ratchet_pilot`. Pi first asks you to confirm the exact command, because the pilot runs it. The pilot then runs the baseline twice on up to five cases and prints, for each preset (`light`, `medium`, `full`), the smallest change the gate can detect and the time and spend of one round and of a whole run. Choose the preset the table supports.

5. The agent calls `ratchet_approve`. You see the setup packet: command, cases and split, each metric with role and budget, change and frozen paths, policy, rigor, stop rules and the pull request setting. Choose Approve, Revise (with feedback) or Abort. The approval covers the pull request setting too: with `pr` at `ready` (the default) or `draft`, approving the setup lets the run open it at finish. The packet names where: the push URL of `origin` and the repository of the pull request. A different destination at finish is refused.

6. The plugin measures the baseline. A status line wakes the session when it finishes. Then the loop runs by itself: the analyzer proposes one change from the training data, the agent applies it, `ratchet_attempt` commits and measures it, and the gate keeps or reverts it. Each gate sends one line: decision, target deltas with intervals, guard budget used, best so far.

7. To pause, press Esc. The run pauses and the pause survives a reload. `/ratchet resume` continues it. `/ratchet status` shows the round table at any time.

8. The run ends on a stop rule (plateau, maximum rounds, wall clock or spend), or when you type `/ratchet finish`. Finish writes `<git-common-dir>/ratchet/search-tuning/report.md`, leaves the branch at the best commit, measures `final_cases` if the config has them, and opens a ready pull request with the forge CLI of your `origin` remote. Without a remote the pull request is skipped and the report says so.

9. Optional: `/ratchet finalize` proposes a split of the kept changes into branches that share no file and asks you before it creates anything. It then runs the gates on each branch alone and lists any that fail.

## Commands and tools

### Commands

| Command | Does |
| --- | --- |
| `/ratchet <goal>` | Start a run: load the skill and begin the interview. With an active run: resume it with `<goal>` as context. |
| `/ratchet status` | Show the round table, the best variant, stop-rule state, budgets and spend. |
| `/ratchet pause` | Pause the run. A running measurement stops, and `resume` runs its missing slots. |
| `/ratchet resume` | Continue a paused run. After a reload it also tells you that approval is needed again. |
| `/ratchet finish` | Stop at the next gate and finish: report, final holdout and pull request. |
| `/ratchet finalize` | After finish: split the kept changes into branches that share no file. It asks first. |

### Tools

The `ratchet_*` tools exist only while a run is active. The agent calls them; you rarely do.

| Tool | Does |
| --- | --- |
| `ratchet_init` | Validate and write the run config, create the worktree and branch. |
| `ratchet_pilot` | Ask you to confirm the command, run the pilot and return the table of detectable change, time and spend per preset. |
| `ratchet_approve` | Show the setup packet through a channel, record the approval and start the baseline. |
| `ratchet_train_view` | Return the analyzer's input: train rows, history, the diff and the reverted attempts. It holds no test case. |
| `ratchet_attempt` | Commit the applied change, check the paths and frozen hashes, start the measurement and return at once. |
| `ratchet_status` | Return the round table, the best variant, budgets, spend and stop-rule state. |
| `ratchet_finish` | Stop the run, write the report, leave the branch at the best commit, measure `final_cases` and open the pull request. |

The agent cannot write `state.json` or `config.json` in a run: the plugin refuses the write.

## Config reference

`ratchet_init` takes this object. The annotated example is the config of `examples/ratchet-search`; the comments are for reading, and a real file has none.

```jsonc
{
  "run": "search-tuning",
  "goal": "Do less work per query and run faster, without using much more memory and without changing any answer",
  "command": "node bench.mjs",                // run once per variant, case and rep, in the run worktree
  "cases": ["w01", "w02", "w03", "w04", "w05", "w06", "w07", "w08", "w09", "w10", "w11", "w12"],
  "strata": {                                // optional label per case; the split keeps each label in both halves
    "w01": "small", "w02": "small", "w11": "small", "w12": "small",
    "w03": "medium", "w04": "medium", "w07": "medium", "w08": "medium",
    "w05": "large", "w06": "large", "w09": "large", "w10": "large"
  },
  "final_cases": ["f1", "f2"],               // optional: measured once at finish; must not overlap cases
  "metrics": [
    { "name": "ops", "role": "target", "direction": "lower" },
    { "name": "wall_s", "role": "target", "direction": "lower" },
    { "name": "mem_units", "role": "guard", "direction": "lower", "budget": "100%" },
    { "name": "checksum_ok", "role": "gate" }
  ],
  "change_paths": ["src/**"],                // globs the agent may change; a change outside fails the attempt
  "frozen_paths": ["bench.mjs", "workloads.mjs", "reference.mjs", "expected.json"], // hashed into the approval; config.json is frozen too
  "rigor": "full",                           // light | medium | full
  "overrides": { "reps": 3 },                // any knob: reps, intervals, level, minEffectFraction, testFraction, interleave, baselineRemeasureEvery, concurrency
  "stop": { "plateau": 3, "max_rounds": 12, "max_wall": "2h" },
  "timeout_s": 60,                           // per execution; default 600
  "concurrency": 1,                          // executions side by side; forced to 1 when interleaving
  "pr": "ready"                              // ready (default) | draft | off
}
```

Keys the example leaves at their defaults: `batch` (`false`: one execution per variant, case and rep; `true` runs every case in one execution per variant and rep, with the cases in `RATCHET_CASES_FILE`), `policy` (`"ratchet"`; `"frontier"` is described under [Frontier policy](#frontier-policy), with its `frontier` object), `stop.max_usd` (a spend cap in USD) and `prices` (`{ "provider/model": { "input": 3, "output": 15 } }`, USD per million tokens, used when a row has no `cost_usd` and pi has no price).

- **Metrics.** A `target` should improve. Under the `ratchet` policy at least one must beat noise for a keep and none may get worse beyond noise; under `frontier` a target may get worse (see [Frontier policy](#frontier-policy)). A `guard` may get worse only within its `budget` against the baseline: `"5%"` is relative to the baseline mean, `0.2` is absolute. A `gate` is a boolean that must be true in every scored slot. A `track` is only reported. The default direction is `lower` for `wall_s`, `latency_s`, `cost_usd` and names ending in `_ms`, `_s`, `_bytes` or `_kb`, and `higher` for the rest.
- **Split.** With `full` and at least ten cases, 40% of the cases form a held-out test split, stratified by `strata`. The analyzer sees train only. A keep needs the gain on both halves.
- **Rigor.** `light`: 1 rep, no intervals, a 1% minimum effect. `medium`: 3 reps, 95% intervals. `full` (default): 5 reps, 95% intervals, the split, and interleaving when a target or guard is timing-like (`wall_s`, `*_ms`, `*_s`, `latency_*`). Interleaving runs the arms in balanced blocks and multiplies the executions per round; set `overrides.interleave` to `false` to save runs.
- **Stop rules.** `plateau`: that many reverts in a row (default 3). `max_rounds` (default 20). `max_wall` (default 8h, paused time excluded). `max_usd`: needs every model priced, either by the row's `cost_usd`, by pi's model registry, or by `prices`.
- **Spend.** A row's own `cost_usd` wins. Otherwise the plugin prices `model` and `usage`. A run can end above `max_usd` by the cost of executions already running; the report states the overshoot.
- **Pull request.** `ready` opens a ready pull request at finish, `draft` opens a draft, `off` opens none. The body is the whole report, with the per-round table folded into a section, so a reviewer needs no file from your machine. The setup packet shows the push URL of `origin` and the repository the pull request goes to; finish refuses when the push URL and the fetch URL name different repositories or when either changed after your approval, and it gives the forge CLI the repository explicitly (`--repo`, or `-R` for `glab`). The base is the branch you started from. The plugin pushes the run branch to `origin`, then runs `gh pr create` (GitHub remotes) or `glab mr create` (any host with `gitlab` in its name).
- **`final_cases`.** An independent estimate. At finish the plugin runs the baseline and the result on these cases once and adds the deltas to the report. The gate never sees them. Without a kept change they are not measured. The measurement obeys the run's wall and spend limits and skips when none is left. The approved setup must still hold on disk. The estimate counts only when every slot of both arms scored, every target metric is a number and every gate held; otherwise the report says the holdout is inconclusive and does not recommend merging. A holdout within noise carries the same no-merge warning as the main result. In `examples/ratchet-search`, `f1` and `f2` are frozen holdout workloads with their expected checksums.
- **`policy`.** `ratchet` keeps one best variant. `frontier` keeps the variants that no other variant beats on every target; see [Frontier policy](#frontier-policy). With `plateau`, a `frontier` run counts rounds in a row without a new member, not reverts.

## Frontier policy

Use `frontier` when the run has two or more targets that trade off, such as speed against size, and you want the trade-off, not one winner. A change that makes one target worse is not reverted for that alone: the candidate contends when it is feasible and at least one target is up against its parent.

- **Feasible and contending.** A candidate must pass every gate and stay within every guard budget against the baseline. It contends when at least one target is `up` against its parent (the same tests as `ratchet`). Anything else is reverted.
- **Members.** The baseline is the first member, `m0`. A contender joins when no member dominates it (at least as good on every target and better on one, on the latest point estimate of each member, on the test split when there is one). Members it dominates leave. Each member has a ref `refs/ratchet/<run>/members/m<N>`. It is not a branch: git cannot hold `ratchet/<run>/m<N>` beside the branch `ratchet/<run>`, and a branch name such as `ratchet/speed-m1` could belong to another run (`speed-m1`). The run only creates, moves or deletes refs that it recorded as its own, and leaves any other ref alone and says so in the gate message. A member that leaves loses its ref; its commit stays at `refs/ratchet/<run>/attempts/vN`.
- **Cap and eviction.** The frontier holds at most `frontier.cap` members (default 5). Beyond that, the most crowded member is evicted (NSGA-II crowding distance; the extremes of each target stay while they fit; ties go to the newest).
- **Parent.** `frontier.parent` is `least-explored` (default: the member with the fewest children, ties to the oldest) or `bandit` (Thompson sampling after each member has `bandit_min_children` children, default 2). The plugin refuses `bandit` when `stop.max_rounds` is below `cap × bandit_min_children × 2`. The run worktree sits on the parent, so `ratchet_train_view` shows the change against it.
- **Re-measurement.** The candidate is measured interleaved with its parent, plus the baseline arm when the rigor re-measures it. The parent's estimate from that interleaved block replaces its stored one in the comparison when every slot is present; the other members use their latest stored measurements. Every `frontier.remeasure_every` rounds (default 5) and before finish, the plugin measures every member together and rebuilds the frontier. A member whose re-measurement fails a gate, exceeds a guard budget or lacks target data is not feasible: it leaves the frontier with that reason, never dominates another member, and the gate message and report name it (when that would leave no member, all stay). **With a single member the re-measurement is skipped**: there is nothing to compare, and the member was measured against its parent when it joined. A finish asked for during a measurement re-measures the members at that gate, then asks for the pick, then publishes. The session wakes once per round: after the re-measurement when one is due. A finish with no approval held in this session skips the final re-measurement, and the report says so.
- **Finish and pick.** The run branch `ratchet/<run>` points at the suggested member, the knee: each target's gain is normalized across members and the member nearest the ideal point wins; ties go to the oldest. `ratchet_finish` then asks you to pick, through the same channel as the setup: the Plannotator Inbox first when `plannotator` is available, the pi dialog otherwise. The Inbox options are the member ids (exact labels) and **Abort**; the pi dialog is a select of the member ids and Abort. Only a chosen id picks: free text, Approve and a revision never do. **Abort**, any other answer, or no UI picks nothing and the run branch stays at the knee. The pick is recorded, and the run is published, only after the run branch tip equals the member's commit. The report holds the trade-off table with intervals, the knee and the pick, and the pull request body carries it.
- **Not supported.** `/ratchet finalize` works on `ratchet` runs only: the kept commits of a frontier run sit on different parents, so it refuses. Open the pull request from the picked member's branch instead.

## Measurement contract for harness authors

The harness is a command. The plugin runs it once per variant, case and rep, in the run worktree at the variant's commit, with these variables:

| Variable | Value |
| --- | --- |
| `RATCHET_RUN`, `RATCHET_VARIANT` | the run id, and `baseline`, `v1`, … |
| `RATCHET_CASE`, `RATCHET_REP` | the case id (`default` for one script) and the rep from 0 |
| `RATCHET_OUT` | the directory for this execution's output |
| `RATCHET_TRACE` | `1` for a train case when traces are wanted |
| `RATCHET_CASES_FILE` | batch mode only: one case id per line |

Report in one of two ways:

- **JSONL rows**, canonical: write `{"case", "rep", "metrics": {…numbers}, "gates": {…booleans}, "model", "usage", "cost_usd", "status"}` to `$RATCHET_OUT/results.jsonl`. An execution with no scorable output writes a row with a `class` field to `errors.jsonl` instead; that slot is rerun and never kept.
- **`METRIC` lines**, for one script: print `METRIC name=number` and `GATE name=pass|fail`. The exit code is the gate `exit_ok`.

The runner records `wall_s` itself; a metric of the same name from the command wins. Traces for train cases go in `$RATCHET_OUT/trace.json` or `$RATCHET_OUT/trace/`. Never write a trace for a test case: the gate rejects the variant. Do not read or write `<git-common-dir>/ratchet/`. The full contract is in `common/skills/ratchet/references/contract.md`.

## Testing

Automated:

```sh
bun test plugins/ratchet tests/ratchet-e2e.test.ts tests/ratchet-llm-e2e.test.ts tests/ratchet-search-example.test.ts tests/ratchet-rpc.test.ts
npm run check
npm run typecheck
```

`npm run check` verifies the generated files; run `npm run build` first after changing a source. The end-to-end tests drive a whole run with a scripted analyzer and a fake pull request runner: they never open a real one.

Manual smoke test in pi, on a scratch copy:

1. `cp -r examples/ratchet-toy /tmp/ratchet-smoke`, then `git init -q -b main && git add -A && git commit -qm toy` there, and start `pi`.
2. `/ratchet lower work_units`. In the interview give `node bench.mjs`, the target `work_units` (lower), a guard `wall_s` with a budget of 5, change paths `src/**`, frozen path `bench.mjs`, rigor `medium`, and `pr: "off"`.
3. Approve, let the baseline finish, and watch the first round change `src/constant.mjs`. Expect a keep when the constant shrinks, a revert when it grows or only a comment changes, and the run to stop on plateau.
4. `/ratchet finish`. Check `<git-common-dir>/ratchet/<run>/report.md` and that the worktree HEAD is the kept commit.

## Troubleshooting

- **"This session holds no approval."** Approval lives in the memory of the extension process. After `/reload` or a restart nothing launches and no gate runs until you approve again: the agent calls `ratchet_approve` and you see the same packet. If it equals the last approved packet, the run continues without a new baseline. A finish in that state still writes the report, but skips `final_cases` and the pull request; open it from the run branch.
- **The Inbox is off or silent.** When `plannotator` is on `PATH`, the Inbox asks first. If it is missing, outside the supported version (0.29.17 only; another release is not trusted until its replies are checked), or a reply cannot be read, the pi dialog asks instead. A question in the Inbox can wait up to 12 hours; do not call `ratchet_approve` again while it is open.
- **The measurement never starts.** The detached worker needs `node` on `PATH`. A worker that did not start leaves a completion with the error, and the next poll reports it.
- **A change was refused.** A file outside `change_paths`, or a changed frozen file, fails the attempt before it is measured. Revert the file. A changed command or grader cannot be approved in place: the run rejects any changed packet, so start a new run with `ratchet_init` and a new run id, then pilot and approve it. A change to the cases needs a new run.
- **"refused" decisions and missing slots.** With intervals on, each comparison needs at least two samples. Raise `reps` or the number of cases.
- **No pull request.** The result is in the finish message and in `state.json` under `published`. `skipped`: no `origin` remote, or a host that is neither GitHub nor GitLab. `failed`: the push or the CLI failed (not logged in, no permission); the message has its output. Open the pull request from the run branch.
- **"publication interrupted by reload".** A `/reload` or a restart stopped the final measurement or the push before it finished. The run cannot be finished again and a new session holds no approval for it. The run branch (`ratchet/<run>`) keeps the best commit: check whether it reached `origin`, push it if not, and open the pull request by hand, or start a new run. While a publication is running, `ratchet_init` refuses with "run <id> is publishing; wait for it or /reload to interrupt it".
- **Caps.** The pilot runs at most 5 cases and 3 reps. The runner keeps at most 5 MB of output per execution, though every `METRIC` and `GATE` line is parsed whatever the cap. A run stops at `max_rounds`, `max_wall` or `max_usd`; the report names the rule.
- **Several runs and the worktree.** Each run has its own worktree and branch. Do not edit the run worktree yourself while a run is active.

## How it works

The sections below describe the internals.

The engine, the runner, the git workspace, the approvals, the finish steps (final holdout, pull request, `finalize`) and the pi adapter exist. The engine is pure decision logic in `pi-src/engine/`.

### Approval

Any file in the run worktree is writable by the agent's shell, so no file can hold authority. The approval lives only in the memory of the extension process:

- On load the extension makes a random key with `crypto.randomBytes`. The key is never written.
- When the user confirms the setup (or the pilot command), the extension records the HMAC of the digest of the exact approved snapshot: config, command, frozen-file hashes, split and budgets. It keeps the snapshot in memory.
- Every launch (pilot, baseline, round, rerun) verifies that record, checks that `config.json` and the frozen files still equal the snapshot, and runs from the snapshot. The job goes to the detached worker over its stdin, so no file is re-read later.
- The worker enforces the wall and spend caps before each launch, and aborts a running execution when a cap is reached. A round that finished past a cap is discarded.
- Spend under a cap: while a run has `stop.max_usd`, every `subagent` call is blocked except the read-only actions `status`, `list`, `guide` and `doctor`, and so is every Kiro Crew child launch (`spawn_run`, `spawn_sub_agents`, `spawn_continue`, `spawn_steer`, `workflow_run`, `workflow_rerun_subtree`, `workflow_author`, `task_run`, `session_create`, `session_send`, `cron_add`, `cron_trigger`, `cron_resume` on a `kirocrew*` MCP server), because a child's cost cannot be measured reliably. A ratchet loop in a Crew-run pi session therefore stops at its budget instead of spending through Crew children. The analysis runs in the parent turn, and the parent session's own spend is charged at each assistant message. A foreground workflow does return an aggregate cost, but ratchet does not trust it. Remove `max_usd` to use subagents; their reported cost is then charged best-effort and the final report carries a WARNING for any unknown spend. A run that already holds unknown spend still refuses under a cap.
- After `/reload` or a restart the key is gone. The run holds no approval: nothing launches, no gate runs, and the agent is told to call `ratchet_approve`. The user sees the setup packet again. If it equals the packet the last session approved, the run continues without a new baseline.
- `state.json` records `approval.key` for information only. It is never treated as approval. All run data (config, state, results, reports, approval packets) lives in `<git-common-dir>/ratchet/<run>/`, outside every worktree, so a harness that runs `git clean -xfd` or `git add -A` cannot touch it. The write guard on that directory (write and edit paths by real path, bash commands that name it) stays as defence in depth. `/ratchet status` shows the run dir.

### Engine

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

#### Decisions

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

Measurements are binary floating point. The gate compares with a rounding tolerance of 8 ULP of the measurements that changed. When both the distance of the mean effect from a budget or minimum effect and the spread of the differences are within that tolerance, the test treats the effect as equal to the bound. A change whose effect equals the bound exactly in decimal (70 to 70.7 at a 1% minimum effect) is then flat, with intervals on or off. A measured spread above the tolerance is always kept.

Each reason has a `redacted` form. Reasons that reveal test-split results read `not kept` there, so the analyzer never learns them.

### Runner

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

### Workspace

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

### Approvals

`pi-src/approvals.ts` builds the setup packet, hashes it into the approval key and asks through a channel. `pi-src/approvals-inbox.ts` adds the Plannotator Inbox channel.

- The pi dialog is the fallback. In the TUI it shows the packet in a custom view. In RPC mode the confirm text carries the whole packet: the command, the config summary, the full frozen-file hashes, the budgets and the approval digest. `<git-common-dir>/ratchet/<run>/setup.md` is an audit copy only.
- When `plannotator` is on `PATH`, the Inbox asks first, for the pilot command and for the setup. The plugin spawns `plannotator inbox call <action> <json>` without a shell, one action per call, and sends the packet as a `:::question` with the choices Approve, Revise and Abort. The question text carries the approval key and a fresh nonce for each attempt, so an answer from an earlier attempt or session never counts.
- An Inbox answer is trusted as the user's: it comes from the same-user Inbox on this machine. The approval record in `state.json` marks `channel: inbox` (or `pi-dialog`).
- The plugin polls `read_thread` with `format: "full"`, the shape of Plannotator 0.29.17, and accepts one reply: the question of the message it sent, with the question key that `send_message` returned and the exact prompt (approval key and nonce), in state `sent`, with an answer of `selected` holding exactly one of the three labels and no free text. Any other answer, a skip, or a wrong state is not an approval. One exception: a `closed` (archived) question counts when its current revision was sent, a reply id exists and it was not set aside; an unsent draft never counts. A run that finished while the answer was pending ignores it. An answer that is read after the 12-hour deadline, or after the tool call was cancelled, is not accepted. The tool call's abort signal stops the wait.
- The channel is unavailable, and the pi dialog asks instead, when the Inbox is off, `plannotator` is missing, the version is not 0.29.17 (a prerelease or any other release is not trusted until its replies are checked), the sent question cannot be found in the reply, or three reads in a row fail. An open question that has no answer yet is not unavailable.
- `relayChannel` is the last resort: the agent relays the person's answer and the setup packet says that the approval rests on the agent. Nothing selects it yet.

Tests use a fake process runner and never contact an Inbox. The fixtures follow the 0.29.17 serializer and help text. A live round trip is untested.

### Prerequisites

`git` is required. `wt`, `gh` and `glab` are optional. The companion `pi-subagents` is required
for the analyzer, and `@plannotator/pi-extension` is optional.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-subagents` | yes | the analyzer subagent of each round | `pi install npm:pi-subagents` |
| `@plannotator/pi-extension` | no | setup approval through the Plannotator Inbox | `pi install npm:@plannotator/pi-extension` |
