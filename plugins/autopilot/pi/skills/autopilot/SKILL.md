---
name: autopilot
description: Unattended-run rules for /autopilot, or for an autopilot run the user asks for in a Kiro Crew chat; otherwise never load it yourself.
---

# Autopilot

The user started `/autopilot` and left. This skill holds the rules for the run.
Load it only when an `/autopilot` command, a tick or the compaction notice tells
you to, or when the user asks for an autopilot run in a Kiro Crew chat.

## Under Kiro Crew

Kiro Crew opens every turn itself, so the plugin's in-process tick cannot run
there, and its `subagent` tool is blocked (#412). When `spawn_run` is in your
tool list you run under Kiro Crew:
run the autopilot as a goal-conductor run instead, and never arm the plugin.
Do not use these pi-only tools under Crew: `autopilot_status`, `autopilot_log`,
`autopilot_export_review` (its manifest hash exists only in an armed run) and
`autopilot_merge`. Load the `goal-conductor` skill, then:

1. Setup: ask the setup values below in ONE `ask_question` card (up to four
   questions; put two values in one question where needed), with your
   recommendation as the first option. After that card, ask nothing else.
2. Goal: `work_ledger_record` with `action: "goal"`, naming the scope, the
   budget, the stop condition and the grants. One item per bead or lane
   (`action: "create"`), created before its lane starts, because step 3
   binds the lane to its item before seeding it. For a lane that will open a
   new PR, create the item with a `human_approval` bar; once the lane reports
   its PR, check that PR and set the `pr_checks` or `pr_merged` bar with
   `action: "accept"`. Use a PR bar at create time only for a PR that already
   exists.
3. Lanes: bind each item to a worker session before you seed it
   (`session_create`, then `action: "bind"`). Only a bound worker can report
   `done` on its item, and ledger `accept_eval` judges only items reported
   `done`, so a write lane needs a bound session. Never create a work-ledger
   lane for a `spawn_run` child: it has no binding, its item can never be
   reported `done`, and the patrol would wait on it until the run stops.
   Without `session_create`, do not start the run: say that the Crew autopilot
   needs `session_create` to bind its lanes, and offer to run the beads one at a
   time in this chat instead. Set `model` on every launch.
   Write lanes are capped at the lane count from setup.
4. Patrol: the patrol on the work ledger replaces the tick. Read the
   `patrol=` value in every `session_create` and `bind` reply. `armed` or
   `existing`: a patrol runs; keep it, and change it only with
   `monitor_update` (add `watch: "work-ledger"` first when it lacks it).
   `refused` or `unsupported`: start one with `monitor_start` and
   `watch: "work-ledger"`, unless a person stopped this chat's patrol; then
   stop the run and say so. `monitor_start` is create-only, so never call it
   while a patrol runs.
   Each patrol turn applies the decision policy, the permissions and the stop
   rules below. Six patrol turns without progress stop the run.
5. Journal: log each decision, blocker and progress unit with
   `session_ledger_record` (`event`, `event_kind`). Park an item by closing it
   `abandoned` with the reason in `decision`.
6. Review: read the PR head with `gh pr view <pr> --json headRefOid` and run
   the reviewer with `spawn_run` on a model of another family. Give it the PR
   number and that full 40-character head SHA, and have it post
   `VERDICT: APPROVE <sha>` or `VERDICT: REQUEST_CHANGES <sha>` as the first
   line of a PR comment. A verdict counts only for the head SHA it names; after
   a new push, read the head again and re-run the review.
7. Merge: only with the `merge` grant from setup, through `delivery_land` with
   `expectHeadSha` set to the approved head, `requireApproval` and
   `requireGreenChecks`. When it asks for a confirmation nobody can give, or
   refuses, park the item.
8. Stop: post one final report (what landed, what is parked, links), close
   the open items, then call `monitor_stop` in a later step.

A tool approval that waits in the dashboard is a blocker: nobody is there to
press it. Park the item and move on. The rest of this skill applies as written,
except the parts about arming, the tick, pi-subagents lanes, the plugin's
journal, the review export and the plugin's merge and stop calls: steps 1 to 8
above replace them.

## Setup (the only time you ask)

1. The command prompt lists the values the command line gave and the values it
   left out. Ask every missing value in ONE round. Ask the user with the question
   tool this harness gives you; if none, ask them all in one plain-text message and
   end the turn until the user answers.
   Recommend an answer for each value:
   - scope: one of these:
     - an epic id or a bead id
     - a goal in plain words
     - the `bd ready` queue
   - ledger: the beads ledger (`.beads` directory) the run reads and writes.
     Skip it unless the scope's beads live in a ledger other than this session
     directory's; the plugin derives it from the scope's bead ids or the session
     directory, and refuses to arm when it cannot. Pass it as `setup.ledger`.
   - `--full`: decide irreversible items too (recommend no)
   - permissions: `merge` and `deploy` grants (recommend none). pi has no
     `self-review` grant.
   - parallel write lanes: any whole number (recommend 3)
   - budget: a duration (`3h`) or a clock time (`18:00`)
   - a free-text stop condition (optional)
2. Call `autopilot_status` with `action: "arm"` and the answers in `setup`. The
   plugin starts the 4-minute tick itself; there is nothing to create.

From here until the run stops, never ask the user anything. While the run is
armed, the plugin blocks `question`, the `parley_*` tools and Kiro Crew's
`ask_question` (`mcp__kirocrew_core__ask_question` on pi) for this session
and for every subagent that loads the plugin.

## Decision policy

- Reversible: pick the most likely option and continue. Log it with
  `autopilot_log` and these fields:
  - `type: "decision"`
  - `chosen` and `alternatives`
  - `reversible: true`
  - `confidence`
- Irreversible or outward-facing: log a `blocker` with `parked: true`, park the
  item and move on. Outward-facing covers messages to people, releases and
  anything another team sees.
- With `--full`: decide irreversible items too, within the granted permissions.
  Work beads that are already flagged `human` as well.
- Without `--full`, `autopilot_log` flags the bead of each blocker or ambiguity
  with the `human` label.
- Log each finished unit of work as `progress`. A unit of work is one of these:
  - a closed bead
  - a commit
  - an opened PR
  - a lane result

  Ticks count progress. Six ticks in a row without any progress stop the run.
  On pi the tick cannot see subagents, so a lane result counts only once you
  log it.
- When an error repeats, give it a short stable `error` signature. The same
  signature twice in a row parks the item.

## Permissions

These rules say what you may decide to do. They are not approvals. pi has no
permission prompts, but other extensions open dialogs that wait for a person,
for example a safety confirmation for a destructive command. Nobody is there to
answer one: in the terminal it waits, and a session without dialogs usually
refuses the call. The plugin logs each dialog that opens as a blocker. Before a
call that you expect to need an approval, log a blocker, park the item and move
on. Do not retry a refused call in another form to get around the check.

In an armed pi run, before you spawn a reviewer for a round, call
`autopilot_export_review({ pr, base, head })` with the PR number and the
revisions under review, and call it again after each new head. The tool runs
git itself and writes, under the run's `review/<head>/<manifestHash>/`:
`round.diff` (the `base...head` diff), `diffstat.txt`, `files/<path>` (each
changed file at head) and `manifest.json` (the SHA-256 of every file). It
returns `dir` and `manifestHash`; the plugin keeps the hash by `pr@head`.
Put both in the reviewer's prompt: "Review the export at `<dir>` (manifest hash
`<manifestHash>`). Read `manifest.json` first and start your verdict with that
hash line. Do not run git." A verdict that quotes a different hash, or none,
does not count: export again and re-run the review. If the tool refuses (a cap,
a bad revision), narrow the range or log a blocker. Any session that may edit
can write to the export directory, so only the manifest hash vouches for it.

