# Ratchet: a multi-metric improvement loop for pi

Status: draft for review, 2026-12-04. Package: `@srobroek/pi-ratchet`, source `plugins/ratchet/`. Harness: pi only.

## Goal

Ratchet runs any measurable process through repeated rounds. Each round makes one change. The plugin measures that change and keeps it only when it improves one or more target metrics, while the other metrics stay within their budgets. The plugin, not the agent, decides whether a round is kept, and it decides from repeated measurements with stated noise.

Ratchet combines two prior designs:

- oh-my-pi `/ratchet` (`packages/coding-agent/src/ratchet/ratchet.ts`, can1357/oh-my-pi at `95ebe3e`): the host decides each round, approvals are bound to content hashes, a held-out split exists, and paired case-level intervals set each verdict. Its documented scope is LLM flows, though its gate also accepts numeric row fields. It has one target. A guard reverts on any statistically detected regression against the current best; it has no configurable budget.
- `pi-autoresearch` (davebcn87/pi-autoresearch at `422f96a`): it measures any command that prints `METRIC` lines, has several objectives, uses git keep and revert, and drives the loop from `agent_before_settle`. It runs the benchmark once per experiment. Its MAD-based confidence score is advisory, though a configured `min_delta_percent` can affect decisions.

Research notes: `~/unison/pi-ratchet/research.md` (not in the repository).

## Settled decisions

The user settled these in the Plannotator Inbox thread "Pi ratchet plugin" (rounds 1 to 3).

| Topic | Decision |
| --- | --- |
| Build or reuse | Build a new plugin. Read `METRIC` lines, so single-case autoresearch scripts that print them work. Their `checks.sh` is configured as a gate. |
| Process kinds in v1 | Code performance benchmarks, LLM flows, test-suite quality, build and CI, infra or config tuning. |
| What counts as a win | Several targets: at least one target improves, and no target gets worse beyond noise. The other metrics are guards. |
| Policies | Both `ratchet` (linear) and `frontier` (Pareto) ship in v1. The user chooses one per run at setup. |
| Guard budget reference | The baseline. The total drift over the whole run stays within the budget. |
| Rigor | Presets `light`, `medium` and `full`, each knob overridable, default `full`. A pilot shows the cost and the smallest detectable change. |
| Approval | The user approves the setup once, then the run goes on without the user. Approval comes through a pi dialog, or through the Plannotator Inbox when it is installed. The plugin reads the Inbox answer itself; the agent relays it only if the client spike fails. |
| Metric input | JSONL rows are the canonical form. `METRIC name=value` lines are read for single-case scripts. |
| Who measures | The plugin runs the measurement command: repeats, timeouts, interleaving and concurrency. |
| Isolation | One worktree and branch per run. A kept change is a commit. A revert resets to the best commit. Every attempt is saved as a ref. |
| Who proposes changes | A fresh analyzer subagent per round, which sees training data only. The main agent applies the change and drives the loop. |
| Change size | One idea per round, only in approved paths. No size cap. The report shows the diff size. |
| Stop rules | Plateau (N reverts in a row, default 3), maximum rounds, wall-clock limit, USD spend limit. |
| Spend | A row's own `cost_usd` wins. Otherwise the plugin prices `model` and `usage` from pi's model registry. An unpriced model blocks the spend limit. |
| Frontier parent | Configurable: `least-explored` (default) or `bandit`. `bandit` needs a warm-up and a minimum run length. |
| Frontier size | At most 5 members by default. When it is full, the most crowded member is evicted. |
| Frontier end | The plugin suggests the knee with a trade-off table. The user picks. |
| Finish | Always the run branch and a report. `finalize` splits kept changes into branches that share no file. A ready PR opens by default; a run setting turns it off. |

## Non-goals

- Ratchet does not support OpenCode, Claude Code or OMP in v1. OMP has its own `/ratchet`. The engine stays free of pi imports, so another harness can use it later.
- Ratchet does not tune hyperparameters with a numeric optimizer (grid, Bayesian). It is an agent loop that applies one change per round.
- Ratchet does not write the user's eval cases, grader or benchmark. The setup skill helps the user write them. The plugin only runs them and checks the files.
- Ratchet does not run several attempts in parallel in v1. Each run has one worktree.

## Terms

