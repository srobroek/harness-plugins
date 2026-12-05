# subagent-worktree

Runs opted-in subagents in their own git worktree, then merges their branch back with
[Worktrunk](https://github.com/max-sixty/worktrunk) (`wt merge`).

## Install

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/subagent-worktree/opencode'
```

Needs `git` 2.45 or newer. Merging needs `wt` on `PATH`. Worktrees come from OpenCode's active worktree strategy:
the `wt` strategy when the [worktrunk](../worktrunk) plugin is loaded, OpenCode's Git strategy otherwise.

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `agents` | `["coder", "implementer", "implementer-high", "ui-implementer", "general"]` | Agents (id or name) whose subagent calls get a worktree. |
| `base` | `"HEAD"` | Ref the worktree starts from, resolved in the caller's checkout. |

| `gates` | `true` | Register the `experimental.idle` gates (see Cleanup layers). The hook is experimental; if the host lacks it the plugin runs without gates. |
| `emptyGraceMinutes` | `30` | The idle pass and the gate remove an empty lane only after its child and parent stayed idle this long. An end of the child's execution removes it at once. |
| `releaseIdleMinutes` | `30` | A release frees an idle writer's lane only after its last run ended this long ago. A release by hand interrupts a running writer only after it showed no activity this long. |

```jsonc
{ "plugins": [{ "package": "...", "options": { "agents": ["implementer"], "base": "HEAD" } }] }
```

## Git safety

Every automatic `git`, `wt` and `gh` command gets hardening through its environment
(`plugins/lib/src/safe-git.ts`), so git does not run commands that the repository's *versioned* files select
(CWE-78): filters, textconv and merge drivers selected by `.gitattributes`, `core.fsmonitor`, hooks, signing
(`commit.gpgSign`, `gpg.ssh.defaultKeyCommand`), signature verifiers, `diff.external`, `core.sshCommand`,
`credential.helper` and partial-clone lazy fetches (`GIT_NO_LAZY_FETCH=1`) are off. `wt merge` runs with
`--no-hooks`, so the project hooks in a committed `.config/wt.toml` do not run and nothing needs approving.
The merge `target` must be a valid branch name, checked before any git call.

This needs git 2.45 or newer. With an older or unreadable git every command fails with
"subagent-worktree needs git 2.45+ for safe automatic merges", and a spawn of an isolated writer is refused:
it never starts in the caller's checkout and nothing runs unhardened. Upgrade git to restore isolation.

**Trust assumption.** Automatic git trusts each repository's local `.git/config` and worktree configs,
including conditional `includeIf` sections. Do not run lanes in repositories whose local config you do not control.

## How it works

### Where a subagent starts

The plugin adds an optional `worktree` argument to the built-in `subagent` tool: the path (or a
path inside it), the branch, or the directory name of an existing worktree of the caller's
repository, as `git worktree list` reports it. Unknown worktrees are refused on new spawns.
Omit the argument for the default behavior. On resumes (`sessionID`), `worktree` is ignored:
the session keeps its directory and the result explains that the argument was ignored.
The argument is removed before the built-in tool runs.

| Caller passes | Read-only or not opted-in agent | Opted-in writer |
| --- | --- | --- |
| `worktree` | a child session moved into that worktree before it starts | a fresh worktree branched from that worktree's `HEAD`, merged back into its branch |
| `worktree: false` | the caller's directory | the caller's directory, without a lane |
| nothing, clean tracked files | the caller's directory | a fresh worktree branched from the caller's checkout |
| nothing, uncommitted tracked changes | the caller's directory | the caller's directory, without a lane; the result explains why |
| `sessionID` with `worktree` | the resumed session's directory; `worktree` is ignored | the resumed session's directory; `worktree` is ignored |

Child sessions start in the parent session's location, so a parent that already runs in a worktree
(for example after `session_move`) passes it on without `worktree`. A child moved into a worktree
gets a prompt line naming it, and its reads and commands there are inside its own directory, so
they do not ask for `external_directory`. With `worktree`, a writer branches from that worktree's
`HEAD` even when `base` names another ref. Naming the worktree the caller is already in changes
nothing. A writer that is not isolated (for example, one a child session spawns) runs in the named
worktree like a read-only agent.

Automatic lanes contain committed files, not the caller's uncommitted edits. When the caller's
checkout has staged or unstaged changes to tracked files, automatic writers run in place.
Untracked files alone do not skip isolation. Passing a worktree path or branch forces a lane
for an otherwise eligible writer, even if the caller's checkout is dirty; those edits are not copied.

### One writer per worktree

When a call names a worktree with `worktree` and another writer child runs there, the plugin
refuses a writer that it does not isolate. The refusal names the running session.
Send that session a follow-up (pass its `sessionID`), or stop it. A writer spawn reserves the
worktree until its child starts, so the plugin refuses a second spawn at the same moment. The guard
has three limits:

1. It coordinates spawns within one OpenCode server only. The reservation lives in the plugin's
   memory. The plugin does not coordinate spawns from separate server instances, or writers that
   start outside the `subagent` tool. Keep one orchestrator per worktree.
2. A session lookup that fails or takes longer than 2 seconds does not refuse. The spawn goes
   ahead, and its result warns that no live writer check ran.
3. It checks only writers that a call sends into a worktree named by `worktree`. It does not check
   a writer that runs in the caller's directory without `worktree`. An isolated writer gets a fresh
   worktree.

A writer whose server died during a run still looks running until it runs again. It blocks its
worktree and keeps its lane. A writer that went idle, or whose session you archived or deleted,
does not block a new writer, but it keeps its lane. A release frees the lane and the worktree's
claim for the next writer. It never removes the worktree: only a landed lane is removed.

A release happens in two ways:

- On spawn. When a call moves a new writer into the worktree, or starts one in the worktree the
  caller already sits in, the plugin releases the old writer's
  lane on its own when the rules below allow it for a spawn. Otherwise the old lane stays, and the
  spawn result says why.
- By hand. Call `subagent_worktree_merge` with `method: "release"`, the old writer's `sessionID`
  and a `reason`. A writer that still runs and shows no activity (`time.updated`) for
  `releaseIdleMinutes` is interrupted through the host first. The release goes ahead only when the
  host then reports it idle.

The release needs all of these:

- The host's session state shows that the writer stopped. Elapsed time alone never proves it.
  - Its session is deleted, or not found after a restart.
  - Its session is idle, and its last run ended at least `releaseIdleMinutes` ago. This holds for a
    run that was interrupted (`outcome: "interrupted"`) too. A session that
    never finished a run is not released: its spawn may not have started yet.
  - Its session is archived and not running. A release by hand needs no wait; a spawn waits
    `releaseIdleMinutes`, as for an idle session.
  - By hand only: the release interrupted it, and the host reports it idle.
  - No `subagent` call that resumes it is pending. A resume stays pending from its admission until
    the host answers that exact `subagent` call.
  - No tool call of the writer is in flight. A call stays in flight until the host reports that
    exact call ended (`execute.after`), or until its OpenCode process exits. When OpenCode
    interrupts a tool, it settles the session idle at once. It does not wait for the tool, and it
    skips `execute.after`, so a tool that ignores the stop may still write. The plugin therefore
    keeps such a call in flight, and the writer keeps its lane, until that OpenCode process exits.
    This is fail-closed.

  A running writer is never released on spawn. By hand, it is released only through the interrupt.
  A shell or background job that the writer started may outlive its run. The plugin refuses every
  later tool call of a released writer. It cannot stop a process that detached, or a run in another
  OpenCode server, so close any terminal the writer opened.
- The caller spawned the writer, or is an ancestor of the session that spawned it.
- No hold is recorded on the worktree for running work.
- The worktree has no uncommitted or untracked changes.
- The branch has an upstream that has every commit (`git rev-list --count @{upstream}..HEAD` is 0).
- No other release of the writer has written its record. The plugin reads the record again under
  the lock.

A release is fenced against the writer running again, from a `subagent` call or from a person
resuming its session. No part of the fence expires with time:

- Before it reads the writer's session state, the release writes a marker under
  `releasing/<sessionID>` and reads it back. The marker holds a token and its holder: the machine,
  the process ID, the process's start time and the plugin instance.
- Each tool call of the writer, and each `subagent` call that resumes it, first registers itself
  under `inflight/<sessionID>/`. Its key holds the calling session, its message, the provider's
  call ID and a token of its own. A provider reuses call IDs across sessions, so only the end of
  that exact call removes its registration. The call then reads the marker and the record.
- The release writes its record only when it still owns the marker and finds no pending
  registered call. It removes the marker afterwards, even when it is refused. When the record
  write fails, the plugin keeps the marker until a read shows whether the record exists.

So each side sees the other:

- A call that registered before the marker was written shows up when the release looks for calls
  in flight, and the release is refused.
- A call that finds the marker waits up to 5 seconds for the release to end. When the release
  lands, the plugin refuses the call. When the release is refused, the call goes ahead. A marker
  that stays longer refuses the call, however old it is.
- A `subagent` resume reads the record again under the worktree's lock, so a release that took the
  lock first wins.
- When plugin storage does not keep the marker, the release cannot fence the writer and is
  refused.

A release or a call whose process died leaves its marker or registration behind. On this machine,
the plugin stops counting a registration once its holder's process is gone. It compares the
process ID and the process's start time, so a reused process ID does not keep the registration.
A marker stays, and the writer stays fenced.

To recover, the writer's parent (or one of its ancestors) calls `subagent_worktree_merge` with
`method: "release"`, the writer's `sessionID` and `forceClearMarker: true`. The call clears the
marker and the registrations only when no holder may still act:

- It refuses while a holder process on this machine is alive, whatever the host's session state.
  Stop that process first.
- It refuses while a holder runs on another machine.
- It releases nothing, so call `method: "release"` again afterwards.

The release runs under the worktree's lock and writes a record under `release/<sessionID>` in
plugin storage. The record names the worktree, the caller and `HEAD`, with the reason and the time.
After a release:

- The plugin refuses every `subagent` call that resumes the released writer, and every tool call
  of the released writer's session.
- When the released writer owned a lane for that worktree, the next writer that a call moves into
  the worktree takes over the lane. The plugin rewrites the same lane record in one storage write:
  the new child, its parent and `handedOver`. The lane's claim names the new child. The plugin
  drops any later write of the old lane or its claim.
- The handover writes only while the lane still names the released writer. A second server that
  tries to hand the same worktree over finds the new writer and refuses, so one writer wins.
- The record notes the new writer as `to`, for the audit trail only.
- Before the new writer takes over, the plugin checks again that the worktree is clean, pushed and
  at the `HEAD` the release recorded. If anything changed, the spawn fails, the old lane stays and
  the release is voided, so you can check the worktree and release again.
- A restart during a handover needs no repair. Before the write the released lane is unchanged and
  the next spawn takes it over. After the write the worktree has one lane, the new writer's. When the
  write fails, the spawn fails, the released lane gets its claim back, and the next spawn tries again.
- A new writer whose call failed after the takeover holds the lane like any writer. Release it to
  hand the worktree on.

### Writers

`execute.before` on the `subagent` tool. It skips the call when it continues a session (`sessionID`
is set), the agent is not opted in, unknown or primary, the agent is read-only (its last permission
rule matching `edit` on `*` denies it), the caller is itself a child session, or the caller's
directory is not a git work tree. It also skips automatic isolation for `worktree: false` or a
single explicit working-directory directive pointing outside the caller's checkout (including
`~/` paths). Incidental file paths and ambiguous multi-repository briefs do not disable isolation;
an explicit worktree path or branch takes precedence. A repository with no commit yet (fresh `git init`) has no HEAD to branch from, so the subagent runs
in place and the result carries a short note; other failures to resolve the base still fail the call.
Otherwise it:

1. asserts the `subagent` permission for the agent;
2. creates a worktree with `ctx.worktree.create` named `subagent-<description>-<random>`, starting
   at the `base` commit (or the named worktree's `HEAD`). On a detached checkout (Git strategy) it
   creates a branch with that name;
3. creates the child session the way the built-in tool does (parent, title, agent, model), moves it
   into the worktree, and stores the lane in plugin storage;
4. sets `sessionID` on the call and prepends a short worktree notice to the prompt, so the built-in
   tool runs the child there.

`execute.after` on `subagent` appends a `<subagent-worktree>` block to the result with the branch,
base, target, commit count, a diff command and how to merge. The plugin keeps the lane of a child
that still exists, so the lane of an idle child stays until the host deletes or archives that
session (see Cleanup layers). Before it removes an empty lane, it moves the child back to the
parent's directory. Continuing such a child later without `worktree` gives it a fresh worktree.
Background runs stay until you merge them. A lane with no commits but uncommitted changes gets a warning: its work
exists only in the worktree, so continue the subagent and ask it to commit.

Each lane is stored as `lane/<childSessionID>`, because the child runs in the worktree's own
plugin instance.

## `subagent_worktree_merge`

| Input | Effect |
| --- | --- |
| `sessionID` | The child session from the subagent result. Not needed for `list`. |
| `method: "wt-merge"` | Runs `wt -C <worktree> merge <target> --no-squash --no-ff --no-remove --no-hooks`, then removes the checkout through the removal path (see below). |
| `method: "none"` | Reports the lane status only. |
| `method: "list"` | Reports every active lane in the caller's project. |
| `method: "release"` | Frees the lane of a stopped writer, so the parent can spawn a new writer into its worktree (see One writer per worktree). With `forceClearMarker: true` it only clears the fence that a dead process left for the writer. |
| `method: "unfence"` | Clears the fence of your lane (moving its child back failed) after you checked it. Refused while the child runs, or when the lane now names another writer. |
| `target` | Branch to merge into. Defaults to the branch the caller was on. |

For `wt-merge` and `none` the tool asserts the `subagent_worktree_merge` permission for the lane
branch. Only the session that spawned the subagent can merge. The merge is refused when:

- the worktree has uncommitted changes. A lane with 0 commits and a dirty tree is called out:
  continue the subagent and ask it to commit;
- the branch has no commits;
- the checkout that has `target` checked out has uncommitted or untracked changes to any file the
  lane changes (`git diff --name-only <target>...HEAD`). The refusal lists the files. A target that
  is not checked out anywhere has no local changes.

`wt merge` keeps the checkout (`--no-remove`), and the child stays in it. After a successful merge the
plugin removes the checkout through the same removal path as every other trigger (see Lane
removal), with the merge target as the proof: HEAD must be an ancestor of `target`. Then the lane is
retired as `merged`. When the path keeps the lane (the child is running or was resumed, the tree
changed), the merge commit still lands on the target. The checkout and the lane stay, and the result
says why. On a conflict or other failure the worktree is kept and the `wt` output is returned.

When `refs/heads/<target>` contains HEAD after the merge, the lane records both (`mergedInto`). A
later trigger can then remove the lane as merged once the child has ended (see Lane removal).

`list` asserts the `subagent_worktree_merge` permission with resource `list` before reading any
lane or session data. It reads every stored lane in the caller's project and reports the branch, worktree path,
commits ahead, uncommitted changes, and whether the child and parent sessions still exist. Each
session lookup has a 2 second limit and reports `unknown` when it runs out. Lanes whose child or
parent session is gone, or whose worktree git cannot read, are flagged as orphans. `list` only
repairs missing worktrees by moving their child sessions back to the parent's directory and
marking the lanes removed, and reports these repairs. It does not delete any worktree.

## Cleanup layers

Agent worktrees pile up when work lands or an agent dies. Five layers keep them in step, each
covering what the others cannot see. Every lane removal, the sweep's included, goes through one
path (see Lane removal). Every removal is a
non-force `worktree.remove` followed by a refresh, and the plugin never deletes a remote branch.

### Lane removal

These triggers start a lane's removal:

- the child's execution succeeded, failed, or was interrupted. An interruption with reason
  `shutdown` is not an end, because the host resumes the turn;
- the child session was archived or deleted;
- `delivery_land` or `delivery_cleanup` removed the worktree. Only the session move and the
  retirement below are left to do;
- `subagent_worktree_merge` merged the lane;
- a foreground `subagent` call returned and its lane is empty;
- the rules of the parent's idle pass or the idle gate select it (see below).

The removal runs under the worktree's on-disk lock, which delivery and every resume also take, and
reads everything fresh. The lane is kept unless all of these hold:

1. **Not running.** No shutdown resume is pending. No execution of the child started after the end
   event. No `subagent` call resumed the child after the end event or since the removal was
   planned. No background job is recorded for the lane. The child's own status is not running or
   unknown; every trigger reads it again under the lock.
2. **Not denied.** Delivery's landing records for the worktree do not block it.
3. **Clean.** No uncommitted or untracked change (ignored files are fine), no merge, rebase,
   cherry-pick, revert or bisect in progress, no stash on its branch. `delivery_cleanup` applies
   the same check.
4. **Proven.** HEAD is one of these commits. Proofs are keyed by commit, never by branch name.
   - the commit the lane started from (an empty lane);
   - an ancestor of the merge target;
   - the head a `subagent_worktree_merge` into a local target recorded, while it is still HEAD and
     `refs/heads/<target>` still contains it;
   - an ancestor of `origin/main` that was not already in `main` when the lane was created;
   - a PR head that `delivery_land` recorded for the worktree.

   A pull request that is merged on the forge, or a branch `wt list` calls integrated, proves
   nothing: a squash-merged lane whose tip `origin/main` does not contain is kept.

Then the lane is recorded as `removing`, and liveness and the tree are read once more. HEAD must
still be the proven commit and the tree must still be clean. A merged proof is proven again too: the
merge target must still contain HEAD, before and after the liveness checks. A start that
finishes a removal a crash left half done proves it again as well; if the target no longer contains
HEAD, the lane goes back to active. Then the worktree is removed. The local
branch is deleted only when the worktree was on it and it still points at the proven commit
(`git update-ref -d refs/heads/<branch> <oid>`), so a ref that moved is left alone. The lane's
sessions move home, and the lane is retired as `removed`, `merged` or `landed`. A refusal at any
step leaves the lane as it was.

The lane's sessions are the child and every session below it, found by parent ID, never by a
project-wide listing. A session below the child moves only when it sits in the lane's worktree, so a
nested lane's child stays in its own worktree. A session whose location cannot be read stays pending.
So does one that may be running: a running session, a pending shutdown resume, or an execution start
seen after the removal was triggered (for the startup pass, after the plugin loaded). The child also
stays while a resume of it was admitted and has not settled. When the worktree was already gone, only
the child's own evidence settles a resume: an archive after the resume, or an execution that started
after it and then went idle. A time in the resume's own millisecond settles nothing. Every session
stays while running work is held on the worktree. A running session is never moved.
They move to the parent's checkout, or to the repository's canonical checkout
when that is gone. The host moves a session whose directory is gone, so the move comes after the
removal. A failed move or an incomplete listing leaves the lane in `removing` with the sessions
still to move. The next trigger for the lane finishes the moves; so do the idle gate, a landing, the
sweep, `list` and the next plugin start. Until then a resume of its child is refused.

A dirty or unmerged lane is kept. When its child was archived or deleted, the parent is told once
per state. The `worktree` argument can move a new child into an existing worktree. That move takes
the same lock, so it waits for a removal in flight. It is refused when the worktree is gone or being
removed.

The idle gate counts every `background` job (shell, image, subagent) of the child or a descendant
of it, and every shell that names the lane directory. It also reads the child's own status. An
unknown status, or an ownership lookup that fails or spans unread pages, keeps the worktree. The
parent's idle pass and the idle gate remove a landed lane when all of these hold:

- the child is not running;
- the parent is idle.

They remove an empty lane (no commits, clean) after the child and parent stay idle for
`emptyGraceMinutes`.

| Layer | Covers | Does not cover |
| --- | --- | --- |
| 1. `delivery` `autoCleanup` | `delivery_land` runs `delivery_cleanup` itself, and retries it when a turn ends, for worktrees nothing owns. A lane's worktree is never removed by delivery: this plugin owns it (see Claims below), delivery reports `cleanup.deferred` and records the landing. | A lane landed by hand, or any other tool. |
| 2. Lane sync on a landing | An `execute.after` hook on `delivery_land` and `delivery_cleanup`: when the result shows the worktree removed (or its path gone), the lane is retired as `landed` and the worktree list is refreshed. `list` stops showing it. Results are read defensively (object, JSON or prose), and nothing happens when `delivery` is not installed. | Lanes whose worktree is still there. |
| 3. Execution events | `session.execution.failed`, `.interrupted`, `.succeeded`, `session.idle`, `session.archived` and `session.deleted` for a lane child or the parent of lanes. One debounced pass (about 2 s) per session; `succeeded` and `idle` for one execution are one pass. It records how a child ended, tells the parent once when a failed or interrupted child left work, and starts the removal when the child's execution or session ended. | A hard crash or a restart: the server emits nothing. The next plugin start finishes every removal left in `removing`. |
| 4. Idle gates | `experimental.idle`. A child idle with uncommitted changes gets one nudge per dirty state. A lead with finished lanes gets one message: landed and clean lanes are removed, an unresolved lane (commits, not landed, no open PR) is named once, a landed-but-dirty lane is reported once. Nothing is sent while one of its children runs, and at most one message per session every 15 s, because a message admitted in the hook fires the hook again. `subagent_worktree_merge` method `keep` (with `reason`) silences a lane until its state changes. | An interrupt or a failure: the hook does not fire for them. |
| 5. Sweep | Lanes no event or gate reached: a crash, a restart, a lane whose lead never went idle. `subagent_worktree_sweep` checks each active lane whose subagent session is deleted or archived the way `finalize` does, and in `prune` mode removes the removable ones through `finalize`. Landed means an ancestor of `origin/main` (for the lane's own work) or a head delivery recorded; merged means the head a merge into a local target recorded, while it is still HEAD and that branch still contains it; a pull request, merged or not, proves nothing. A lane with uncommitted, unmerged or denied work is reported as needing a person. | A squash-merged lane the forge merged but `origin/main` does not contain, and worktrees that are not lanes: delete them yourself. |

The sweep tool is on demand: it reports by default (`mode: "report"`), and removes only when called
with `mode: "prune"`. The last plan is stored under `sweep/last`.

Two kinds of lane are never removed by the sweep and are reported as needing a person:

- A fenced lane. The entry gives the fence reason. After you check the lane, clear the fence with
  `subagent_worktree_merge` `method: "unfence"`; the lane then follows the normal rules.
- A clean lane that is landed or empty whose child session has been idle for more than 7 days.
  The entry carries `idleSince` and the advice to release the child, or to archive or delete it.

### Coordination on disk

Plugins load once per location: the parent's checkout and each lane's worktree run their own
instance, so in-memory locks, generations and holds would coordinate nothing between them. All of it
lives under `<git-common-dir>/opencode/`, shared by every instance of the repository:

- `locks/<sha1 of the directory>.lock`: one lock per worktree, using the protocol the Beads embedded
  write lock ships (`plugins/beads/opencode/src/bd-embedded-write-lock.ts`), reproduced in
  `plugins/lib/src/lease-lock.ts` because it is entangled with Beads' store resolution and writer
  registry there. A hold is an `O_EXCL`-created file with a token and a lease renewed on a heartbeat;
  a holder on this host whose pid is gone, or whose lease nobody renewed, is taken over under a steal
  lock that is held only synchronously. Release is by token under the steal lock, so a stalled owner
  cannot remove its successor's hold. Every removal, every resume and every write to coordination
  state (holds, claims, landing records, denials) takes it, so readers and writers are serialised;
  it is re-entrant inside a removal's own critical section. `delivery` takes this same lock.
- the lane's claim carries the resume `generation` and `resumedAt`. A resume takes the lock, bumps
  the generation and stamps the time. A lane removal reads `resumedAt` from disk under the lock and
  keeps the lane when the child was resumed at or after the moment the removal was decided: the
  accepted end event for an end-event removal, or the start of planning for the parent's idle pass,
  the idle gate, a foreground return and a merge. A resume before that moment does not keep it; the
  child's status is read again instead.
- `holds/<sha1 of the directory>/<sha1 of the session>.json`: the background jobs a session has
  running for the lane (its own, a descendant's, or a shell naming the lane directory). Every idle
  gate, child or parent, writes its own entry and clears it when it sees none; every remover reads
  all entries under the lock and a live entry blocks the removal. Entries older than 24 hours (a
  crashed host) are ignored; an entry that cannot be read blocks, and so does a coordination store
  that cannot be written (running work could not have been recorded). A coordination error in a
  hook means a deferred outcome, logged; nothing is removed and nothing is thrown.
- `holds/<sha1 of the directory>/<sha1 of the session>.pending.json`: the same jobs, written before
  the gate waits for the lock (`recordHold`). A remover can hold the lock through a tree scan and a
  removal for longer than that wait. A gate whose write times out leaves this entry, and every
  remover reads it as a hold. The session's next write that takes the lock replaces it. A refusal
  caused by this entry says "recorded before its lock was taken". It gives the entry's age, when
  it is ignored, and its file. Delete the named file only after that session's listed jobs have
  finished and that session has ended. Until then, wait for its next turn or for the time given.

### Sessions and removed worktrees

OpenCode resolves a session's location for every request that touches the session, so a session
left pointing at a removed directory fails with `Location not found` (in the TUI, on a wake or
drain, on `session.get`). A lane removal moves the lane's own sessions home after the worktree is
gone (see Lane removal). `finalize` lists the lane child's descendants by parent ID, under the lock and
before its host removal, and:

- refuses if one of them that sits in the worktree is running, cannot be read, or the listing may be
  incomplete;
- after the removal, moves the child and those descendants to the parent's checkout (else the
  repository's canonical one); a move that fails leaves the lane in `removing`, and a later pass
  retries just the moves.

It does not list every session of the project and moves no other session before the removal.

`delivery` also moves the sessions of a lane it removes, after the removal.

When the plugin starts, it finishes every lane left in `removing` (after a crash or a failed move).
It uses the same removal path and runs in the background. An execution start of the lane's child
keeps the lane when the plugin sees it after it loaded, even before the removal takes the lock.

When a session's execution fails with `Location not found`, the plugin looks for the lane that owns
the session: the session itself, or its nearest ancestor, is the lane's child. The error alone moves
nothing. The lane's worktree must also be gone from disk. Then:

- An active or `removing` lane goes through the removal path. It moves the child and every session
  below it home, and retires the lane.
- In a retired lane, the failed session moves home under the lane's lock. The plugin moves it only
  when it still sits in the removed worktree and is not the lane's child: a resume gives the child a
  fresh worktree.

The plugin does not touch sessions that belong to no lane.

### Claims: one remover per worktree

Every active lane has a claim file under the repository's git common directory,
`<common>/opencode/lane-claims/<sha1 of the canonical directory>.json` with
`{ directory, branch, sessionID, parentID, createdAt }`. It is written when the lane is created
(a lane whose claim cannot be written is not created), restored by any later pass that finds it
missing, and deleted when the lane is retired. The common directory is shared by every worktree of
the repository and readable without importing this plugin, which is why `delivery` (a separate
bundle with its own copy of the shared library) can tell a lane from an ordinary worktree: while a
claim exists, or cannot be read, delivery never removes the worktree.

`delivery` writes `<common>/opencode/landings/<receiptId>.json` for a landing it did not finish:
the landed head, the landing session, and a denial if the inline cleanup (or an explicit
`delivery_cleanup`) was refused. Before it acts on a lane, and again under the lane's lock right
before removing, this plugin reads those records. A denial blocks removal until an explicit,
authorized `delivery_cleanup` clears it; a recorded head counts as the landed proof only while it
is still the tip; records that cannot be read block removal. At removal time it also re-reads the
child's and the parent's status, and honours any hold the idle gate set for a job still running.

### `subagent_worktree_sweep`

`{ mode?: "report" | "prune" }` runs only when called. It returns one line per active lane of the
project: `would remove` (report) or `removed` (prune), or `keep`, with the reason. `report` (the
default) changes nothing. `prune` removes through `finalize`, never forced, and finishes removals a
crash left half done.

### Messages to sessions

Notices are `session.synthetic` messages sent without `resume: false`. The plugin API documents that
`resume: false` notices wait for the next wake, so these are expected to wake an idle session (not
exercised against a live host here). The parent notice reads
`Subagent <child> (<description>) failed|was interrupted: <reason>. Its lane <branch> at <dir> has
<n> commits ahead, uncommitted changes: yes|no. Resume it with subagent sessionID <child>, merge it
with subagent_worktree_merge, or discard it.` Each notice has a key stored on the lane, so a
repeated event or idle sends nothing twice.

### Optional daily schedule

To have the sweep reported without anyone asking, create a schedule with
`POST /api/experimental/schedule`. Give it a Code Mode `if` check that calls
`subagent_worktree_sweep({ mode: "report" })` and wakes the session only when the plan contains
lanes that need a person. No plugin code is involved.

## Credits

The overlap check before merging, the uncommitted-only warning, the orphan report with bounded
session lookups and the read-only agent check are adapted from
[hueyexe/opencode-ensemble](https://github.com/hueyexe/opencode-ensemble) (MIT). See [NOTICE](NOTICE).

## Caveats

- A lane whose worktree directory was deleted outside the plugin (`rm -rf`) stays `active`. The sweep reports it as needing a person and neither retires it nor moves its sessions; the host cannot look up its child either. A removal the plugin started and did not finish is different: the lane is `removing`, and `sweep` in `prune` mode (or any trigger for the lane) finishes it.
- Only the lane's child and its descendants are protected and moved home. Any other session in the lane's worktree (a sibling that `subagent(worktree: ...)` places there, or one opened there by hand) is not checked or moved by the removal, and after it may fail with `Location not found`.
- The plugin asserts the `subagent` permission before it creates the worktree, and the built-in
  tool asserts it again. A rule that asks every time prompts twice; "always" approves both.
- A failure after the worktree exists removes the worktree and the child session.
