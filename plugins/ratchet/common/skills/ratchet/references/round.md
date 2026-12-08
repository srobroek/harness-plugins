# Round procedure

Repeat these steps. When the gate message names a fired stop rule, stop.

1. **Analyze.** Call `ratchet_train_view`. The tool returns these items:
   - the train rows and the train trace paths
   - the history of the targets for each case
   - the diff against the baseline
   - the reverted attempts with their reasons

   A reason that comes from the test split reads `not kept`.
2. **Run the analyzer.** Give the analysis the brief in `references/analyzer-brief.md` and the view from step 1. Add
   nothing else. Never add a test case id, a test row or a test output. With `stop.max_usd` the plugin blocks every
   subagent call, so do the analysis yourself in this turn. Without a cap, start an analyzer subagent in the foreground
   (`async: false`): a background analyzer's cost reaches the ledger only when it completes, and `ratchet_attempt`
   refuses while one is outstanding.
3. **Apply.** Apply the one change of the analyzer in the run worktree. Touch the change paths only.
   Never touch a frozen path.
4. **Attempt.** Call `ratchet_attempt` with a one-line summary and the reason. The plugin commits the
   change and checks the paths and the frozen hashes. Then the plugin starts the measurement.
   Stop calling tools.
5. **Read the gate message.** The message starts the next turn. It names the decision and the target
   deltas with intervals. It also names the guard budget that the change used, and the best variant. After
   a revert, the worktree matches the best commit again.

## Spend under a cap

With `stop.max_usd`, the plugin cannot measure a child's cost, so it blocks every `subagent` call except the read-only
actions `status`, `list`, `guide` and `doctor`, and every Kiro Crew child launch such as `spawn_run`. The analyzer
runs in the parent turn; the parent session's spend is charged
at each assistant message and is the cap's measure of the whole run. A foreground workflow does return an aggregate cost,
but ratchet does not trust it. To use subagents, remove `max_usd`. Without a cap, the plugin charges what a subagent
reports and the final report carries a WARNING for any unknown spend. A run that already holds unknown spend still refuses
under a cap.

## When the attempt fails

- If the diff touches a file outside the change paths, revert that file. Then attempt again.
- If a frozen file changed, revert it. Or ask the user, and call `ratchet_approve` again.
- If a stop rule fired, call `ratchet_finish`.

## Stall classification

Before the plateau rule fires, ask the analyzer to classify the remaining train failures. Use one
category.

| Category | Meaning | Action |
| --- | --- | --- |
| `artifact_gap` | The code lacks something that the metric needs. | Aim the next rounds at that gap. |
| `grader` | The grader scores correct work as wrong. | Stop the run. Ask the user. |
| `harness` | The harness measures the wrong thing, or fails. | Stop the run. Ask the user. |
| `structural` | The design sets the limit. A local change cannot move it. | Try another part of the design. |
| `variance` | The remaining failures are noise. | Accept the plateau. |

A fix for `grader` or `harness` changes a frozen file. Therefore the user decides. The report records
the classification. Then the plateau rule fires and the run ends.

## Finish

Call `ratchet_finish`. The tool writes `report.md`. It leaves the run branch at the best commit. If the
result is within noise, the report says so. Tell the user.