- **Run**: one ratchet session over one process, from setup to finish. It has an id such as `bundle-size-2026-12-04`.
- **Case**: one input of the process. A benchmark script that prints numbers has one case, `default`.
- **Rep**: one execution of a case for one variant.
- **Variant**: the code at one commit. `baseline` is the starting commit. `v1`, `v2` and so on are attempts.
- **Round**: one attempt. The analyzer proposes a change, the agent applies it, the plugin measures it and the gate function returns a decision.
- **Best**: the reference variant for the next round. In `frontier` mode the reference is the parent member.
- **Metric roles**: `target`, `guard`, `gate` and `track`, defined in [Metrics](#metrics).
- **Split**: the cases divided into `train` and `test`. The analyzer sees train only. Test results decide, but no transcript of a test case is written.

## Architecture

```mermaid
flowchart LR
  subgraph Agent side
    MA[Main agent] -->|spawn per round| AN[Analyzer subagent]
    AN -->|one change proposal| MA
  end
  subgraph Plugin
    T[ratchet_* tools] --> E[Engine: pure functions]
    T --> R[Runner: reps, timeouts, interleave]
    T --> G[Git workspace]
    T --> AP[Approvals]
    L[Loop driver: agent_before_settle] --> T
  end
  MA -->|tool calls| T
  R -->|results.jsonl| E
  E -->|decision| G
  AP -->|pi dialog or Inbox| U[User]
```


| Component | Responsibility | Pi-dependent |
| --- | --- | --- |
| Engine | Parse rows, compute per-case means, paired deltas, intervals, budgets, policy decisions, frontier, knee, stop rules. Every function is pure and has tests. | No |
| Runner | Start the approved command for each (variant, case, rep) in the scheduled order, enforce timeouts, capture stdout, stderr and `METRIC` lines, and write `results.jsonl` and `errors.jsonl`. | No (Bun or Node child processes) |
| Git workspace | Create the run worktree and branch, commit attempts, save attempt refs, reset on revert, check the diff against the change paths, hash frozen paths. | No |
| Approvals | Build the setup packet, hash it, ask through a pi dialog or the Inbox, and record the approval. | Yes |
| Loop driver | Keep the agent going between rounds, pause on Esc, build a deterministic summary on compaction. | Yes |
| Tools and commands | The `ratchet_*` tools and `/ratchet`. A thin adapter over the engine, runner and workspace. | Yes |
| Skill | `ratchet` skill: the setup interview, the round procedure and the analyzer brief. | No |

The repository rule applies: decision logic stays in pure exported functions, and the pi setup stays a thin adapter (AGENTS.md, Conventions).

## Run lifecycle

1. **Interview.** `/ratchet <goal>` loads the `ratchet` skill. The agent reads the code and asks the user in one round: process, entry command, cases, metrics and their roles, budgets, change paths, frozen paths, policy, rigor preset, stop rules, PR setting.
2. **Init.** `ratchet_init` writes the run config, creates the worktree and branch from the current commit, and creates the run directory `<git-common-dir>/ratchet/<run>/` outside every worktree.
3. **Pilot.** `ratchet_pilot` runs the baseline on a few cases and reps. It validates rows, measures the noise of each metric, and estimates the wall-clock time and spend of one round for each preset.
4. **Approve.** `ratchet_approve` shows the setup packet (see [Approvals](#approvals)). After this step the run asks the user only when a frozen input changes, when a stall finds a grader or harness problem, and at finish for the frontier pick.
5. **Baseline.** The runner measures `baseline` at the approved rigor. The gate records it and freezes the split.
6. **Rounds.** Each round runs analyze, apply, measure and gate (see [Round procedure](#round-procedure)). Rounds go on until a stop rule fires.
7. **Finish.** The plugin leaves the run branch at the best commit (or at the member the user picks in `frontier` mode), writes the report and opens a PR unless the run turned PRs off.
8. **Finalize** (optional). `/ratchet finalize` splits kept changes into branches from the merge base. Each branch holds changes that share no file. The plugin runs the gates on each branch alone, because changes in different files can still depend on each other.

## Measurement contract

The user's harness is a command. The plugin runs it once per (variant, case, rep) with these environment variables:

| Variable | Value |
| --- | --- |
| `RATCHET_RUN` | Run id |
| `RATCHET_VARIANT` | `baseline`, `v1`, ... |
| `RATCHET_CASE` | Case id (`default` for a single-case script) |
| `RATCHET_REP` | Rep number, from 0 |
| `RATCHET_OUT` | Directory for this execution's output |
| `RATCHET_TRACE` | `1` when the case is in train and traces are wanted, else `0` |

The command runs in the run worktree, checked out at the variant's commit. For a harness that processes many cases in one execution, the config sets `batch: true`. The plugin then passes the case list in `RATCHET_CASES_FILE` and expects one row per case.

### JSONL rows (canonical)

The command writes rows to `$RATCHET_OUT/results.jsonl`:

```json
{"case": "inbox-17", "rep": 0, "metrics": {"pass": 1, "latency_s": 2.4}, "gates": {"schema_valid": true}, "model": "anthropic/claude-sonnet-5", "usage": {"input": 1830, "output": 212}, "cost_usd": null, "status": "ok"}
```

- `case`, `rep`: they must match the scheduled slot. A row for an unscheduled slot is an error.
- `metrics`: numbers only. A boolean grade is written as 0 or 1.
- `gates`: booleans. A gate must be true for a variant to be kept.
- `model`, `usage`, `cost_usd`: optional. They feed spend accounting (see [Spend](#spend)).
- `status`: `ok` or `truncated`.

An execution that produced no scorable output (API error after retries, timeout, grader crash) writes a row with a `class` field to `$RATCHET_OUT/errors.jsonl`, and no row to `results.jsonl`. A slot that only has errors forces a rerun, never a keep.

### `METRIC` lines

When `$RATCHET_OUT/results.jsonl` does not exist after a single-case execution, the runner reads `METRIC <name>=<number>` lines from stdout and stderr. It builds one row for the slot from them. `GATE <name>=pass|fail` lines set gates. The exit code is a gate named `exit_ok`. This matches the `METRIC` format of `pi-autoresearch`.

### Built-in metrics

The runner records `wall_s` for each execution itself. A metric that the command reports under the same name wins.

### Traces

For train cases the command may write `$RATCHET_OUT/trace.json` (a list of `{role, content}` messages) or any files under `$RATCHET_OUT/trace/`. The analyzer reads them. The gate rejects a variant whose test-case output directories contain traces.

## Metrics

Each metric has a name, a direction (`higher` or `lower`) and one role:

| Role | Effect on the decision |
| --- | --- |
| `target` | The run tries to improve it. At least one target must improve beyond noise for a keep. No target may get worse beyond noise. |
| `guard` | It may get worse, but only within its budget against the baseline. |
| `gate` | A boolean that must be true in every scored slot of the variant (zero tolerance). |
| `track` | Shown in the report. No effect on decisions. |

A guard budget is relative (`5%`) or absolute (`0.2`, in the metric's unit). The check is cumulative against the original baseline:

- The plugin orients the loss so that a positive value is worse, whatever the metric's direction.
- A relative budget uses the baseline mean measured before approval as a fixed scale. The setup packet shows the scale, and the plugin refuses a relative budget on a baseline mean of 0.
- With intervals on, the upper confidence bound of the loss from baseline to candidate must not exceed the budget. With a split, this holds on train and on test. With intervals off (`light`), the point estimate of the loss must not exceed the budget.

Ten kept rounds that each lose 0.5% use the whole 5% budget. Noise widens the bound, so a candidate can be rejected before its point loss reaches 5%.

The default direction is `lower` for `wall_s`, `latency_s`, `cost_usd` and names ending in `_ms`, `_s`, `_bytes` or `_kb`. It is `higher` for everything else. The setup packet shows every direction, so the user confirms it.

## Rigor

A preset sets every knob. The run config may override any knob.

| Knob | `light` | `medium` | `full` (default) |
| --- | --- | --- | --- |
| Reps per case per variant | 1 | 3 | 5 |
| Intervals | off: point estimates and the minimum effect | 95% | 95% |
| Minimum effect | 1% of the baseline mean | 0 | 0 |
| Held-out split (when cases ≥ 10) | off | off | 40% test, stratified |
| Final holdout (`final_cases`) | off | off | used when the user supplies it |
| Interleave best and candidate | off | off | on when a target or guard is timing-like |
| Baseline re-measure (guard reference) | never | every 3 rounds | every round when interleaving, else never |
| Concurrency | config | config | 1 when interleaving, else config |

- **Interleaving.** The runner measures the arms in balanced serial blocks for each (case, rep): `best, cand, cand, best`, then the reverse. This reduces order and drift effects. Drift that changes faster than one block stays in the data. Two arms double the runs of a round. A baseline arm makes three, unless the parent is the baseline, which runs once.
- **Timing-like metrics** are `wall_s`, names ending in `_ms` or `_s`, names starting with `latency_`, and names ending in `_per_s` or `_tps`. An LLM flow with a `latency_s` guard therefore interleaves by default. The run config can set `interleave: false` to save runs.
- **Baseline re-measure.** With interleaving, the baseline runs as a third arm in each round, so the guard check compares samples from the same blocks.
- **Light.** One run per attempt, with a minimum delta. The report states that a kept change may be noise, and the setup packet shows that warning.

### Pilot

`ratchet_pilot` runs the baseline twice on up to 5 cases with up to 3 reps. For each metric and each preset it reports:

- the minimum detectable effect (MDE): the smallest true change the gate detects with 80% power at the preset's alpha. The plugin computes it from the measured standard deviation of the comparison the gate makes (paired per-case differences, or per-rep values for one case), the preset's reps and cases, and the Holm correction for the number of targets. For `light` the table shows the minimum-effect threshold instead;
- the estimated wall-clock time and spend of one round and of a run at the maximum rounds.

The user sees this table in the setup packet and confirms or changes the preset.

## Gate

The gate runs after each measurement. It reads the rows of the candidate, of its reference (the best, or the parent in `frontier` mode) and of the baseline.

### Statistics

1. Per-case mean over reps, for each metric and variant.
2. Paired difference per case, oriented so that positive is better: candidate against reference for targets, candidate against baseline for guards. With interleaving, the pairs come from the same blocks.
3. With intervals on, the mean difference and a Student-t interval at the configured level. Over several cases, the samples are the paired per-case differences. A single-case process (one benchmark) uses its reps as samples. With interleaving, its reps are paired by block. Without interleaving, it uses Welch's unpaired interval.
4. **Improvement tests.** For each target, a one-sided test of "gain greater than the minimum effect". With a split, the target's p-value is the larger of its train and test p-values, so it must hold on both. The plugin applies a Holm correction at the configured alpha across the targets' improvement tests. A target with a rejected null is `up`. The plugin also records per-split verdicts from each split's own Holm-corrected p-values, for the overfit and rerun rows of the policy table.
5. **Regression tests.** For each target, a one-sided test of "loss greater than 0" at the configured alpha without correction, on each split. A rejected null makes the target `down`. Without a correction, more targets make a revert more likely, never a keep.
6. A target that is neither `up` nor `down` is `flat`.
7. With intervals off, the verdicts come from point estimates: `up` when the gain exceeds the minimum effect, `down` when the loss exceeds it.

Measurements are binary floating point; a change whose effect equals a budget or minimum effect exactly in decimal may fall on either side of it. The gate's rounding tolerance scales with the original measurements, which covers one-ULP artifacts, not every decimal tie.

Error control holds per round, not per run. Over 20 rounds, a 5% false-keep rate per round allows about one false keep on average. The report states this. The rerun of a `test up, train flat` round is a second look at the same data, and the report labels a keep after a rerun as such.

With intervals on, each comparison needs at least 2 samples: 2 paired cases per split, 2 paired blocks for a single case, or 2 reps per arm for Welch. With fewer, `ratchet_attempt` reports a refused gate and names the missing slots. The pilot checks this before approval, so a preset that cannot form an interval is not offered.

### `ratchet` policy

The decision for candidate `vN` against best `B`:

| Check, in order | Result |
| --- | --- |
| A slot only has errors | `rerun`: resume the missing slots, then gate again |
| A gate is false in any scored slot | `revert` |
| A guard's loss vs baseline exceeds its budget (see [Metrics](#metrics)) | `revert` |
| A target is `down` on train or test | `revert` |
| A target is `up` (on train and test, when there is a split) | `keep` |
| Split: a target is `up` on train only | `revert` (overfit suspect) |
| Split: a target is `up` on test only | `rerun` once with doubled reps, then `revert` if no target is `up` |
| Otherwise | `revert` (no change outside noise) |

A `keep` makes `vN` the best. A `revert` resets the worktree to `B`.

Because the gate reads the test split in every round, the test split works as a validation set, and its final numbers are optimistic. When the user supplies `final_cases`, the plugin measures them only at finish, on the baseline and the result, and reports them as the independent estimate.

### `frontier` policy

A **feasible** variant passes every gate and stays within every guard budget against the baseline. The frontier holds feasible variants that no other member dominates.

- **Entry.** A feasible candidate is a contender when at least one target is `up` against its parent, with the same tests as the `ratchet` policy. This test keeps noise out of the frontier.
- **Dominance.** Among the frontier members and the contender, the plugin uses ordinary Pareto dominance on the latest point estimates of the targets, oriented so that higher is better. A dominates B when A is at least as good on every target and better on one. This relation has no cycles. The report shows the intervals next to the estimates.
- **Update.** The contender joins when no member dominates it. Members that it dominates leave.
- **Comparison schedule.** The candidate is measured interleaved with its parent, plus the baseline arm when the preset re-measures it. The parent's estimate from that interleaved block replaces its stored one in the comparison when every slot is present; the other members use their latest stored measurements. The plugin re-measures every member every `remeasure_every` rounds (default 5) and before finish, then rebuilds the frontier from the new estimates. A member that fails a gate or a guard budget, or lacks target data, after a re-measurement is marked infeasible: it leaves with that reason and never dominates. With one member the re-measurement is skipped, since nothing is compared.
- **Eviction.** When the frontier exceeds its cap (default 5), the plugin evicts the member with the smallest crowding distance. Crowding distance follows NSGA-II: for each target, the gap between a member's two neighbors in that target, divided by the target's range across members, summed over targets. Targets with zero range are skipped. The members at the extremes of each target get infinite distance. When the extremes alone exceed the cap (with 3 targets there can be 6), the plugin evicts among them by their finite crowding distance, computed without the infinity. Ties go to the newest member, so the older one stays.

**Parent selection** (`frontier.parent`):

- `least-explored` (default): the member with the fewest attempts built on it. Ties go to the oldest member.
- `bandit`: Thompson sampling. Each member starts with a Beta(1, 1) prior. Each completed child counts once: a success when it joined the frontier and survived that round's eviction, else a failure. The plugin draws from each member's posterior Beta(1 + successes, 1 + failures) and picks the highest draw.
  - **Warm-up.** A member with fewer than `frontier.bandit_min_children` completed children (default 2) is picked by `least-explored` first. Thompson sampling applies only once every member has that many.
  - **Run length.** At setup, the plugin refuses `bandit` when `max_rounds` is below `cap × bandit_min_children × 2` (20 with the defaults). Below that length, the run would end during warm-up.

**Suggested member (the "knee").** At finish, the plugin normalizes each target's gain against the baseline to [0, 1] across members, omitting targets with zero range. It suggests the member with the smallest Euclidean distance to the ideal point (1 on every target). The decisions table calls this member the knee. The plugin finds it by distance to the ideal point and runs no curvature test. Ties go to the oldest member. The report shows a trade-off table of all members. The user picks one, through the same approval channel as setup. The Inbox options are the member ids and Abort, and the pi dialog is a select of the ids and Abort. Only a chosen id picks; free text, Approve and a revision never do. Abort, any other answer or no UI picks none, and the run branch stays at the suggested member. The plugin records the pick only after the run branch tip equals the member's commit. `/ratchet finalize` does not apply to a `frontier` run.

**Git.** Each member has a ref `refs/ratchet/<run>/members/m<N>`, outside `refs/heads`. The run branch `ratchet/<run>` points at the suggested member until the user picks. Git cannot hold `ratchet/<run>/m<N>` next to `ratchet/<run>`, and a branch `ratchet/<run>-m<N>` could be another run's branch, so members live in their own namespace. The plugin records the refs it creates and updates or deletes only those, from the commit it recorded.

## Round procedure

1. **Analyze.** The main agent calls `ratchet_train_view`. It returns these items:
   - train rows and train trace paths;
   - the per-case target history across rounds;
   - the current diff of the change paths against baseline;
   - the reverted attempts with their train-split reasons. Reasons derived from the test split read `not kept`.

   The agent spawns a fresh analyzer subagent with that view, the change paths, the frozen paths, the targets and the guards. The analyzer returns:

   ```json
   {"behavior": "one sentence: what costs the target", "evidence": [{"source": "path", "quote": "..."}], "change": "unified diff or exact edit instructions", "expected_regressions": ["case ids or metrics"]}
   ```

   Test rows, test outputs and test-case ids never appear in the view.
2. **Apply.** The main agent applies the one change in the run worktree. It writes the one-line summary and the reason to the attempt.
3. **Measure.** `ratchet_attempt` commits the change and checks that the diff touches only change paths and that frozen hashes are unchanged. It saves the ref `refs/ratchet/<run>/attempts/vN`, starts the runner in the background and returns at once.
4. **Gate.** When the runner finishes, the plugin runs the gate, applies the decision to the worktree and appends the round to the state and status files. It then sends a custom message with one status line to the session: decision, target deltas with intervals, guard budget used, best so far. That message starts the next turn.
5. **Stall.** On plateau, before the next content round, the agent asks the analyzer to classify the remaining train failures: `artifact_gap`, `grader`, `harness`, `structural` or `variance` (the omp categories). The classification goes to the report. `grader` and `harness` results stop the run and ask the user, because fixing them changes frozen files. The others change the strategy of the next rounds. When the plateau rule then fires, the run ends.

## Stop rules

| Rule | Default | Fires when |
| --- | --- | --- |
| `plateau` | 3 | N reverts in a row. In `frontier` mode: N rounds in a row with no new member. |
| `max_rounds` | 20 | N attempted rounds |
| `max_wall` | 8h | Elapsed run time, paused time excluded |
| `max_usd` | none | Observed run spend reaches the limit. Requires every model to be priced. |

The plugin checks the stop rules after each gate and before it launches each execution. When `max_wall` or `max_usd` fires during a measurement, the plugin launches no new execution, stops the running ones and discards the round. Spend from executions already running when the limit fires still counts, so a run can end above `max_usd`. The report states the overshoot.

## Spend

The plugin adds spend as rows arrive. For each row it takes `cost_usd` when the row reports it. Otherwise it looks up `model` in pi's model registry (`ctx.modelRegistry`) and prices `usage` from the model's `cost` fields, which are USD per million tokens (`models-configuration.md`, `cost.input`, `cost.output`). When a run sets `max_usd` and a model has no price, the pilot fails and the setup packet names the model. The user then adds a price in the run config (`prices: {"<model>": {"input": 3, "output": 15}}`, USD per million tokens) or removes the limit. A row with an unpriced model during the run stops the run. The plugin adds the spend of the analyzer subagents from their session usage.

## Workspace and git

- The run worktree is created with `wt switch -y --create --no-cd --base <commit>` when Worktrunk is available, else with `git worktree add`. Branch: `ratchet/<run>`.
- The run branch only holds kept commits. A revert resets it to the best commit with `git reset --hard`. That command runs only in the run worktree, which the plugin owns.
- Each execution starts from a clean checkout: after every reset or checkout the plugin runs `git clean -ffdx`, which also removes ignored build outputs. It keeps the globs in `keep_ignored` (for example `node_modules`). Run data is not in the worktree, so the clean never reaches it.
- Every attempt, kept or reverted, is saved as `refs/ratchet/<run>/attempts/vN`, so reverted ideas stay inspectable.
- Change paths are globs. After each apply, the plugin checks `git diff --name-only <best>` against them. A file outside the change paths fails the attempt before the plugin measures it.
- Frozen paths are the harness command, the cases, the grader and the run config. Their content hash is part of the approval. A changed hash stops the run and asks for a new approval. After a new approval of a changed command, grader or config, the plugin re-measures the baseline, the best and every frontier member before the next round, because measurements under the old contract do not compare with new ones. A change to the cases cannot be approved into the same run. It starts a new run.

State lives outside every worktree, in `<git-common-dir>/ratchet/<run>/` (`git rev-parse --git-common-dir`, as a real path). The harness runs in the measured checkout and may run `git clean -xfd` or `git add -A` there, so nothing durable can sit in that tree. A directory under the git directory survives both and can never be staged or committed. `RATCHET_OUT`, the output directory handed to the harness, is below it too.

```text
<git-common-dir>/ratchet/<run>/
  config.json        approved run config (frozen)
  state.json         rounds, best, frontier, approvals, split (plugin-owned)
  baseline/ v1/ ...  per variant: results.jsonl, errors.jsonl, traces.jsonl, out/<case>/<rep>/<attempt>/ (RATCHET_OUT)
  .attempts          attempt counter
  .inflight/ .journal/ .commits/ .staging/   crash-recovery records, journals and stages of the runner
  status.md          round table, rewritten after each gate
  report.md          written at finish
```

The runner refuses a run directory that lies inside the tree of an arm it measures. Before it publishes rows or restores the branch it waits for the harness's process group to have no live member (a defunct, unreaped member does not count). If a live member remains, it keeps the in-flight record and refuses to publish, check out or restore until the group is gone.

The agent may read these files but must never write in the directory. The plugin refuses write and edit tool calls on its real path (also through a symlink or for a new file) and bash commands that name it; the config in it is a frozen input, hashed from there. `/ratchet status` and `ratchet_init` show the path.

## Approvals

The setup packet holds:

- the process and the command;
- the cases, as a compact table, and the split;
- each metric with its role, direction and budget;
- the change paths and the frozen paths;
- the policy, the rigor preset with its overrides, and the pilot table (MDE, time and spend per round);
- the stop rules and the PR setting.

Its SHA-256 over the canonical JSON, plus the frozen-path content hashes, is the approval key.

Channels:

- **pi dialog.** In TUI mode (`ctx.mode === "tui"`), the plugin shows the packet in a `ctx.ui.custom()` view with Approve, Revise (with feedback) and Abort. In RPC mode, where `custom()` returns `undefined` (`extensions.md`, "Mode Behavior"), it writes the packet to `.ratchet/<run>/setup.md` and asks with `ctx.ui.select()`.
- **Plannotator Inbox.** When the Inbox is available, the plugin itself sends the packet as a `:::question` and reads the answer back. It spawns `plannotator inbox call <action> <json>` once per action (the client the spike chose over a long-lived `plannotator inbox mcp` child), checks the plannotator version at runtime, and falls back to the pi dialog when the Inbox is off or missing. The question carries the approval key. The plugin accepts only an answer to that question, so the approval comes from the person and not from the agent. No Inbox tool answers a question on the person's behalf (`plannotator inbox --help`, "Tools").
- Without a UI and without the Inbox, the plugin can only continue a run whose approval is current.

The frontier pick at finish uses the same channels.

## Loop driver

- `/ratchet` turns the mode on for the session. The `ratchet_*` tools are registered only while a run is active, so a session without a run carries no tool descriptions.
- The plugin keeps the agent working between rounds with `agent_before_settle` and `continue: true`. It continues only while the run is active, no stop rule has fired, and no measurement is running. While a measurement runs, the session stays idle. The gate's custom message starts the next turn.
- Esc aborts the current turn and pauses the run, and the pause persists across reloads. `/ratchet resume` continues the run. A measurement that is running when the user pauses keeps running, and its gate result waits for resume.
- On compaction the plugin replaces the summary with a deterministic one built from `config.json`, `status.md` and the last rounds of `state.json`, as `pi-autoresearch` does. The run continues after compaction.

## Tools and commands

Tool names follow `<plugin>_<verb>` (AGENTS.md, Conventions).

| Tool | Does |
| --- | --- |
| `ratchet_init` | Validate and write the run config, create the worktree and branch |
| `ratchet_pilot` | Run the pilot, return the MDE and cost table |
| `ratchet_approve` | Show the setup packet through a channel and record the result |
| `ratchet_train_view` | Return the analyzer's input for the next round |
| `ratchet_attempt` | Commit the applied change, check paths and hashes, start the measurement |
| `ratchet_status` | Return the round table, the best variant, the frontier, budgets used, spend and stop-rule state |
| `ratchet_finish` | Stop the run, write the report, ask for the frontier pick, open the PR |

| Command | Does |
| --- | --- |
| `/ratchet <goal>` | Start a run: load the skill and begin the interview. With an active run: resume with `<goal>` as context. |
| `/ratchet status` | Show the status table |
| `/ratchet pause`, `/ratchet resume` | Pause and resume the run |
| `/ratchet finish` | Stop at the next gate and finish |
| `/ratchet finalize` | Split kept changes into branches that share no file |

A status widget above the editor shows the run, the round, the last decision, the best target deltas and the stop-rule state.

## Report

`report.md` holds:

- the status table: one row per round with the change, the decision, target deltas with intervals, guard budget used and spend;
- the recommended result: the best variant, or the frontier trade-off table with the knee and the user's pick;
- the result against the baseline: deltas with intervals on the test split, or on all cases when there is no split, and on `final_cases` when supplied. When a delta is within noise, the report says so and does not recommend merging;
- measurement settings and limits: rigor preset, reps, cases, split, interleaving, MDE, per-round error control, reruns;
- what else was tried: every reverted round with its reason and attempt ref;
- diff size per kept change;
- the failure classification from stalls.

The PR body is the report without the per-round table, with a link to the full report in the PR.

## Finish outputs

- Always: the branch `ratchet/<run>` at the chosen variant, one commit per kept change, and `report.md`.
- PR: a ready PR from the run branch is the default. `pr: "draft"` or `pr: "off"` in the run config changes it. The PR uses `gh` or `glab` from the repository's remote.
- `/ratchet finalize`: groups kept commits into sets that share no file and creates one branch per set from the merge base. The plugin proposes the grouping and asks the user before it creates branches. It then runs the gates on each branch alone and reports any branch that fails.

## Process kinds

| Kind | Cases | Typical targets | Typical guards and gates | Rigor notes |
| --- | --- | --- | --- | --- |
| Code benchmark | 1 (`default`) or one per benchmark | `wall_s`, `rss_mb`, `bundle_kb` | gate: tests pass. guard: other benchmarks | Interleave on. Reps carry the statistics. |
| LLM flow | 15 to 100 | `pass`, `cost_usd`, `latency_s` | guard: the other two. gate: schema valid | Split on. Interleave off. |
| Test-suite quality | 1, or one per module | `mutation_score`, `coverage` | guard: `wall_s` of the suite, flaky count | Mutation runs are slow. The pilot shows whether `medium` fits. |
| Build and CI | 1 per pipeline or target | `build_s`, `cache_hit_rate` | gate: build succeeds. guard: artifact size | Interleave on. Clear caches between reps when the config says so. |
| Infra or config | 1 per load profile | `cost_usd_per_hour`, `throughput` | guard: `p99_ms`, error rate | Apply means a config change. The command deploys and measures. |

## Package layout

```text
plugins/ratchet/
  package.json            agent-plugins: harnesses ["pi"], piEntries {"ratchet": "ratchet"}, companions
  common/skills/ratchet/  SKILL.md, references/ (interview, round, analyzer brief, contract)
  pi-src/
    ratchet.ts            pi adapter: tools, commands, loop driver, widget, approvals UI
    engine/               pure: rows.ts, stats.ts, budget.ts, policy-ratchet.ts, policy-frontier.ts,
                          crowding.ts, knee.ts, stop.ts, rigor.ts, pilot.ts, spend.ts, report.ts
    runner.ts             scheduling, interleaving, timeouts, METRIC parsing
    workspace.ts          worktree, commits, refs, reset, path and hash checks
    approvals.ts          setup packet, hashing, pi dialog, Inbox MCP client
    state.ts              state.json schema and atomic writes
```

Companions: `pi-subagents` (required, for the analyzer) and `@plannotator/pi-extension` (optional, for Inbox approvals). Prerequisites: `git` (required), `wt` (optional), `gh` or `glab` (optional, for PRs).

## Testing

- Engine: unit tests for each pure module. Property tests for the statistics: in simulation, a candidate drawn from the baseline's distribution is kept at a rate at or below alpha, and interval width shrinks as n grows. Property tests for the frontier: no member dominates another, and the extremes survive eviction while they fit the cap.
- Gate fixtures: recorded `results.jsonl` sets for each decision row of the `ratchet` policy table and for frontier join, dominate and evict.
- Runner: a fake harness script that prints `METRIC` lines with seeded noise. Tests check reps, interleave order, timeouts and error rows.
- Workspace: temporary git repositories. Tests check commit, ref, reset, the path check and a frozen-hash change.
- End to end: a toy benchmark whose runtime depends on a constant in one file. With a scripted analyzer, the loop must find the improvement, revert a regression and stop on plateau.

## Risks and open points

1. **Cost of `full` rigor.** Five reps over three interleaved arms (best, candidate, baseline) make 15 executions per case and round. The pilot shows this before approval. For slow processes `medium` is the practical preset.
2. **Background measurement and pi's lifecycle.** `ratchet_attempt` returns at once, and a custom message starts the next turn after the gate. A spike must confirm that `pi.sendMessage(..., { triggerTurn: true })` from a background task works while the session is idle, and that a measurement survives `/reload`. Otherwise the runner moves to a detached process that writes a completion file, which a scheduled check reads.
3. **Inbox approval client.** The plugin must start and speak to `plannotator inbox mcp` itself. A spike must confirm that this client can send a question and read its answer by key, outside the agent's tool calls. If the spike fails, the agent relays the answer, and the setup packet states that this approval rests on the agent.
4. **Single-case statistics.** A benchmark with one case uses reps as samples. Drift between reps breaks the independence the t interval assumes. Interleaving reduces it. The report states the assumption.
5. **Frontier cost.** Re-measuring 5 members every 5 rounds adds about one round of runs per 5 rounds.
6. **Holm correction with many targets** makes keeps harder to reach. The setup packet shows the MDE after the correction.
7. **Per-round error control.** Each round tests at alpha, so a long run accumulates false keeps (about one in 20 rounds at 5%). Guards limit the damage of a false keep. `final_cases` gives an independent check at finish. Run-level control (alpha spending) is a later option.
8. **Infra kind.** Measuring infra changes needs a deploy. v1 runs whatever the command does and takes no responsibility for rollback beyond git. The setup skill warns about this.

## Build phases

These phases become the Beads epic.

1. Engine core: rows, statistics, budgets, `ratchet` policy, stop rules, with tests.
2. Runner: scheduling, reps, interleaving, timeouts, `METRIC` parsing, error rows.
3. Workspace: worktree, commits, refs, reset, path and hash checks.
4. State and report: `state.json`, `status.md`, `report.md`.
5. Spikes: background measurement wake-up, Inbox MCP approval client.
6. Pi adapter: tools, `/ratchet`, loop driver, pause and resume, compaction summary, widget.
7. Approvals: setup packet, hashing, pi dialog, Inbox channel.
8. Pilot and rigor presets with the MDE and cost table.
9. Frontier policy: dominance, crowding eviction, parent selection (`least-explored`, `bandit`), re-measure, knee, member branches, pick.
10. Spend: registry pricing, overrides, analyzer spend.
11. Skill and analyzer brief.
12. Finish: PR, `finalize`.
13. End-to-end test on the toy benchmark and on one LLM-flow fixture.
