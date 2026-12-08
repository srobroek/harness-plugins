# delivery

Lands pull requests with proof, cleans up after them, and ships the delivery
agents and instructions for fanning work out to subagents.

Ported from the omp-plugins `delivery` plugin (1.4.3 plus the land-fetch fix).
`delivery_hygiene_report` and the `worktree-reaper` agent were not ported: use
`git worktree list` for an inventory. A receipt for a branch whose worktree still exists
means `delivery_cleanup` has not run yet (or `delivery_land` could not finish it).

## Install

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/delivery/opencode'
```

The implementer agents spawn `explore`, `operator` and `researcher`. Nested
subagents need `experimental.subagent_depth` of at least 2 in your config.

## Tools

| Tool | What it does |
| --- | --- |
| `delivery_land` | Proves a pull or merge request landed (merging it at most once) and writes one landing receipt. |
| `delivery_cleanup` | Removes the receipt's worktree and local branch after proving the landing and the bead close-out, then writes a continuation receipt. |

Both tools take JSON Schema input and declare an output schema, so Code Mode
callers get typed results. The same fields (without the full receipt) are stored
in the tool result's `metadata`. Both tools honour cancellation: an interrupt ends
the running `git`, `gh` or `glab` command. `delivery_cleanup` stops honouring it
once `git worktree remove` starts, so a removal is never left half done.

### delivery_land

Inputs: `pr`, and when needed `merge_method` (`squash` by default, `merge`,
`rebase`), `repo`, `repoPath`, `remote`, `expectHeadSha`, `worktree`, `beadId`,
`setupAutoDelete`, `requireApproval`, `requireGreenChecks`, `queueWaitSeconds`.

Requires Git 2.38 or newer: the content proof compares the landed tree with
`git merge-tree --write-tree`. An older or unreadable Git refuses before any merge is issued.

- `expectHeadSha` is required whenever the call would merge. The merge is bound to
  that head (`gh pr merge --match-head-commit`, `glab mr merge --sha`), so a push
  between the read and the merge fails at the forge.
- `worktree` is recorded for cleanup, and its HEAD must be the PR head. Without
  it, the linked worktree that has the PR's branch checked out at the PR head is
  recorded; if none does, no worktree is recorded.
- `repo` selects, among the session repository's own remotes, the one whose URL
  names `repo`; it must still match that remote.
- A pull request of another repository needs `repo` (`<owner>/<name>`) and a local
  clone of it: `repoPath` (any checkout) or a `worktree` of that repository.
  - The tool runs in that clone's checkout root, not the session directory.
  - It refuses unless one of the clone's own remotes names `repo`.
  - The bead ledger and every other check read that clone. The tool writes the receipt
    under the clone's repository key and canonical root.
  - The cleanup after such a landing uses that repository's own coordination: its lane
    claims, landing records, holds and removal lock live under its git common directory.
    `next` scopes the bead close-out commands to the clone and ends with
    `delivery_cleanup repo=<owner>/<name> repoPath=<root>`.
  - A cleanup that does not finish is retried at the turn end of the session that landed
    it. The session lists such clones in `<receipts root>/.clones/<session repo key>.json`,
    so a restart finds them. An entry is dropped once its receipts are cleaned or
    superseded and that repository's landing records are collected.
  - Name only clones you control. The tool trusts the clone like the session directory.
  - With no `repo`, or the session's own, a `worktree` must belong to the session
    repository. Any other `worktree` fails before Git runs in it.
  Local reads also run with `GIT_NO_LAZY_FETCH=1` and `log.showSignature=false`.
  The network operations are the explicit fetch of the landed commits and the check
  that the remote branch is gone. On GitHub the tool reads both branch refs (the head
  branch's absence and the base branch's tip) through the GraphQL API with your `gh`
  login. It fetches the commits over HTTPS from `https://github.com/<owner>/<repo>.git`,
  with `gh auth git-credential` as the only credential helper. The fetch runs as a
  throwaway bare repository whose only config is its own two `core` lines, and it writes
  into the session repository's object directory. No SSH runs, and no checkout, home or
  system `http.*`, `credential.*` or `url.*` setting reaches the request that carries
  your token. On GitLab both use the selected remote's own transport
  (`git ls-remote` and `git fetch`, with plain `ssh` on SSH remotes). A `worktree` that
  passes the ownership check is pinned (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`), so Git does
  not rediscover it through a `.git` marker that changes afterwards.
- `requireApproval` reads the approval from the PR. On GitHub that is an
  `APPROVED` review whose commit is the head. If reviewer and author share one
  account, it can instead be a comment by that account whose first line is
  `VERDICT: APPROVE` and whose body names the head SHA. On GitLab the approvals
  API must report `approved: true` at the head. GitLab does not tie an approval
  to a commit, so an autopilot run does not count a GitLab approval as verified.
- `requireGreenChecks` requires every check run and commit status on the head commit
  to pass (or be skipped), with at least one present. On GitHub they are read by
  commit SHA, not by PR number, so a push after the head was bound changes nothing.
  On GitLab the head pipeline must have succeeded on the head.
- A squash uses the PR title as the commit subject.
- Merge queues need a paid GitHub plan or a public repository. On a private repository
  whose plan has none, the rules read fails with `(HTTP 403)` and "Upgrade to GitHub Pro or
  make this repository public to enable this feature"; the tool then takes that as "no
  merge queue possible", lands directly through the proofs below, and records the plan gate
  in the receipt notes. Any other failed rules read, including a 403 with another message,
  still refuses.
- A GitHub base branch with a merge queue (an active `merge_queue` rule, read from
  `GET /repos/{owner}/{repo}/rules/branches/{branch}`) takes no direct merge. The tool
  checks approval and checks as above, then enqueues the reviewed head with the
  `enqueuePullRequest` mutation and `expectedHeadOid`, so GitHub refuses a head that is
  not `expectHeadSha`. It never runs a direct merge or auto-merge there. It polls the
  pull request's `mergeQueueEntry` (5 s, doubling to 60 s) for up to `queueWaitSeconds`
  (default 600, at most 3600).
  - Merged: the tool re-reads the PR, requires the same head and base, and proves the
    merge commit GitHub names (`mergeCommit`) by shape and by base containment (the
    compare API must report it in the base branch's history). The queue builds on its own
    integration branch, so the shape is judged per the queue's method (`merge_method`
    must be omitted or match it): squash is one parent, any parent (a grouped entry
    follows its predecessor); merge is two parents with the reviewed head an ancestor
    (not necessarily the second parent); rebase is ordered `git patch-id --stable`
    equivalence. Then it writes the receipt. The queue entry's `headCommit` is the
    integration commit and is never compared with the reviewed head.
  - Every queue read must be for the authorized repository, PR number and base, and the
    enqueue only follows a read whose `headRefOid` is `expectHeadSha`.
  - Still queued when the wait ends: the result is `ok: false, queued: true`, which is
    not final. Call again with the same inputs; an entry for that head is waited on and
    not enqueued twice, and a PR that has merged is proved as usual. A small
    `pending-queue-<pr>-<head>.json` record next to the receipts remembers the enqueue.
    The tool writes it before it sends the mutation, to a temporary file that it then
    links into place, so it never replaces a record another call made. GitHub may queue
    the PR even when the answer is lost (a timeout, an exit without GraphQL errors, an
    unreadable reply), so the record stays then. A resumed
    call that finds no entry refuses as removed and does not enqueue again. It clears
    the record, so the next call decides afresh. A GraphQL rejection clears the record
    at once. That decision and the enqueue run under a per-head `.lock` file, and the call
    reads the queue again once it holds the lock, so an entry another call made in the
    meantime is waited on, not taken for a removal. A call that overlaps another call's
    enqueue refuses and leaves its record alone. Each record carries a generation, and a
    call deletes a record only under the lock and only while it still carries the
    generation that call wrote or read, so an older call never deletes a newer enqueue's
    record. A queue that merged the PR before this call saw an entry also gets a record,
    written before the proof, so a retry after a failed proof still judges the queue's
    shape. No call removes another call's lock; a lock an interrupted call left is named
    in the refusal, to delete after checking the queue.
  - A record that exists but does not parse, or that names another landing, refuses.
    The tool never reads it as "never enqueued". Check the queue on GitHub, delete the
    file the refusal names, and call again.
  - A call that finds the PR already MERGED takes the queue's method from the record.
    After the receipt is written, it takes the method from that validated receipt. A
    re-proof (to record a worktree, say) then uses the queue's proof again.
  - Removed from the queue (failed checks, conflict, closed) or a changed head: refused,
    with no other merge attempted.
  - A failed rules read, or a rules response with a malformed element, refuses, because a
    direct merge into a queue branch would enqueue the PR on its own. A 404 counts as no
    rule only when the repository itself reads back. A branch without a queue rule is
    merged directly, as before.
- After the merge the tool reads the PR again and fetches the landed commits by id
  (falling back to the base branch, with three attempts over about 7 seconds). It
  then checks the commit shape for the method:
  - squash: one parent;
  - merge: two parents, with the reviewed head second;
  - rebase: ordered `git patch-id --stable` equivalence with the reviewed commits.
  The landed commit must also be in the history of the base branch tip, which the tool
  reads (through the API on GitHub, with `git ls-remote` on GitLab) and fetches by id.
  Its tree must equal the reviewed head
  merged onto its first parent, or for a rebase onto the commit the chain starts from.
  These checks run for direct merges, queue landings, resumed
  calls and already-MERGED PRs alike. An already-MERGED PR names no method, so one
  parent passes as a squash or, if that fails, as a rebase chain proved by patch id.
- The tool never writes the Beads ledger. When the receipt's `beads.ledgerActive`
  is true, `next` lists the `bd update` / `bd close` commands to run, children
  first, before `delivery_cleanup`.
- With the `autoCleanup` option (default true) and no active ledger, `delivery_land`
  then runs the same cleanup in-process with the receipt it just wrote: the same
  proofs, and a non-force removal through OpenCode's registry when it tracks the
  worktree. The result gains `cleanup: { ok, reason?, removed?, localRefDeleted? }`.
  A cleanup refusal never turns the landing into an error; `next` keeps
  `delivery_cleanup` until cleanup finishes. With an active ledger cleanup is not
  attempted (`cleanup.skipped`), because it proves the beads are closed and those
  closes come first. `autoCleanup: false` keeps the two-call flow.
  Cleanup still refuses a worktree that moved past the landed head (`worktree.HEAD`,
  `worktree.branch`) or that is not clean (changes, an operation in progress, a stash).
- **One remover per worktree.** A worktree that `subagent-worktree` created as a lane is
  claimed by a file under the git common directory
  (`<common>/opencode/lane-claims/<sha1 of the directory>.json`, which every worktree of
  the repository shares and neither plugin has to import the other to read). While a claim
  exists, or cannot be read, delivery never removes that worktree, inline or in the
  background. It writes what it knows to `<common>/opencode/landings/<receiptId>.json`
  (the landed head, the landing session, a denial) for the owner to read, and the result
  reports `cleanup: { ok: false, deferred: "owned by subagent-worktree lane" }`.
- With an active ledger inline cleanup cannot run, so delivery retries it itself for
  worktrees nothing owns: after each `session.execution.succeeded`,
  `session.execution.failed` and `session.idle` (debounced 2 s per session, plus the
  `experimental.idle` hook when the host has it) it re-runs `delivery_cleanup`'s proofs
  for this repository's receipts whose worktree is still there, at most once per receipt
  every 5 s and at most 20 receipts per pass, least recently looked at first (receipts that
  are denied or owned take no slot). Open beads make the proof refuse and the retry is
  silent; once they close, the next turn end removes the worktree. Immediately before the
  removal, after the proofs, it checks ownership again (the claim file, and every page of
  the sessions in the directory; a lookup that fails or is incomplete holds). The session
  that ran `delivery_land` gets one reminder, when it goes idle with beads still open,
  naming the beads and their close commands. The retry runs only while `autoCleanup` is
  on, and no prompt is shown for it.
- An explicit `delivery_cleanup` of a worktree a lane owns, or whose claim cannot be read,
  is authorized and re-arms any earlier denial on disk, then stops: it returns
  `{ ok: true, deferred: "owned by subagent-worktree lane; removed by its owner once finished" }`
  and removes nothing. The owner removes it when the lane is finished and landed.
- The coordination files (landing records, denials, claim checks) are written whatever
  `autoCleanup` says; the option turns off only delivery's own inline cleanup and retry.
  The last check before any removal delivery makes on its own also re-reads the landing
  records for that directory: a denial, or a record that cannot be read, blocks it.
- The idle hook also records the `background` list as holds on disk
  (`<common>/opencode/holds/…`, the same format `subagent-worktree` writes): a shell that names the
  worktree, or any job of a session working in it. The last check before a removal reads them, so
  running background work keeps the worktree. The jobs are written before the lock wait as well
  (`recordHold`, as `subagent-worktree` writes them), for every worktree before any lock is taken.
  A write whose lock wait times out behind a long removal hold therefore still blocks every
  remover until that session's next write. A refusal caused by such a pending hold says
  "recorded before its lock was taken", with its age, the time after which it is ignored, and its
  file. Delete the named file only after that session's listed jobs have finished and that
  session has ended. Until then, wait for its next turn or for the time given.
  Landing records are dropped only on positive evidence
  (their own receipt readable and cleaned or superseded); a denial is never dropped by cleanup of
  stale records, and a missing or unreadable receipt directory deletes nothing.
- The lock is the Beads embedded write lock's protocol (a leased, token-owned file with a steal
  lock), shared through `plugins/lib/src/lease-lock.ts`. Delivery's coordination writes (holds,
  landing records, denials) take it too. The last look (claims, holds, sessions, denials) runs
  inside the removal section after the final tree, ref and host reads, immediately before the
  removal call.
- Every removal delivery makes (explicit, inline, retry) runs its last step inside
  `lockedWorktreeRemoval`: the same on-disk lock `subagent-worktree` takes, then, under it and after
  every proof, a final look at claims, background holds, running sessions and denials, then the
  removal. The reads that prove the target (its identity, the PR read from inside it, a clean tree,
  a pushed tip) run first without the lock, so the lock is held only for the removal section, which
  proves them again. A refusal is read again under the same lock (`lockedWorktreeRead`), so it is
  never the sight of another remover's removal part-way: a half-deleted tree would read as dirty.
  The prompt, if any, comes before the removal section and outside the lock. If the coordination
  store cannot be written, or a hold could not be recorded, the worktree is treated as unsafe and kept.
- After the worktree is removed and its absence is proven, delivery moves the lane's own sessions
  to the repository's canonical checkout, so none is left pointing at a directory that is gone
  (`Location not found`). The lane is the session that called the tool (for the background retry,
  the session whose turn ended), plus the session of each landing record for the worktree, and
  everything below them whose location is the worktree or any directory inside it. Delivery lists
  only those sessions' children (`session.list` with `parentID`), never the whole project. It does
  this after the removal, because the host still lists and reads sessions whose directory is gone,
  so a session created while the worktree was being removed is found too. It runs even when a
  later step (branch deletion, a ref probe) cannot finish. Other sessions are not touched. A
  running session in the worktree or below it still refuses the removal (see the final look
  above). Moving never fails the cleanup: a session that could not be moved or read, or an
  incomplete listing, is listed under `skipped` in the result, with the session id and the reason.
  A session that no longer exists is dropped silently.
- **A refusal sticks.** If the inline cleanup is refused at its prompt, the landing record
  keeps `denied` and nothing retries it. A later explicit `delivery_cleanup` call that is
  authorized clears it; one that is refused records a fresh denial and leaves the old one
  in place until then.
  Limitation: the plugin API cannot ask what a permission rule for `delivery_cleanup` resolves to without prompting (the context only offers `assert`, which prompts, and the `evaluate` hook, which cannot be called), so a deny rule is recorded as a denial only when the inline cleanup's own prompt hits it, not when a rule blocks an explicit call before the tool runs.
- If the forge accepted the merge but a later step refused, the result has
  `mergeIssued: true` and no receipt. Run the tool again with the same inputs: it
  sees the PR as MERGED, merges nothing, and writes the receipt.

Supported forges: `github.com` (including `ssh.github.com`), `gitlab.com`
(`altssh.gitlab.com`) and self-hosted GitLab at `gitlab.example.com`
(`ssh.gitlab.example.com`). Any other self-hosted GitLab is refused as
`repo.forge "unknown"` unless it is named in the `gitlabHosts` option: a list of bare host
names, for example `["gitlab.example.org"]`. A listed host is GitLab on its own name and on
its `ssh.` name, and its API is addressed at the name itself. Land and cleanup read the same
list. Entries that are not bare host names are ignored, which leaves their remotes refused.

### delivery_cleanup

Inputs: `receipt`, `pr`, `branch`, `worktree`, `remote` and `repo`. Any input you pass must
match the selected receipt. Without `receipt`, the tool picks the receipt by `pr`,
`branch` or `worktree`. When two or more landings are open in one repository it also
reads the named worktree's HEAD, matching the receipt's reviewed head OID first and
its branch name second. It never falls back to the newest receipt: with no match, or
more than one, it refuses and lists each candidate's PR, branch and receipt path.
With no input at all it picks the only uncleaned landing, or refuses and lists them.

Given only `repo`, it looks at that repository's landings alone. It picks the only uncleaned
one, else the only cleaned one, so an open landing in another repository does not hide it.

A receipt or worktree of another repository fails before any Git command runs in it.
So does a `repo` of another repository: once a remote of the clone you name with
`repoPath` or `worktree` is shown to name `repo`, the tool refuses. That repository's
lane claims, holds and bead ledger can't be read from this session. Run
`delivery_cleanup` from a session in that repository instead.

Before it removes the worktree, cleanup asks the operating system which processes still use it (a
process started with `setsid` can outlive its job; `nohup` only ignores `SIGHUP` and stays in the job's process
group). A process with its working directory in the worktree, or a file open there, refuses the removal
(`worktree.busy`). Linux reads `/proc` for every thread of every process except the cleanup process itself, within 200,000 entries and 20 seconds; macOS runs
`lsof`, ignoring the cleanup process; `lsof` shows only processes the user may inspect, so another user's
processes are not seen. A probe that cannot answer, or runs past its budget, also defers the removal. Limits on Linux: the
scan reads each task's `cwd` and `fd` first and checks the owner only when a read fails unexpectedly, so a
process of another user that it can read still blocks the removal. A task of your user whose `cwd` or
`fd` read is denied (`EACCES`, as for non-dumpable `ssh-agent` and `gpg-agent`) is skipped; a readable `cwd`
outside the worktree does not rule out an open file there. Another task of the same process can still block the
removal. When the cleanup goes on, the result notes how many processes had a skipped task and no blocking task, with
at most ten pids, so such a process that uses the worktree may not be seen. A denied
`task` listing of a process of your user makes the probe unknown, and the removal refuses. Processes that only
hold a path in memory are not seen. The pi and OMP tool runs the same probe.

A `repo` also narrows the receipt in the session's own repository: it must equal the
receipt's `repo.nameWithOwner`, whether the receipt is named by `receipt`, `pr`, `branch`
or `worktree`, or found by `repo` alone. A clone with two remotes (an `upstream` for A and
an `origin` for B) therefore refuses to clean B's receipt when asked for A.

The receipt's beads are read with `bd show` run at the verified repository root, with
`BEADS_DIR`, `BEADS_DB`, `BD_DB`, `BD_SOCKET`, `BEADS_DOLT_SHARED_SERVER` and
`HARNESS_BEADS_PIN` removed from its environment. Sessions started before the upgrade keep
the old marker until restarted. A ledger the session pinned never decides whether the
target's beads are closed.

A listed worktree is also checked first: its `.git` must be a
regular file (never a symlink or FIFO, read with bounded no-follow reads) naming a
directory under this repository's `worktrees/` whose `commondir` is this repository. The values are read as Git reads them: `gitdir: `
is stripped exactly (a leading blank makes the path relative), `..` is resolved through
symlinks, and a blank-prefixed `commondir` is a relative name. Once verified, every Git
command in that worktree, and in the worktree the removal runs from, is pinned with
`GIT_DIR`, `GIT_WORK_TREE` and `GIT_COMMON_DIR`, so a marker swapped after the check
cannot redirect it. They also run with `core.fsmonitor=false`,
`core.hooksPath=/dev/null` and `--no-optional-locks`. `git worktree remove` itself
re-reads the target's marker; the re-verification just before it narrows that window
but cannot close it.

The tool refuses in these cases:

- it was called from inside the worktree it would remove;
- the worktree is not a live, listed, non-symlink linked worktree;
- the worktree's HEAD is not the receipt's reviewed head (its branch may have another
  name, or none);
- the tree is dirty, an operation is in progress, or a stash exists on the receipt's
  branch or on the branch the worktree sits on;
- the branch is ahead of its upstream;
- the PR, read from the receipt's own remote, is not MERGED at the recorded head,
  base and merge commit;
- on an active ledger, a receipt bead is not closed with `metadata.merge_sha`
  equal to the merge.

A refusal means that the call removed nothing. After the removal command runs, the call
does not refuse. It succeeds and lists what it removed (`removed`) and what it could not
finish or prove (`skipped`). Examples are a branch that Git could not delete, or a
worktree that reappeared at the path.

A removal that stops part-way reports `partlyRemoved: true` and the headline "removal
attempted, partly removed, unverified", with nothing in `removed`. Examples are a file
Git cannot delete, or a kill at the time bound. `git worktree remove` only deletes. A
failed removal counts as stopped part-way only when it left one of these signs:

- a deleted tracked file in `git status`;
- a `.git` marker that does not bind the tree to its admin directory;
- a status that cannot be read, or a missing registration;
- a command that ended with no exit status.

Such a call keeps the local branch and the landing receipt, which stays the receipt of
record. Delivery's own retry tells the session once, keeps the landing record and does
not retry it.

A failed removal without such a sign stays a refusal. A tree that changed after the last
proof is why Git refused it, for example an untracked file or an edit. The refusal then
lists the changed paths and says to save them.

Git's refusal at its clean check ("contains modified or untracked files") is a refusal
too, even when the status shows deleted files. Git makes that check before it deletes
anything, so those deletions come from another process. Git runs the removal in the C
locale, so its message is the English one. Any other message falls back to the signs above.

Every unverified or partly removed result names the path to inspect and says to save any
changes there. No result of a failed removal or branch deletion names a command that
forces a deletion. It quotes the command that ran (`git worktree remove`, `git branch -d`),
which never forces. Git runs those two calls in the C locale, and the result quotes only
the first line of its message, without the hint ("use --force to delete it",
"remove -f -f", "branch -D"). The expected outcome reads "exit 0".

A deleted file in the status may be the user's own work. The status does not list ignored
files either. So no status proves that what is left belongs to the interrupted removal.

A tree whose only changes are deleted tracked files is a removal that is running or
stopped part-way. The cause can be another process that takes no delivery lock, such as
a delivery plugin in another harness or `wt remove`. It can also be an earlier cleanup
that failed. The refusal says so, names the path to inspect and says to save any changes.

Cleanup deletes the receipt's branch ref only while it still points at the reviewed
head. It leaves a ref that is gone or points elsewhere, and it keeps the differently
named branch a worktree sits on. The result lists what it removed (`removed`) and
what it left (`skipped`).

Cleanup treats a worktree that is already gone as done, whether an earlier cleanup
finished, another remover took it during this call's checks, or someone removed
it by hand. The call succeeds with `alreadyCleaned: true`,
changes nothing and writes no receipt. If a worktree or directory has reappeared at the
recorded path since, cleanup refuses instead: it reports the path and the worktree's
HEAD, and removes nothing.

A branch with no upstream (for example, the forge deleted it on merge and a fetch
pruned it) counts as pushed. Its HEAD has already been checked against the merged
PR's `headRefOid`. The receipt records this as `proof.evidence.pushed: "pr-head"`.

Removal never forces and uses `git branch -d`, never `-D`. A worktree that
OpenCode tracks (one made by `opencode_worktree_create` or a subagent-worktree
lane) is removed through the host's `worktree.remove`, so OpenCode's registry
drops the entry; the host refuses a dirty tree and cleanup reports its reason
without falling back to git. Any other worktree is removed with
`git worktree remove`.

A registry entry goes stale only when a removal bypasses the host (a manual
`git worktree remove` or a deleted folder). `worktree.list` still returns such
entries, and the host's `remove` then fails because the directory is gone. The
plugin leaves them alone: OpenCode's `worktree.refresh` drops registry entries
whose directory no longer exists. Upstream, `remove` could drop the entry when
the directory is already gone.

## Permissions

`delivery_land` asks permission for action `delivery_land` with resource
`<owner>/<name>#<number>`. It asks after every read has passed and before the
first write. `delivery_cleanup` asks for action `delivery_cleanup` with the
worktree path, right before the removal. Your permission rules decide: an
allowed request runs without a prompt, and a deny or ask rule always wins. Set the
`confirm` option to `true` to make the plugin turn an allowed request into `ask`
in a root session; a subagent session (one with a parent) keeps its allow, because it
cannot answer, and a failed session lookup keeps the prompt. A subagent is still gated by its own `delivery_land` and
`delivery_cleanup` permission, and by `delivery_land`'s own checks: a call that
would merge must pass `expectHeadSha` naming the PR head, and it merges at most
once. Approval and green checks are required only when the call sets
`requireApproval` and `requireGreenChecks`; the `shepherd` agent always sets both.

## Receipts

Receipts are JSON files under `~/.omp/receipts/<repo-key>/<receiptId>.json`. That
is the same directory, file name, schema (`omp.receipt.landing` v1) and repository
key that the Oh My Pi delivery plugin uses, so either plugin can clean up the
other's landings. `delivery.receipt.landing` is accepted on read as well. To use a
different root, set `DELIVERY_RECEIPTS_DIR` or the `receiptsDirectory` option.
`PI_CODING_AGENT_DIR` is not read. A directory scan reads at most 1000 receipts
per repository.

### Running reports and `receiptsDirectory`

Running-work reports are written under `<root>/.running/`. The lane owner (`subagent-worktree`) cannot read the
`receiptsDirectory` option, so it looks at the root the environment names (`DELIVERY_RECEIPTS_DIR`, else
`~/.omp/receipts`, the shared anchor) and at the roots registered under `<anchor>/.roots/`. With a different
`receiptsDirectory`, Delivery registers that root before it writes a report there. If it cannot register, receipts stay
where configured and reports go to the anchor; Delivery logs it. Delivery's own removals judge the anchor, the registered
roots, its reports root and its configured root.

Limits, stated plainly:

- Upgrade Delivery and `subagent-worktree` together, and run every server against one shared anchor. Servers with
  different `DELIVERY_RECEIPTS_DIR` values do not see each other's reports.
- A Delivery that predates the registry writes reports to its override unregistered, so the lane owner cannot see them.
  Drain or restart those servers after the upgrade before relying on lane removal.
- The pi and OMP remover reads only the anchor, as before; it does not see reports under a registered override root.
- Removal is guarded by a final pinned read of HEAD and the branch and by synchronous path, marker, denial and report checks right before dispatch (the denial and unsettled-report checks are OpenCode-only; the pi and OMP remover checks the reports earlier, under the anchor lease). That narrows the window between proof and removal. It is not an atomic snapshot of Git and the filesystem: a process that does not take Delivery's locks can still change the tree in that window.

## pi and OMP

The pi package (`@srobroek/pi-delivery`, `plugins/delivery/pi`) ships these parts:

- `delivery_land` and `delivery_approve`, in `extensions/delivery-land.js`.
  `delivery_land` runs the same `landPullRequest` as the OpenCode tool, with the same
  input, output and text.
- `delivery_cleanup`, in `extensions/delivery-cleanup.js`, for an explicit call. It
  runs the same `cleanupDelivery` as the OpenCode tool, with the same input and text.
  It holds the worktree lock that every delivery remover and `subagent-worktree` take.
  Under that lock it reads the lane claim and the background-work records.
- The `delivery-git-workflow` skill.
- The `orchestrator` and `shepherd` agents for pi-subagents, in `agents/`. Their
  source is the hand-written `common/agents/<id>.pi.md`, not a translation of the
  OpenCode form. Both need `pi-subagents` to launch on standalone pi, and the
  orchestrator's web tools need `pi-web-access`. Under Kiro Crew, where
  pi-subagents' `subagent` tool is blocked, their prompts name Kiro Crew's tools
  instead: `spawn_run` for one child or several independent ones (a `model` per
  task), `workflow_run` for multi-phase work that reruns failed steps,
  `spawn_steer`, `spawn_continue` and `spawn_list` to steer, resume and list runs.
  They call `work_brief` first: a worker bound to a work item asks and updates
  the lead with `work_report`, and a `spawn_run` child returns numbered questions
  in its result and is resumed with `spawn_continue`. A bound worker hands a
  result the lead must act on with `done`, `question` or `blocked`: `progress`
  wakes no lead. Remote-host work goes through
  `session_create(crew=..., work_item=...)` from the owner's conductor only.
  - The orchestrator asks the lead for decisions through `contact_supervisor` on
    pi. Under Kiro Crew it uses `work_report` status `question` when bound to a
    work item, and otherwise numbered questions in its result.
  - Every change the orchestrator directs, a narrow delta included, needs the
    different-family reviewer's approval of the new head before `READY`.
  - The orchestrator may launch these agents: `coder`, `mechanic`, `researcher`,
    `scout`, `debug`, `code-reviewer`, `pr-reviewer` and `shepherd`.
  - The shepherd launches no children: it has no `subagent` tool on pi and calls
    no spawn tool under Kiro Crew.
  - Neither agent has `delivery_land` or `delivery_cleanup`. A subagent has no UI,
    and with `"delivery": {"confirm": false}` `delivery_land` would merge there
    unasked.
  - The shepherd checks with read-only `gh` reads that the PR is ready to land:
    - an approval at the exact head: the latest review per user from the reviews
      API, with its `commit_id` matched to the head, or, for a self-authored PR, an
      author comment `VERDICT: APPROVE` that names the head
    - every check green at the head
    - a mergeable state
    - a merge method the repository allows
  - The shepherd hands back the exact `delivery_land` inputs and the target clone,
    and the orchestrator passes them to the interactive session on a channel
    that wakes it: on pi a `contact_supervisor` progress report; under Kiro Crew,
    when bound to a work item, `work_report` status `done` (or `question` while
    other tasks remain), never `progress`, and otherwise its result.
  - The interactive lead then runs `delivery_land` itself and confirms the merge.
  - Pi's `delivery_cleanup` refuses another repository from the current session.
    So the lead then opens an interactive session rooted in the target clone and runs
    the receipt's bead close-out there. After that it calls `delivery_cleanup` with
    the exact receipt.
  - Both agents are told never to merge or clean up from the shell: no
    `gh pr merge`, `glab mr merge`, `git worktree remove` or branch deletion. This is
    a workflow guard, not a sandbox. Both agents keep `bash`, so nothing stops such a
    command except the agent following its prompt.

Both tools write and read receipts in the directory from [Receipts](#receipts):
`DELIVERY_RECEIPTS_DIR`, then `~/.omp/receipts`. Pi has no `receiptsDirectory`
option. Both tools read `gitlabHosts` from the `delivery` key of the user
`settings.json`. That file is `~/.pi/agent/settings.json`, or the one under
`PI_CODING_AGENT_DIR`.

The pi tools differ from the OpenCode tools in these ways:

- Before `delivery_land` writes to the forge, it asks the user to confirm. A write is
  a merge or `setupAutoDelete`. The dialog names the request, the head and the method.
  Only pi's terminal UI can answer it. In a session without a UI (`pi -p`), the call is
  refused and nothing is written. An RPC session, which is how pi-subagents runs a
  subagent, is refused too, because a program may answer an RPC dialog. Proof of an
  already MERGED request writes only the local receipt and asks nothing.
- `delivery_approve` approves one later merge ahead of time, for a run with no person
  at the terminal. It asks in pi's terminal UI and is refused in any other mode. The
  grant names these:
  - the forge host and the PR
  - the exact head
  - the merge method

  One `delivery_land` in the same pi process uses it instead of asking. The grant lives
  only in that process's memory, so a subagent cannot create or reuse one. It expires
  after `ttlMinutes`: 60 by default, at most 1440. A refused land that wrote nothing to
  the forge leaves the grant for a retry.
  The terminal UI is a transport, not proof of a person. A process that starts its own
  `pi` in a terminal it controls can approve there, as it could confirm a land there,
  and a child with a shell can run `gh pr merge` itself. The grant keeps a subagent
  from using the lead's approvals. It is no sandbox.
- A running autopilot run answers before the dialog, on the pi process's event bus.
  It skips the dialog only under `--allow merge`, typed by the user on the
  `/autopilot` command line in this session's terminal UI. It also needs the land
  to have read an approval and green checks for the head from the forge. A failed read
  refuses the land before delivery asks autopilot. Autopilot refuses any other land in a
  run without a dialog, and journals it as a blocker. Inside a run that answer comes
  first: `"delivery": {"confirm": false}` and a `delivery_approve` grant do not get a
  write past it. With no run armed, delivery asks the user as before, and both
  exemptions work as before.
- The bus threat model: the threat is out of process, a subagent's shell or an RPC
  client. Neither can emit or listen on the in-process bus. Every other listener on it
  is an extension the user installed. Such an extension could already run
  `gh pr merge` itself, so a spoofed reply from one escalates nothing. Delivery
  therefore builds no authority beyond the bus. It still binds each reply to its
  request with a fresh nonce. The reply echoes these values:
  - the nonce
  - the session id
  - `owner/repo#n@sha`

  A reply that does not match exactly refuses the land, and so does a second reply.
  An allow also reports the id of the run that granted it, and an allow without one
  refuses the land. Delivery has no run id of its own to compare, so it does not match
  the id.
- Same-user processes are out of scope. An agent shell that drives the terminal UI
  through Herdr pane controls runs as the user. So does a shell that writes
  autopilot's run store. Such a process can already run `gh pr merge` with the user's
  credentials. Neither the terminal UI check nor the run store is meant to stop it.
- `"delivery": {"confirm": false}` in the user `settings.json` skips the dialog, the
  grant and the refusal outside an autopilot run. With it, every such land writes
  unasked, also from a subagent.
- The OMP approval mode gates both tools as `exec`, so OMP can also ask before a call.
- No cleanup runs after a land, and nothing retries one. Call `delivery_cleanup` while
  `next` lists it.
- Pi keeps no clone registry. The tools do not see OpenCode sessions in a worktree.
- `delivery_cleanup` cleans up only the session's own repository. It refuses a `repo`
  and `repoPath` that name another clone. It also refuses a receipt or worktree of
  another repository.
- `delivery_land` can land a PR of another repository through `repoPath` or a
  `worktree` of that repository. Clean up that landing from a session in that clone.
- The `authorize` step of `delivery_cleanup` defers a lane-owned worktree and calls no
  UI. A session without a UI runs it the same way.

These parts stay OpenCode only:

- Five of the seven agents:
  - `pr-reviewer` and `researcher` already ship on pi, from `agent-reviewer` and
    `agent-researcher`. A test keeps two pi packages from shipping different agents
    of one name. So `piAgents` stays `false`: with `true`, the build would translate
    every composed agent for pi, these two included.
  - On pi, `coder` and `mechanic` fill the roles of `implementer`,
    `implementer-high` and `operator`. The pi orchestrator launches `coder` with a
    strong model and high thinking where OpenCode uses `implementer-high`.
- The `delivery-fan-out` skill and its instructions. They dispatch to `implementer`
  and `implementer-high`. They also read verdicts from `metadata.delivery`, which
  only the OpenCode plugin fills. On pi, the orchestrator's own prompt carries the
  writer caps and the review and land rules.

No harness got a port of the hygiene report (see the top of this file). The
omp-plugins `delivery` package (1.4.5) is the only implementation left.

OMP loads pi extensions unchanged. To load these tools in OMP, add the bundle paths
to `extensions:` in `~/.omp/agent/config.yml`:

- `plugins/delivery/pi/extensions/delivery-land.js`
- `plugins/delivery/pi/extensions/delivery-cleanup.js`

A file entry loads no sibling skills or agents. Only one tool of each name may load,
so disable any other one. For the omp-plugins `delivery` package, add
`extension-module:delivery-land-tool` and `extension-module:delivery-cleanup-tool` to
`disabledExtensions`. Its hygiene report stays loaded.

## Agents

The plugin registers these subagents from `agents/*.md` through
`ctx.agent.transform`, so they need no files in your project:

| Agent | Job | Model tier | Fallback model |
| --- | --- | --- | --- |
| `implementer` (steps 150) | One bead or task in its own worktree; `DONE`/`BLOCKED`/`SPLIT` | `standard` | `amazon-bedrock/global.anthropic.claude-sonnet-5-5#medium` |
| `implementer-high` (steps 200) | Root cause, concurrency, contracts, precision, design judgment | `strong` | `amazon-bedrock/global.anthropic.claude-opus-5-5#high` |
| `researcher` (steps 80) | One cited answer; no product edits (fallback copy, see below) | `standard` | `amazon-bedrock/global.anthropic.claude-sonnet-5-5#medium` |
| `pr-reviewer` (steps 80) | Read-only diff review through `gh pr view` / `gh pr diff`; `VERDICT:` first line (fallback copy, see below) | `reviewer` | `amazon-bedrock/global.anthropic.claude-opus-5-5#high` |
| `operator` (steps 30) | One exact bounded command | `cheap` | `amazon-bedrock/global.anthropic.claude-haiku-5-5` |
| `shepherd` (steps 60) | Lands one approved PR with `delivery_land` (approval and checks required), closes beads, cleans up | `standard` | `amazon-bedrock/global.anthropic.claude-sonnet-5-5#medium` |

- `researcher` belongs to the [`agent-researcher`](../agent-researcher/README.md)
  plugin. Delivery ships the same agent as a fallback, so `execution_agent_type=researcher`
  beads still have an agent without that plugin. Delivery skips its copy when
  `plugin.list` reports `srobroek.agent-researcher` or an earlier plugin already
  registered `researcher`; if delivery's copy loads first anyway, the owner replaces
  it, so either order leaves one agent. The logic is
  `@srobroek/opencode-lib/agent-fallback` and `FALLBACK_AGENTS` in `src/agents.ts`;
  `plugins/agent-researcher` tests keep the two files in sync.
- `pr-reviewer` belongs to the [`agent-reviewer`](../agent-reviewer/README.md) plugin
  the same way, and is `hidden: true`: the fan-out and git-workflow skills name it, so
  it stays out of the subagent catalog. Its prompt is composed from
  `agents.src/pr-reviewer.md` and the shared review core by `bun run build`; edit the
  source, not `agents/pr-reviewer.md`. Only this copy carries the fallback model.
- Every agent names its tier in the `x-opencode-model-role` request header. With
  the model-roles plugin installed (detected through `plugin.list`), the tier picks
  the model and the plugin sets no model of its own.
- Without model-roles, the agent uses its fallback model when it is available on
  this machine, and otherwise inherits the session's model. The fallback is marked
  in the `x-opencode-model-fallback` request header: if model-roles is installed
  but was not detected, its tier still replaces the fallback. A model you pin in
  config (`agents.<id>.model`) wins over the tier either way. Delivery keeps these
  fallbacks, unlike the other plugins' agents, so `operator` stays on a cheap model
  and the reviewer on a strong one for users without model-roles.
The Bedrock IDs in the table are examples. The `models` option accepts any provider/model
ID available to your host.

- The `models` option overrides a model per agent (`"provider/model#variant"`),
  with or without model-roles; `false` means no model.
- Your own markdown or config agent with the same id loads after the plugin and
  overrides it field by field, including the tier header.
- `agents/roles.json` (`common/agents/roles.opencode.json` in the source) holds the same mapping as the headers, as a model-roles
  `agents` fragment, for hosts that set tiers in config instead.

The agents were converted with
`bun scripts/convert-agent.ts --roles plugins/delivery/common/agents/roles.source.opencode.json`,
then edited by hand. The roles file is keyed by model-roles tier (`cheap`, `standard`,
`strong`, `reviewer`); the omp names `smol`, `task` and `slow` resolve to the same keys. The edits removed omp-only references, slimmed the
shepherd, and limited the reviewer's shell to `gh pr view` and `gh pr diff`.

Each agent's permissions are a tool allowlist: a deny on every action, then allows
for what the agent needs, so other tools are left out of its requests. The
implementers get read, grep, glob, edit, shell, the `lsp_*` tools and the coding skill
families (`lang-*`, `quality-*`, `toolchain-*`, `architecture-*`, `trunk-dev-*`,
`worktrunk-*`, `aws-guidance` and a few toolchain skills by id); their prompts carry the
coding core's `standards` part (research first, compare with the `lang-<language>-libraries`
standards, middleware, Powertools, OpenTelemetry); `operator` read, grep, glob, edit and
shell, no skills; `researcher` read-only tools, shell, the `repomix` skill, Code Mode for
`repomix_pack`, webfetch and websearch; `shepherd` read-only tools, shell, the
`delivery-*` skills and Code Mode for `delivery_land` / `delivery_cleanup`;
`pr-reviewer` the `quality-*` and `review-*` skills and its two `gh pr` commands. Only
`researcher` and `shepherd` call Code Mode tools, so only they get `execute`.

`implementer`, `implementer-high`, `operator`, `shepherd` and `pr-reviewer` are hidden
from the subagent catalog: the fan-out and git-workflow skills and the Beads routing
name them, so the parent spawns them by id. `researcher` stays listed. Reads
outside the workspace (`external_directory`) still ask, and your own rules still
apply after the agent's.

### Verdicts

Every delivery agent starts its reply with `VERDICT: <WORD>`. A verdict line that
slips below a preamble or into a code fence still counts, marked `late: true`. Every agent except
`pr-reviewer` ends it with one fenced `json` block. An `execute.after` hook on the
`subagent` tool parses that into the result's `metadata.delivery`
(`{ verdict, agent, summary?, late?, fields? }`).

If a delivery agent's reply has no verdict line or otherwise breaks this format, the verdict is `MALFORMED` and the
result gets a note naming the session to continue. Other agents' results are left
alone. Background subagent completions arrive as synthetic messages rather than
tool results, so the hook does not see them.

## MCP tools

`implementer`, `implementer-high` and the fallback `researcher` cannot call MCP tools unless a rule allows them. The `tools` option adds allow rules for MCP tool patterns after the agent's own rules. OpenCode names an MCP tool's permission action `<server>_<tool>`, so `context7_*` allows every tool of the `context7` server and `context7_query-docs` allows one. Characters outside letters, digits, `_` and `-` become `_`.

| Option | Default | Effect |
| --- | --- | --- |
| `tools` | `["context7_*"]` | An array of patterns replaces the defaults. Add `aws-mcp_*` only when you have that server and want to allow its tools. `false` or `[]` adds no rules; the agent keeps its fixed allowlist. |

```jsonc
"options": { "tools": ["context7_*", "<server>_<tool>"] }
```
Patterns must name MCP server tools only (`<server>_<tool>`). The option refuses a pattern that could match a tool from a plugin in this repository or from OpenCode itself, such as `dep_*`, `delivery_*`, `quality_*`, `lsp_*` or `opencode_*`, and a pattern that starts with a wildcard, and logs a warning. Only add read-only tools: an allowed MCP tool runs without a prompt. The option refuses a pattern that matches a built-in action (`shell`, `edit`, `write`, `patch`, `external_directory`, `subagent`, `*` and the like) and logs a warning, so it cannot widen file or shell access. `pr-reviewer`, `operator` and `shepherd` get no MCP rules.

This agent denies `execute`, so OpenCode lists its allowed MCP tools directly, even for a server configured for Code Mode: with `execute` wholly denied, every tool left active becomes a direct tool (`packages/core/src/tool.ts:260-264`, OpenCode v2.2.6; an MCP tool's `codemode` flag is set at `packages/core/src/tool/mcp.ts:57`).

## Instructions and skill

- **Fan-out rules.** `instructions/delivery-fan-out.md` is a short summary
  (under 250 tokens) of the lead's fan-out rules. A `session.hook("context")` adds
  it to the system prompt of every primary session whose agent can call
  `subagent`, but not to subagent sessions or the delivery agents. The text is
  static, so provider prompt caching keeps working. To manage it yourself, set
  `fanOut: false` and copy the file into your `AGENTS.md`.
- **Skill `delivery-fan-out`.** The full rules the summary points at: splitting
  work into units, batched background dispatch, self-contained briefs, tier
  routing, one worktree per writer, and verifying once after integration. It sets
  `metadata: opencode/autoinvoke: false`, so it stays out of the skill listing and
  loads by id when the summary sends the lead to it.
- **Skill `delivery-git-workflow`.** Covers PR shipping, the review-loop owner,
  squash titles, external-repository hygiene, merge-method choice, approval
  artifacts, the land/close/cleanup order, and Beads linkage. Load it for PR or
  landing work.

## Options

```jsonc
{
  "plugins": [{
    "package": "github:srobroek/harness-plugins::path:plugins/delivery/opencode",
    "options": {
      "confirm": false,             // true: prompt for every land and cleanup (default false)
      "autoCleanup": true,          // delivery_land runs cleanup itself
      "receiptsDirectory": null,    // default $DELIVERY_RECEIPTS_DIR, then ~/.omp/receipts
      "agents": true,               // register the delivery agents
      "models": { "operator": false },
      "fanOut": true,               // fan-out instructions for primary sessions
      "verdicts": true              // parse subagent verdicts into metadata
    }
  }]
}
```

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-subagents` | no | standalone pi only: the orchestrator and shepherd agents and the orchestrator's subagent tool. A Kiro Crew pi session needs none of it: delivery_land and delivery_cleanup run without it, and the orchestrator uses spawn_run | `pi install npm:pi-subagents` |
| `pi-web-access` | yes | the orchestrator's web tools | `pi install npm:pi-web-access` |
