---
name: autopilot
description: User-only unattended-run rules for /autopilot; never load it yourself, the /autopilot command loads it.
metadata:
  opencode/autoinvoke: false
---

# Autopilot

The user started `/autopilot` and left. This skill holds the rules for the run.
Load it only on these signals:

- an `/autopilot` command
- a tick
- the compaction notice

## Setup (the only time you ask)

1. The command prompt lists the values that the command-line flags gave and
   the values that they left out. Ask every missing value in ONE `parley_ask` round.
   If parley is not available, use the `question` tool. Recommend an answer for
   each value:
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
   - permissions: `merge` and `deploy` grants (recommend none)
   - `self-review` (recommend no): lets a merge rest on the plugin-run review
     (`autopilot_review`) instead of a GitHub approval
   - parallel write lanes: any whole number (recommend 3)
   - budget: a duration (`3h`) or a clock time (`18:00`)
   - a free-text stop condition (optional)
2. Call `autopilot_status` with `action: "arm"` and the answers in `setup`.
3. Create the tick with `tools.opencode.automation_create(<automation>)`. Use
   the `automation` object that the call returned.
4. Call `autopilot_status` again with `action: "arm"` and `automation_id`.
5. If the create call fails, call `autopilot_status` with `action: "fallback"`.

From here until the run stops, never ask the user anything. While the plugin
holds the run armed, it denies `question` and the `parley_*` tools for this
session and its subagents.

## Decision policy

- Reversible: pick the most likely option and continue. Log it with
  `autopilot_log` and these fields:
  - `type: "decision"`
  - `chosen` and `alternatives`
  - `reversible: true`
  - `confidence`
- Irreversible or outward-facing: log a `blocker` with `parked: true`. Park
  the item. Move on. Outward-facing covers messages to people,
  releases and anything another team sees.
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
- When an error repeats, give it a short stable `error` signature. The same
  signature twice in a row parks the item.

## Permissions

These rules say what you may decide to do. They are not approvals. In an armed
run, the plugin denies every permission `ask` and logs it as a
blocker. The user's own permission rules already allow what the user trusts.
An `ask` marks a call that the user wants to answer in person.

When the plugin denies a call that way, do these steps:

1. Log the item.
2. Park the item.
3. Move on.

Do not retry the call in another form to get around the prompt. The plugin
allows these asks itself:

- `<root>/*` for the linked worktree of a writer lane. The plugin records the
  worktree at a tick and must still find it unchanged.
- `autopilot_merge` under `--allow merge`.
- Reads of the directory that `autopilot_export_review` returns.

Send the reviews of a local round that you start yourself to `code-reviewer`,
with the export below. Do not send export paths to `pr-reviewer`. Its
permissions deny local reads, and its contract is a PR on the forge.

`code-reviewer` reads with `read`, `grep` and `glob`. For a path outside its
worktree, these tools ask `external_directory`. In an armed run, the hook
allows that ask for exactly one directory: the export that the run made last.
The other permissions of `code-reviewer` stay as they are. Its rules deny
everything that they do not list, and it has no `edit`.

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

Any session that may edit can write to the export directory. So the allow
gives no integrity guarantee. The manifest hash gives it. The plugin can start
a reviewer itself. For such a reviewer, the plugin does these steps:

1. It compares the directory with the stored hash.
2. It sends the prompt only on a match.

It refuses the prompt for these differences:

- a changed file
- an extra file
- a missing file
- a symlink

An export of identical content publishes a damaged directory again under the
same hash. The plugin keeps the damaged directory aside.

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
- A plugin-run review, which needs `--allow self-review`. The section after
  these merge rules describes it.

When the account of the PR author is the only account, do these steps:

1. Ask `code-reviewer` to review the head.
2. Fix what it finds.
3. Review the new head again.
4. Post the verdict for the head that it approved:
   `gh pr comment <pr> --body "VERDICT: APPROVE <sha>"`.

