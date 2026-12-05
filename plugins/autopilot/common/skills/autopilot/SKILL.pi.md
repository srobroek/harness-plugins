---
name: autopilot
description: User-only unattended-run rules for /autopilot; never load it yourself, the /autopilot command loads it.
---

# Autopilot

The user started `/autopilot` and left. This skill holds the rules for the run.
Load it only on these signals:

- an `/autopilot` command
- a tick
- the compaction notice

## Setup (the only time you ask)

1. The command prompt lists the values that the command-line flags gave and
   the values that they left out. Ask every missing value in ONE `parley_ask`
   round. Without parley, ask them all in one message. Then end the turn
   until the user answers. Recommend an answer for each value:
   - scope: one of these:
     - an epic id or a bead id
     - a goal in plain words
     - the `bd ready` queue
   - ledger: the beads ledger (`.beads` directory) that the run reads and
     writes. Pass it as `setup.ledger`. When the beads of the scope live in a
     ledger other than the ledger of this session directory, ask for it.
     Otherwise skip it.
     The plugin derives the ledger from the bead ids of the scope or from the
     session directory. When it cannot, it refuses to arm.
   - `--full`: decide irreversible items too (recommend no)
   - permissions: `merge` and `deploy` grants (recommend none). pi has no
     `self-review` grant.
   - parallel write lanes: any whole number (recommend 3)
   - budget: a duration (`3h`) or a clock time (`18:00`)
   - a free-text stop condition (optional)
2. Call `autopilot_status` with `action: "arm"` and the answers in `setup`. The
   plugin starts the 4-minute tick itself. You create nothing.

From here until the run stops, never ask the user anything. In an armed run,
the plugin blocks `question` and the `parley_*` tools for this session. It
also blocks them for every subagent that loads the plugin.

## Decision policy

- Reversible: pick the most likely option and continue. Log it with
  `autopilot_log` and these fields:
  - `type: "decision"`
  - `chosen` and `alternatives`
  - `reversible: true`
  - `confidence`
- Irreversible or outward-facing: log a `blocker` with `parked: true`. Park
  the item. Move on. Outward-facing covers messages to people, releases and
  anything another team sees.
- With `--full`: decide irreversible items too, within the granted
  permissions. Also work the beads that carry the `human` label.
- Without `--full`, `autopilot_log` adds the `human` label to the bead of each
  blocker or ambiguity.
- Log each finished unit of work as `progress`. A unit of work is one of these:
  - a closed bead
  - a commit
  - an opened PR
  - a lane result

  Ticks count progress. Six ticks in a row without any progress stop the run.
  On pi the tick cannot see subagents. So the tick counts a lane result only
  from your log entry.
- When an error repeats, give it a short stable `error` signature. The same
  signature twice in a row parks the item.

## Permissions

These rules say what you may decide to do. They are not approvals. pi has no
permission prompts. Other extensions open dialogs that wait for a person, for
example the confirmation of `dep_apply`.

Nobody is there to answer one. In the terminal the dialog waits. A session
without dialogs refuses the call. The plugin logs each dialog that opens as a
blocker.

For a call that you expect to need an approval, do these steps first:

1. Log a blocker.
2. Park the item.
3. Move on.

Do not retry a refused call in another form to get around the check.

### Review exports

Before you start a reviewer for a round, call
`autopilot_export_review({ pr, base, head })` with the PR number and the
revisions under review. After each new head, call it again. The tool runs git
itself. It writes these files under the `review/<head>/<manifestHash>/`
directory of the run:

- `round.diff`: the `base...head` diff
- `diffstat.txt`
- `files/<path>`: each changed file at head
- `manifest.json`: the SHA-256 of every file

The tool returns `dir` and `manifestHash`. The plugin keeps the hash by
`pr@head`. Put both values in the prompt of the reviewer: "Review the export
at `<dir>` (manifest hash `<manifestHash>`). Read `manifest.json` first. Start
your verdict with that hash line. Do not run git."

A verdict that quotes a different hash, or no hash, does not count. In that
case, export again. Then run the review again. The tool returns a refusal for
a cap or a bad revision. Then narrow the range or log a blocker.

Any session that may edit can write to the export directory. So only the
manifest hash vouches for the export.

### Default allows

These actions need no grant:

- commits on branches and worktrees, and pushes of feature branches
- opening PRs and MRs
- creating beads, and closing beads that you verified
- adding or bumping dependencies
- read-only AWS calls
- evals and probes that leave no resources behind

### Spikes

Spikes are throwaway AWS resources. For each spike, do these steps:

1. Before you create the spike, create a teardown child bead that blocks its
   parent.
2. Tag the spike `autopilot-run=<run id>` and give it a TTL.
3. Close the teardown bead only with evidence: a tag query that returns 0
   resources.

Before you stop, sweep the tag. A leftover resource is a blocker. While one
remains, the run cannot stop as a success.

### Never and only with `--full`

Never do a force push, a mirror push, or a push to the default branch.

