# Beads pitfalls

## A bead landed in the wrong ledger

- **Symptom:** `bd create` succeeds, but the new id has another repository's prefix. Or `bd show <id>` in the target repo reports that the bead does not exist.
- **Cause:** With `BEADS_DIR` set, `bd` uses that ledger. Without it, `bd` uses the ledger of the directory it runs in. A shell call with no `workdir` runs in the session directory, which can be a different repo. An inherited `BEADS_DIR` points at its own ledger for any `workdir`.
- **Fix:** Pin every `bd` call to the target ledger:
  1. On every `bd` call, pass the target repo as the shell tool's `workdir`.
  2. Make sure that no foreign `BEADS_DIR` is in the environment.
  3. Before you create a bead, run `bd where`. Check that its path and prefix belong to the repo.
  4. To move a misplaced bead, create it again in the correct ledger. Then close the stray bead with a reason.

## A repo with `.beads/RETIRED` has no ledger

- **Symptom:** `.beads/RETIRED` exists in the repo, or `bd create` was about to run there.
- **Cause:** The regular-file `RETIRED` marker opts the repo out of Beads. No ledger exists to hold a bead.
- **Fix:** For work in that repo, create no bead in any ledger. For the PR rules, see the retired-ledger entry in the delivery-git-workflow skill's `references/pitfalls.md`.

## The gate stops a command whose directory depends on a variable

- **Symptom:** `This command changes directory to a path only the shell can resolve`, followed by `Do not use `cd`: pass the shell tool's `workdir` parameter instead.`
- **Cause:** The gate must know which ledger a `bd` mutation targets. It resolves a literal `cd <path> &&` prefix. It cannot resolve a directory that comes from a variable, a command substitution or another runtime value.
- **Fix:** Pass the directory as the shell tool's `workdir`, and run the bare `bd` command. Do not compute the directory inside the command.

## The ledger is busy with other writers

- **Symptom:** `The Beads ledger is busy: other writers held the embedded write lock`
- **Cause:** Many agents write to one embedded ledger, and the lock lets one writer in at a time. The wait ran out before this command got its turn.
- **Fix:** Retry the same command as its own simple command. Do not delete the lock file of a live holder. [contention-retry.md](contention-retry.md) has the full policy.

## The actor gate is a safety net, not a lock

- **Symptom:** A subagent's advisory says a create or claim has no `BEADS_ACTOR` or `BD_ACTOR`, or someone asks the gate to catch a wrong actor.
- **Cause:** The plugin starts every subagent shell call with `unset BEADS_ACTOR; export BD_ACTOR='opencode/<root-session>/<agent>/<session>'`, so a subagent has an actor unless its own command clears or blanks it. A main session gets no prefix and no advisory. The gate only guards against forgetting attribution. It cannot stop deliberate evasion, because an agent can set any actor value.
- **Fix:** In a subagent, run the bare `bd` command; do not set the actor yourself, and never `unset BD_ACTOR`. In a main session, export `BEADS_ACTOR`. Anything you set later in the command wins (`--actor`, then `BEADS_ACTOR`, then `BD_ACTOR`). Do not add parser rules to chase shell tricks.
- **Scope:** the close, update-close and unclaim gates, the embedded-write lock and the wait guard share this scope. They catch commands an agent writes normally, not deliberately obfuscated shell.

## A claimed bead is back in `bd ready`

- **Symptom:** `bd show <id>` reports `open` with no assignee for a bead you claimed, or `bd heartbeat <id>` fails.
- **Cause:** A claim holds a five-minute lease. The plugin renews it while the session runs, but only for a claim it tracks: one plain `bd update <id> --claim` or `bd claim <id>` command with no `;`, `&&`, pipe or subshell and no ledger selector or `BEADS_DB`-style variable. A claim run any other way is not tracked, and its result says so. In an idle session the lease lapses, and `bd reclaim` returns the bead to ready. This behavior is correct.
- **Fix:** Run `bd show <id>`. If no other actor holds the bead, claim it again with `bd update <id> --claim`.

## A stub drifted from its contract

- **Symptom:** T's tests pass against the stub but fail against the real B in S's PR. `git grep -E 'STUB\([A-Za-z0-9._-]+\)'` finds a stub that no conformance test uses.
- **Cause:** Only the real implementation ran C's conformance runner. The stub followed the consumer's assumptions, not the contract.
- **Fix:** Wire every stub into C's runner in T's own tests, and put that in T's acceptance. If the stub and B disagree on a case outside the fixtures, add a fixture to C.

## A swap needed more than a wiring change

- **Symptom:** S's diff edits types, field names or conversions in T. `git grep` finds a second definition of a contract type.
- **Cause:** The stub used a hand-written local copy of the contract types. T used types that B does not use.
- **Fix:** Import C's generated or shared types in the stub and in T. Delete the local copy in the swap PR. If C has no shared types, add them to C.

## Generated code went stale after a contract change