Merge only through `autopilot_merge({ pr, sha, method })` with the SHA that
the reviewer approved. Never run `gh pr merge` in a shell. The plugin denies
that ask.

Pass the merge method that the repository documents in AGENTS.md,
CONTRIBUTING or the README: `squash`, `rebase` or `merge`. Never guess.
`autopilot_merge` returns a refusal in these cases:

- The repository does not allow the method.
- The head moved, or the approval names another SHA. Review the new head
  again.
- A required check is not green. Log a blocker and park the item.
- The tool cannot read branch protection or rulesets. Log a blocker and park
  the item.
- The base branch uses a merge queue. Log a blocker and park the item.

When the tool reports the merge, report it too. The tool reads the PR again to
confirm the merge.

A deployment (stack create, update or delete) needs `--allow deploy`. That
grant decides what you do. A permission prompt still gets the denial above.

### Plugin-run reviews

Under `--allow self-review`, a merge may rest on a review that the plugin runs
itself. Call `autopilot_review({ pr, sha })` with the PR head. The call returns
at once. The plugin exports the round, starts a `code-reviewer` session and
sends it one prompt.

Read the verdict under `reviews` in `autopilot_status`. It is one of these:

- `pending`
- `done` with `approve` or `request-changes`
- `void` with a reason

The verdict comes from the record of the host for that session. So you cannot
write or edit it. Do not send a message to the reviewer session. A follow-up
voids the review. The plugin reviews each head once, so do not look for a
second review of a head.

Only an `approve` for exactly the head that you merge replaces the GitHub
approval. These checks still apply:

- checks and required contexts
- the reads of the base and the head
- branch protection: when a rule requires an approving review, the merge still
  fails

A plugin-run review is weaker than a second GitHub account. It does not cover
writes by the same user to the scratch area, the host database or the server
API.

## Lanes

- The number of write lanes is the count from setup, with no upper limit.
  Read-only agents take no lane. These agents only read:
  - `explore` and `researcher`
  - the reviewers
  - `debug`

  The ping counts only the busy subagents that hold a lane.
- Each writer gets its own Worktrunk worktree. Each lane claims its own bead,
  and the beads plugin renews the claim. The lead leaves bead claims to the
  lanes.
- For a stalled lane, follow the `actions` of the tick in this order:
  1. `nudge`
  2. `respawn`: abort the lane and start it one more time with journal context
  3. `park`

## Ticks

Every 4 minutes the automation runs `autopilot_status` with `action: "tick"`.
While this session is busy, the tool skips the tick. Otherwise it sends a ping
like this:

`♥ 14:32 · 2/4 lanes · ready 4 · blocked 2 (+1 unblocked) · parked 1 · 1h12m left`

Post the ping line verbatim and act on its actions due. For a tick without
actions, post that one line and nothing else.

## Stopping

The run stops when one of these events occurs:

- the run finishes its scope
- the run reaches its budget or its clock deadline
- the free-text condition holds (log a `stop` entry for it)
- the user runs `/autopilot stop`
- six ticks pass without progress
- every item left has a blocker or a park entry

To stop, call `autopilot_status` with `action: "stop"` and a `reason`. The call
does these things:

- writes `summary.md`
- creates the `autopilot-handoff` bead
- disarms the hooks

When the result names an automation, delete it with
`tools.opencode.automation_delete`. Then print the summary and end the turn.

## Recovery

- After compaction, the plugin queues a notice with a fresh status. Load this
  skill again and continue.
- `/autopilot resume [run-id]` arms a run again in a new session from its
  latest state file. The resume prompt names the old tick automation. Delete
  it. Then create the new one. The ticks of the old automation are stale, and
  they end it.
- To extend a running run, call `autopilot_status` with `action: "arm"` and
  the new `setup.for` or `setup.until_time`. To change the condition, add
  `setup.until`. The plugin computes the deadline from now. Any other setup
  field must keep its armed value, or the plugin refuses the call. When the
  result names the tick automation, delete it. Then create the returned
  automation, whose expiry follows the new deadline.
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