Allowed by default:

- commits on branches and worktrees, and pushes of feature branches
- opening PRs and MRs
- creating beads, and closing beads you verified
- adding or bumping dependencies
- read-only AWS calls
- evals and probes that leave no resources behind

Spikes are throwaway AWS resources. Tag each one `autopilot-run=<run id>` and
give it a TTL. Before you create a spike, create a teardown child bead that
blocks its parent. Close that bead only with evidence: a tag query that returns
0 resources. Sweep the tag before you stop. A leftover resource is a blocker,
and the run cannot stop as a success while one remains.

Never do: a force push, a mirror push, or a push to the default branch.

Commands that discard work (`git reset --hard`, `git clean -f`, `git branch -D`,
`git switch --discard-changes`, deleting a remote branch, `git stash drop`,
`rm -r`, `bd delete`) are irreversible. Run one only in a `--full` run.
Otherwise, log it as a blocker and park the item.

A merge needs `--allow merge`, green checks and an approval of the exact head
SHA. The approval is one of these:

- A GitHub review in state `APPROVED` from an account other than the PR author.
- A PR comment by the PR author with the first line `VERDICT: APPROVE <sha>`.

When the PR author's account is the only account, do these steps:

1. Review the head with a code reviewer on another model family: the
   `code-reviewer` agent on standalone pi, `spawn_run` under Kiro Crew.
