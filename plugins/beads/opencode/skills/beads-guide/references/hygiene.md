# Beads hygiene

This skill inspects the ledger and fixes it with one approved write. `hygiene.py` does the mechanical checks. `ledger-auditor` children judge only the candidates that the script cannot decide. Before APPLY, the script and the auditors only read: the script runs `bd --readonly`, and the auditors use `bd` read verbs.

`H` below is `python3 <this skill dir>/hygiene.py`. Run it from the root of the repository whose ledger you audit. It reads the store that `bd` resolves there, which `BEADS_DIR` can override. Compare the `store` it prints with the ledger you meant before you trust the report.

The run directory defaults to `<git-common-dir>/agent-scratch/beads-hygiene/<run-id>/`. It holds these files:

- `candidates.json` and `slice.jsonl`, from the scan;
- `findings/<lens>-<shard>.txt`, one auditor reply each;
- `report.md` and `proposed.json`, from the merge;
- `proposed.batch` and `commands.json`, from the render.

Delete the run directory after APPLY, or when the user declines the fixes.

## Lenses

| lens | asks | tier |
|---|---|---|
| status | which beads are active and ready; which metadata branches or worktrees are gone | cheap |
| stale | which beads are idle past the thresholds; which leases expired | cheap |
| closure | which beads should close; which closed beads should not be closed | standard |
| hierarchy | which beads lack a parent or sit under the wrong container; which epics need features | standard |
| deps | which `blocks` edges are wrong or dangling; cycles; blocked beads without a blocker | standard |
| metadata | missing `execution_agent_type`, acceptance, git anchors or `merge_sha`; `bd lint` gaps | cheap |
| duplicates | exact and similar duplicate work | cheap |
| spec | requirements without beads, beads without requirements, drifted acceptance | strong |

Each lens has its rules in `references/lens-<lens>.md` of this skill. Each auditor loads only its own lens file. The coordinator does not load these files.

## Workflow

1. INTAKE. Settle the run's settings:
   - lenses: all by default;
   - scope: the open ledger by default. The other scopes are a subtree (`--under ID [--depth 1]`), your claims (`--mine`), changes since a date or commit (`--since`), or closures in the last N days (`--closed-within N`);
   - filters, which combine with AND and narrow the scope: `--label a,b` (any), `--label-all`, `--no-label`, `--id`, `--type`, `--status`, `--priority N-M`, `--assignee` and `--text`;
   - mode: `report` by default, or `fix`;
   - idle thresholds in days: in_progress 3, blocked 14, open 30;
   - extra spec paths for the spec lens.

   With a user present, ask only the settings that the request leaves open, in one round. Use your question tool when one exists, with the defaults as the recommended answers.

   When an agent invokes the skill, its brief must name the lenses, the scope and the mode. Filters and thresholds take their defaults. If the brief omits one of the three, ask the parent once: under Kiro Crew a spawned agent returns `NEEDS-INTAKE` with the open questions in its final reply and the parent answers with `spawn_continue`; a worker bound to a work item reports `question` with `work_report`. If there is no channel or no answer, return `NEEDS-INTAKE` with the open questions.
2. SYNC. Run `bd dolt pull` when the ledger has a remote. Retry it as the DELIVERY section of [ledger.md](ledger.md) says. If the pull still fails, add `--stale-read` to the scan. The run then only reports.
3. SCAN. Run `H scan [filters] [--lenses ...] [--spec ...]`. It prints the run directory, the store, the counts per lens and a `spawn` plan. Findings go only to beads that match the filters. Their parents, children and dependency neighbors load as read-only context.
4. FAN-OUT. Spawn one auditor per `spawn` entry, all in parallel, in one call. Give each auditor this brief:
   - the run directory and the `store` that the scan printed;
   - the lens and the shard index;
   - the lens reference path;
   - "return the findings JSON only".

   | harness | agent |
   |---|---|
   | OpenCode, Claude Code | the plan's `agent`: `ledger-auditor-fast` (cheap), `ledger-auditor` (standard) or `ledger-auditor-high` (strong) |
   | Pi | `ledger-auditor`, with the tier's model set explicitly and `output` set to the entry's `findings_file`. Without the shipped agent, use a generic read-only child with the same brief. |
   | Pi under Kiro Crew (`spawn_run` is in your tool list; pi's `subagent` is blocked) | one `spawn_run` call, one task per `spawn` entry in `tasks[]`, each with the tier's full `model` id. Open each task with `Act as the agent defined in <pkg>/agents/ledger-auditor.md`, where `<pkg>` is the package root (the directory that holds `skills/beads-guide/`), then the brief, plus: use `bd` read verbs only, start no child agent. A conductor may dispatch each entry as a work item whose seed opens the same way and names the model. |

   Save each reply unchanged as the entry's `findings_file` in the run directory. The merge extracts the JSON from it.
5. MERGE. Run `H merge --run-dir DIR`. It keeps the script's decided findings and applies the auditor verdicts. It writes `report.md` and `proposed.json`, and it lists each candidate that no auditor judged. When an auditor's file is empty or holds no findings JSON, spawn that auditor once more. If the second reply also fails, report its candidates as unjudged.
6. REPORT. Show `report.md`, verdict first. In `report` mode, stop here.
7. APPROVE, in `fix` mode only. Ask one question per lens that has fixes. Give the fix count and the fids. Let the user exclude single fids in a note. An agent caller approves through its brief or the escalation channel. Apply only the lenses that someone approved.
8. APPLY, in this session only, as the single writer:
   - run `bd dolt pull`;
   - run `H render --run-dir DIR --approve <lenses|all> [--exclude fid,...]`. It rebuilds the proposal from the findings files and stops when `proposed.json` no longer matches. It checks each fix against its scan candidate and checks that `bd` still resolves the scanned store. It re-reads the ledger and leaves out any fix whose beads changed since the scan. It refuses a duplicate close whose survivor is closed or closing, and a reparent into a container the same run closes. `all` means the scanned lenses. Extra auditor findings never render. Exit 2 means it left out a changed or invalid fix: show `changed_since_scan` and `rejected`, and ask again before you apply the rest;
   - run `bd batch -f DIR/proposed.batch` as one simple command;
   - run each argv in `commands.json` as its own simple command, in order. These are the metadata, label, parent and comment changes;
   - run `bd dolt push`.

   When the batch fails, bd rolls back all of its lines. Report the failure. Retry only with lines that the user approves.

## Rules

- MUST keep every write in APPLY, in this session, after approval. The script and the auditors only read.
- MUST pass filters to the script. Do not filter `bd list` output by hand.
- MUST spawn auditors only for `spawn` entries, with one lens per auditor.
- MUST judge closures under [evidence.md](evidence.md). An unmet acceptance criterion or a missing delivery step rejects a close.
- Read [references/pitfalls.md](pitfalls.md) when the scan reads an unexpected store, or when a check finds nothing that you expected.
