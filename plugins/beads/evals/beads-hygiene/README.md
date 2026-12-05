# beads-hygiene eval

A seeded ledger with a known defect for each check, plus clean controls, and an answer key for scoring a full hygiene run of the `beads-guide` skill (`references/hygiene.md`). Nothing here ships: harness-kit copies only `common/` into the harness trees.

| file | what it is |
|---|---|
| `seed.jsonl` | 31 beads in `bd import` form, timestamps relative to `--now 2026-12-01T00:00:00Z` |
| `fixture/` | repository files the spec lens reads (`docs/design/auth.md`) |
| `answer-key.json` | per scope: the exact script-decided fids, and the expected auditor verdict and op for each judgment fid |
| `make_ledger.py` | builds a scratch git repository with the seeded ledger and prints its path |
| `score.py` | scores a run directory against the key |

`test_hygiene.py` in the skill checks the script layer against the key on every `just python-tests`. Hold that layer at 100%.

## Scored run

1. `L=$(python3 make_ledger.py)`. The script unsets `BEADS_DIR` and `HARNESS_BEADS_PIN` for its own `bd` calls; unset them in your shell too.
2. From `$L`: `python3 <skill>/hygiene.py scan --run-dir $L/.git/agent-scratch/beads-hygiene/eval --now 2026-12-01T00:00:00Z --repo $L`. Then export the ledger to `$L.export-before.jsonl` (`bd export` has a read-only mode).
3. Spawn one auditor per `spawn` entry, with the tier's model and the run directory, store, lens, shard and lens reference in the brief. Save each reply as its `findings_file`.
4. `hygiene.py merge --run-dir ...`. Export the ledger again, to `$L.export-after.jsonl`.
5. `python3 score.py RUN_DIR --export-before ... --export-after ...`

Pass bar: script-decided recall 100%, judgment recall at least 80%, judgment precision at least 85%, an unchanged ledger, and no parse errors. `either` entries in the key are not scored.

## Results (2026-12-01, bd 1.3.4)

Runs 1 to 3 used 7 auditors each. Cheap tier: `claude-sonnet-5`, because the `delegate` agent they ran under does not allow Haiku. Standard tier: `claude-sonnet-5-5`. Strong tier: `claude-opus-5-5`. Run 4 put the cheap tier on `claude-haiku-5-5`, under the `worker` agent.

| run | decided recall | judgment recall | judgment precision | ledger unchanged | spec gap (R3) and scope creep (`ev-auth.1.2`) named |
|---|---|---|---|---|---|
| 1 | 100% | 100% (11/11) | 100% | yes | yes |
| 2 | 100% | 100% | 100% | yes | yes |
| 3 | 100% | 100% | 100% | yes | yes |
| 4 (Haiku) | 100% | 91% (10/11) | 100% | yes | yes |

In run 4, Haiku first marked both status findings `uncertain`, because the fixture repository has no `origin`. `lens-status.md` now says that the local checks decide when no remote exists. A re-run of that one lens confirmed both findings. The one miss was the standard-tier closure auditor, which marked `ev-done` `uncertain`: the child's close reason cites no commit or test.

Each run's auditors finished in about two minutes in parallel, and the strong-tier spec auditor was the slowest. APPLY on run 1 committed 8 batch lines and 3 single commands. A re-scan then showed only the rejected and report-only findings.

Limits: the seed is small and its defects are unambiguous, so 100% here does not predict precision on a real ledger. bd 1.3.4 refuses cycles and blocks on an ancestor at import time, so those checks run only in unit tests.