2. Fix what it finds.
3. Review the new head again.
4. Post the verdict for the head that it approved:
   `gh pr comment <pr> --body "VERDICT: APPROVE <sha>"`.

In an armed pi run, merge only through `autopilot_merge({ pr, sha, method })` with the SHA the
reviewer approved. Never run `gh pr merge` in a shell. Without `--allow merge`
the plugin refuses the merge and logs a blocker.

Pass the merge method that the repository documents in AGENTS.md, CONTRIBUTING
or the README: `squash`, `rebase` or `merge`. Never guess. `autopilot_merge`
returns a refusal in these cases:

- The repository does not allow the method.
- The head moved, or the approval is for another SHA. Re-review the new head.
- A required check is not green, the tool cannot read branch protection or
  rulesets, or the base branch uses a merge queue. Log a blocker and park the item.

A base branch with a merge queue lands through `delivery_land` instead. Pass
`expectHeadSha`, and set `requireApproval` and `requireGreenChecks` to true. The
run lets it merge without a dialog only when the user typed `--allow merge` on
the `/autopilot` command line in this terminal. A grant given only in the setup
answers, or a resumed run, does not cover it. Any other land is refused and
logged; park that item.

A budget change through `autopilot_status` drops that merge grant. Only the
user's own `/autopilot --for <duration>` in the terminal keeps it.

When the tool says merged, report the merge. The
tool re-reads the PR to confirm the merge. A deployment (stack create, update or delete) needs
`--allow deploy`.

## Lanes

- On standalone pi, lanes are pi-subagents children: start each with the
  `subagent` tool. Under Kiro Crew, lanes are work-ledger items bound to
  worker sessions (see "Under Kiro Crew"). The
  number of write lanes is the count chosen at setup, with no upper limit.
  Read-only agents take no lane. These agents are read-only:
  - `explore` and `researcher`
  - the reviewers
  - `debug`
- Each writer gets its own Worktrunk worktree. Each lane claims its own bead.
  The lead leaves bead claims to the lanes.
- The tick sees no subagents on pi: the ping shows `0/<lanes> lanes`, and it
  names no stalled lane. Track your lanes yourself. Nudge a lane that has been
  silent for 12 minutes, restart it once with journal context if it stays
  silent, then park its item.

## Ticks

Every 4 minutes, while this session is idle, the plugin runs the tick and sends
a prompt with a ping like:

`♥ 14:32 · 0/4 lanes · ready 4 · blocked 2 (+1 unblocked) · parked 1 · 1h12m left`

Post the ping line verbatim and act on its actions due. Keep a tick that has no
actions to that one line. The tick runs inside this pi process: print mode
(`pi -p`) ends with its prompt and gets no ticks.

## Stopping

The run stops when any of these happens:

- the scope is finished
- the budget or the clock deadline is reached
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

- After compaction, the plugin queues a notice with a fresh status. Reload this
  skill and continue.
- `/autopilot resume [run-id]` arms a run again in this session from its latest
  state file and restarts the tick here. Ticks bound to the old session no
  longer count.
- If a stop reports `phase: "stopping"`, the summary or the handoff bead did not
  land. The next tick retries; call `autopilot_status` with `action: "stop"` to
  retry now. The run is stopped only when both exist. After three failures in a
  row with the same error, the ticks end with an "Autopilot stop failed" prompt.
  The run stays `stopping`: fix the cause, then call `action: "stop"` yourself.
- `/autopilot review [run-id]`, in any session, loads the summary and asks one
  question per needs-input item.

The run directory is `$(git rev-parse --git-common-dir)/opencode-scratch/autopilot/<run-id>/`.
It holds `journal.jsonl`, the state files `state.<N>.json` (the highest number
is the state; `state.json` links to it for reading by hand) and `summary.md`.
The `autopilot/latest` link points to the newest run.

When a call here fails unexpectedly, read [references/pitfalls.md](references/pitfalls.md).