- **Symptom:** A consumer rejects a new field that the schema already has. After you regenerate the types, `git diff --exit-code` fails.
- **Cause:** C has no staleness check. Generated types, docs or fixtures fell behind the contract, and no check failed.
- **Fix:** Add a CI step that regenerates every output of C and runs `git diff --exit-code`. Regenerate in the same PR as each contract change.

## Ready swap beads stayed idle

- **Symptom:** `bd ready --label stub` lists swap beads, and the orchestrator ends its turn on a CI watch with idle writers.
- **Cause:** After a C, B or T closed, no agent ran `bd ready`. The agent treated a CI watch as work.
- **Fix:** After each close, run `bd ready --label stub` for the affected workstreams. Before you end the turn, start the ready swap beads.

## A consumer stays out of `bd ready`

- **Symptom:** `bd dep list <T>` shows the producer B `via blocks`. T stays out of `bd ready` after C closes.
- **Cause:** The plan gave T a hard edge on B, not on C. A `blocks` edge hides its dependent until the blocker closes.
- **Fix:** Check that T and B both depend on C with `bd dep add T C` and `bd dep add B C`. Then run `bd dep remove T B` and `bd dep add T B --type related`. Then file the swap bead with edges 3 and 4 from [contracts-and-stubs.md](contracts-and-stubs.md).

## A swap bead was ready before its stub landed

- **Symptom:** While T is open, `bd ready --label stub` lists S. `git grep 'STUB(<S-id>)'` finds nothing on the main branch.
- **Cause:** The plan has no edge 4. S depends on B but not on T.
- **Fix:** Run `bd dep add S T`.

## A swap bead was ready before the contract change it needs

- **Symptom:** `bd ready --label stub` lists S, but B still rejects the value S needs. C's runner fails on S's branch.
- **Cause:** Edge 3 points at a broad epic or an earlier bead. It does not point at the bead that delivers the change.
- **Fix:** Run `bd dep remove S <old>` and `bd dep add S <bead-that-delivers-the-change>`.

## A stub count reads zero for a list of statuses

- **Symptom:** `bd count --label stub --status open,in_progress` prints `0`, but `bd list` with the same filters lists stub beads.
- **Cause:** In bd 1.3.1, `bd count` returns 0 for a comma-separated status list. `bd count --status open` alone counts correctly. Upstream: [gastownhall/beads#8502](https://github.com/gastownhall/beads/issues/8502).
- **Fix:** Count with `bd list --label stub --status open,in_progress,blocked,deferred --limit 0 --json | jq length`. The `--limit 0` lifts the default cap of 50 results.

## Nest a molecule under an epic that blocks on one of its steps

- **Symptom:** `bd update <root> --parent <epic>` fails with "adding dependency would create a cycle". The epic shows no children in a viewer, and its molecule root has no parent.
- **Cause:** The epic blocks on a step of its own child molecule, often added with `bd dep add <epic> <implement-step>` to tie the two together. The parent-child link would close a loop through that edge, so the epic stays empty and the hierarchy stays flat.
- **Fix:** Run `bd dep remove <epic> <step>`, then `bd update <root> --parent <epic>`. The parent link is the relation; never add a `blocks` edge from an epic to a step of its own molecule.

## Every child of an epic left `bd ready`

- **Symptom:** `bd ready` omits steps or tasks that have no open blocker of their own. `bd blocked --json` lists each child as blocked by its parent epic.
- **Cause:** bd marks every child of a blocked parent blocked. One open `blocks` edge on the epic freezes all its children, for example an edge to another epic. That includes work that could start now, such as a molecule's specify step.
- **Fix:** Keep `blocks` edges off an epic whose children are in progress or must start. Replace the edge with `bd dep remove <epic> <other>` and `bd dep add <epic> <other> --type related`, note the order on both epics, and put the real order on task edges: the consuming task blocks on the producing task or its contract bead.

## The scan read another repository's ledger

- **Symptom:** `store` in the scan output is not the `.beads` of the repository you meant, or the slice holds ids with an unexpected prefix.
- **Cause:** `bd` resolves `BEADS_DIR` before the working directory. A harness that pins the session's store exports it into every shell, so a scan run from a scratch or fixture repository still reads the pinned ledger.
- **Fix:** Compare `store` with `bd where`. For another repository, run the scan with `BEADS_DIR` and `HARNESS_BEADS_PIN` unset (`env -u BEADS_DIR -u HARNESS_BEADS_PIN python3 hygiene.py scan ...`) from that repository's root.

## A check found nothing in a ledger that has the defect

- **Symptom:** `bd find-duplicates` or `bd dep cycles` output is empty although a known duplicate, cycle or block on an ancestor exists; the scan shows no `duplicates:similar`, `deps:cycle` or `deps:blocks-own-ancestor` candidate.
- **Cause:** bd 1.3.4 refuses cycles and ancestor blocks at write time (`bd import` skips them with a warning), so only older ledgers hold them. `bd duplicates` matches identical content only; similar titles go through `bd find-duplicates` at its 0.5 threshold.
- **Fix:** Check the scan's `warnings` for a failed bd command first. For a known pair, run `bd find-duplicates --threshold 0.3` and compare.