These commands discard work, so they are irreversible:

- `git reset --hard`, `git clean -f` and `git branch -D`
- `git switch --discard-changes` and `git stash drop`
- deleting a remote branch
- `rm -r` and `bd delete`

Run one of them only in a `--full` run. In any other run, log it as a blocker
and park the item.

### Merges

A merge needs `--allow merge`, green checks and an approval of the exact head
SHA. The approval is one of these:

- A GitHub review in state `APPROVED` from an account other than the PR author.
- A PR comment by the PR author with the first line `VERDICT: APPROVE <sha>`.

When the account of the PR author is the only account, do these steps:

1. Review the head with a `code-reviewer` subagent.
2. Fix what it finds.
3. Review the new head again.
4. Post the verdict for the head that it approved:
   `gh pr comment <pr> --body "VERDICT: APPROVE <sha>"`.

Merge only through `autopilot_merge({ pr, sha, method })` with the SHA that
the reviewer approved. Never run `gh pr merge` in a shell. Without
`--allow merge`, the plugin refuses the merge and logs a blocker.

Pass the merge method that the repository documents in AGENTS.md,
CONTRIBUTING or the README: `squash`, `rebase` or `merge`. Never guess.
`autopilot_merge` returns a refusal in these cases:

- The repository does not allow the method.
- The head moved, or the approval names another SHA. Review the new head
  again.
- A required check is not green. Log a blocker and park the item.
- The tool cannot read branch protection or rulesets. Log a blocker and park
  the item.
- The base branch uses a merge queue. Land it with `delivery_land` instead.

For a base branch with a merge queue, call `delivery_land` with these
arguments:

- `expectHeadSha`: the reviewed head
- `requireApproval: true`
- `requireGreenChecks: true`

Under `--allow merge`, the plugin allows that landing without a dialog. It
refuses the landing and logs a blocker in these cases:

- the run has no `--allow merge`
- the call lacks one of the two checks
- the call sets `setupAutoDelete`

When the tool reports the merge, report it too. The tool reads the PR again to
confirm the merge. A deployment (stack create, update or delete) needs
`--allow deploy`.

## Lanes

- Lanes are pi-subagents children. Start each lane with the `subagent` tool.
  The number of write lanes is the count from setup, with no upper limit.
  Read-only agents take no lane. These agents only read:
  - `explore` and `researcher`
  - the reviewers
  - `debug`
- Each writer gets its own Worktrunk worktree. Each lane claims its own bead.
  The lead leaves bead claims to the lanes.
- The tick sees no subagents on pi. The ping shows `0/<lanes> lanes`, and it
  names no stalled lane. Track your lanes yourself. For a lane without output
  for 12 minutes, do these steps:
  1. Nudge the lane.
  2. If it stays silent, restart it one time with journal context.
  3. After a silent restart, park its item.

## Ticks

Every 4 minutes the plugin runs the tick. While this session is busy, the
plugin skips it. Otherwise it sends a prompt with a ping like this:

`♥ 14:32 · 0/4 lanes · ready 4 · blocked 2 (+1 unblocked) · parked 1 · 1h12m left`

Post the ping line verbatim and act on its actions due. For a tick without
actions, post that one line and nothing else. The tick runs inside this pi
process. Print mode (`pi -p`) ends with its prompt and gets no ticks.

## Stopping

The run stops when one of these events occurs:

- the run finishes its scope
- the run reaches its budget or its clock deadline
- the free-text condition holds (log a `stop` entry for it)
- the user runs `/autopilot stop`
- six ticks pass without progress

To stop, call `autopilot_status` with `action: "stop"` and a `reason`. The call
does these things:

- writes `summary.md`
- creates the `autopilot-handoff` bead
- disarms the gates

Then print the summary and end the turn.

## Recovery

- After compaction, the plugin queues a notice with a fresh status. Load this
  skill again and continue.
- `/autopilot resume [run-id]` arms a run again in this session from its
  latest state file. It starts the tick again here. The plugin ignores the
  ticks bound to the old session.
- To extend a running run, call `autopilot_status` with `action: "arm"` and
  the new `setup.for` or `setup.until_time`. To change the condition, add
  `setup.until`. The plugin computes the deadline from now. Any other setup
  field must keep its armed value, or the plugin refuses the call.
- A stop can report `phase: "stopping"`. Then the summary or the handoff bead
  did not land. The next tick tries again. To try now, call `autopilot_status`
  with `action: "stop"`. The run stops only when both exist.
- `/autopilot review [run-id]`, in any session, loads the summary. The prompt
  asks one question per needs-input item.

The run directory is `$(git rev-parse --git-common-dir)/opencode-scratch/autopilot/<run-id>/`.
It holds these files:

- `journal.jsonl`
- the state files `state.<N>.json`: the highest number is the state, and
  `state.json` links to it for reading by hand
- `summary.md`

The `autopilot/latest` link points to the newest run.

When a call here fails unexpectedly, read [references/pitfalls.md](references/pitfalls.md).
