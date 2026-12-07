# beads

[Beads](https://github.com/steveyegge/beads) (`bd`) issue tracking for OpenCode V2.
Ported from the Oh My Pi `beads` plugin in
[omp-plugins](https://github.com/srobroek/omp-plugins).

## What it does

The plugin refuses no command because of policy. It does not refuse a `bd close`, a
claim, `bd edit`, an unparseable command, a `for` loop or `gh pr create`; the skills and
`bd prime` carry that guidance. What it keeps is data safety and bookkeeping.

Reopen guidance (not enforced):

- To reopen a blocked bead you still own, use the full ID and your literal actor:
  `bd update FULL_ID --status open --if-status blocked --if-assignee ACTOR`.
  Both guards must still match when `bd` writes. Claim the open bead before doing more work.
- An `in_progress` bead with no assignee belongs to nobody, and bd refuses to `--claim` it.
  Reopen it with `bd update FULL_ID --status open --if-status in_progress --if-assignee ''`.
  The `''` guard makes `bd` write only while nobody holds the bead. Then run
  `bd update FULL_ID --claim`.

On every `shell` call (`tool.hook("execute.before")`), in this order, with one
25-second budget for the whole call:

1. Binary Git hooks: `bd hooks install` is refused and `bd init` gains
   `--skip-hooks` when an existing hook is a binary executable. This protects the
   hook from being overwritten.
2. A subagent command that clears or blanks the injected actor gets an advisory in the
   tool result. A main session chooses its own actor and gets none.
3. Each `bd` write to an embedded store is rewritten to run under
   `bd-embedded-write-runner`, which holds the store's write lock for exactly the
   life of the `bd` process. Two concurrent writers corrupt the Dolt journal, so this
   serialisation stays, and it fails closed on a `bd` the planner cannot place (behind
   `exec`, `env`, `xargs`, a shell string or a substitution), because an unserialised
   write risks the database. The lock files are shared with the omp plugin. An
   unparseable command that holds no `bd` write passes untouched.
4. The slice advisory runs after the write lock. It warns about a `bd create` that breaks a
   release-slice rule in a ledger whose `bd config get release.model` prints `rc`. It never
   changes the lock's decision, and any error in it only drops the warning. The command
   still runs, and the tool result names what to fix:
   - a `--parent` without `--no-inherit-labels`
   - an epic, feature, bug or task with no parent and no `rc.N,release:X.Y.Z` or
     `release:backlog` labels
   - a cut bead (metadata `release_cut`) with an `rc.N` label or no `release:X.Y.Z`
   - a malformed or deprecated release label. The advisory and the `release-slices`
     preflight check share one grammar, so a slice above `rc.9999` or a version part
     longer than six digits is malformed in both

   The advisory covers only plain literal `bd create` forms. The full check is the
   `release-slices` preflight check, which runs on beads after creation. The advisory skips
   every other form and gives no warning for it:
   - a word that the shell could change: `$`, a backtick, a glob (`*`, `?`, `[`), `~` or
     braces, unless the word is single-quoted
   - a short-flag bundle or attached value, such as `-qlrelease:backlog` or `-lrc.1`
   - a store selector after the verb, such as `bd create t -C dir`
   - a create that the write planner did not place on a verified store: a nested or wrapped
     `bd`, `--global`, `--database`, or no ledger in reach
   - a file that the command names: `--graph`, `--metadata @file`, or a markdown batch (`-f`)
   - a label value with a double quote or a backslash, which bd's CSV reader may unquote

   Labels come from `-l`, `--labels` and bd's hidden `--label` alias. Like bd, the advisory
   splits each value on commas, trims the entries, drops empty ones and removes duplicates.

   The advisory never looks for a store itself. It reads `release.model` from the store
   that the write planner verified, once per store, and only for a create with a problem.
   All its reads in one command share a single 2-second deadline, and a failed read means
   no warning.
5. Every shell call of a subagent session starts with
   `unset BEADS_ACTOR; export BD_ACTOR='opencode/<host>/<root-session>/<agent>/<session>'`.
   `<host>` is `BEADS_NODE_ID`, else the short hostname, so a lease shows which machine
   holds it. A claim made before actors named the host keeps its old actor. When the
   session ends, reconciliation also lists claims under that old actor, on the same
   machine only. Release checks each claim against the actor that made it. On the same
   machine, `beads_overview`'s current scope and `hygiene.py --mine` also match that old
   actor; an explicit `--actor` or `--assignee` matches exactly.
   A main session gets no prefix. The prefix is fixed text, not a parse of the command:
   anything the command sets later wins through shell order and bd's precedence
   (`--actor`, then `BEADS_ACTOR`, then `BD_ACTOR`). The actor gate only warns when a
   command ends with no actor. Claim tooling should match an actor on its final
   `/`-separated segment, the session id; the root session and agent name are context.

A refusal from the binary-hook guard or the write lock is thrown, so the model sees it
as the tool error.

`shell.hook("create.before")` sets `BEADS_DIR` (the checkout's `.beads`, or the
primary checkout's from a linked worktree) and clears `BEADS_DOLT_SHARED_SERVER`
in the child environment. An explicitly set `BEADS_DIR` is left alone, and it is the default ledger for
claim tracking: a plain claim is tracked under that store (see Claim tracking).
The pin also sets `HARNESS_BEADS_PIN` to the same path. A process can inherit a pinned
shell's environment, for example an OpenCode server restarted from that shell. When the
two variables match, the plugin drops the inherited pin and pins each session to its own
checkout's store. A `BEADS_DIR` that the user sets in a pinned shell differs from the
marker, so the plugin keeps it. To select the marker's own path on purpose, clear the
marker as well: `unset HARNESS_BEADS_PIN; export BEADS_DIR=/path/.beads`. With
`beads-dir-pin` off, the hook still drops an inherited pin but sets no new one. Sessions
started before the upgrade keep the old marker until restarted.

The write lock judges a `bd` write at the store the runner runs it in. Its planner
follows what the command does before the write:

- a `cd`
- an `export BEADS_DIR=...` or `unset BEADS_DIR`
- a command-local `BEADS_DIR=`

The lock refuses these writes, because the store they land in is not settled:

- A write whose store the shell chooses at run time, such as after
  `export BEADS_DIR=$X`, even when no ledger is in reach.
- A write after an `export`, `unset` or `BEADS_DIR=` that may not run: behind `&&` or
  `||`, or inside `if`, `case` or a loop.
- A write that the planner cannot read, such as inside `$(...)`.

The lock catches honest mistakes, not deliberate bypass. Each remaining rule and the
mistake it catches:

| Rule | Honest mistake |
| --- | --- |
| An unserialised `bd` write in an embedded store is wrapped in the runner | A plain `bd close X` run while another writer holds the store |
| A `bd` write inside `$(...)`, backticks or `<(...)` is refused; a read there passes | `ID=$(bd create ... --silent)` |
| A `bd` write inside `sh -c '...'` (bare or by path), `eval` or a here-document to a shell is refused; a `-c` string that only reads passes | `bash -c 'bd close X'` |
| A bare `bd` operand behind a launcher (`env`, `timeout`, `xargs`, `sudo`, `flock`) is refused, and so is any word whose basename is `bd` immediately followed by a write verb; no launcher option is parsed | `timeout 60 bd close X` |
| A script given to a shell that is named `bd`, or is handed `bd` as an argument, is refused | `sh bd close X` |
| A write whose store the shell chooses at run time, or after a `cd` that may not run, is refused | `BEADS_DIR=$X bd close ...` |

Dropped as bypass-only: matching `bd` as a path component outside a command position
(`sh /opt/bd/install.sh`, `cp ~/.local/bin/bd x`, `cd /opt/bd && make`, `taskset -c 0 ls /opt/bd`; a path to
the binary followed by a write verb behind a launcher or inside `sh -c` is still read as `bd`; a path whose
basename is `bd` followed by a verb-shaped word is read as `bd` too, so `timeout 5 cp /opt/bd tmpcopy` is refused
and `timeout 5 cp /opt/bd ./tmpcopy` passes), refusing an expanded command word
(`$B close x`), detecting quote-split or escaped names (`"b"d`), and refusing reads in
`$(...)` or `sh -c`. The claim gate (`bd-claim-gate`) was retired in #294, so its
claim-read race has no code left in this repository.
- A write whose store changed between the check and the run: a link that moved, or a
  directory replaced by a link to another store. The runner also stops when the store no
  longer resolves. It stops before `bd` starts, and the command needs a second run.

Reads pass in these cases. The runner checks every write's store path again just before
`bd` starts.

The lock refuses only what it cannot wrap in its runner, because two unserialised writers
corrupt an embedded store. Its standard is to protect against honest mistakes and agents taking the
wrong action, not against deliberate evasion. Every refusal ends with the same sentence, in OpenCode, pi and Claude Code alike, with no
retry or disable advice after it: do not work around the refusal with a wrapper, `eval`, a
substitution, another tool or a subagent; use the safe form, or ask the user for permission. Each rule catches an honest mistake:

| Refused | The mistake it catches |
| --- | --- |
| `bd` inside `$(...)`, backticks or `<(...)` | A write the lock cannot see, often an id captured with `bd create --silent`. |
| `bd` in `sh -c`, `eval` or a here-document fed to a shell | A write in shell source that runs outside the lock. |
| `bd` after a launcher | A write that `env`, `xargs`, `timeout` or `flock` starts where the lock cannot wrap it. |
| A write in a condition, behind `!` or under `time` | A write whose result the condition would misread. |

Two exact shapes pass although a `bd` word appears in them, because the word is a path or a
directory and nothing can run it. The lock checks them only after it has decided to refuse the
command, and neither one looks at the filesystem. Each needs a plain simple command (no assignment,
here-document or `bd` redirect). In a line with a pipe, the line must hold no subshell, group or
compound command, and every element of the pipeline must be a simple command that is not a shell, a
shell runner (`xargs`, `parallel`, `watch`, `source`, `eval`) or an expanded command word. So
`git log -- bd | head` passes, and `git log -- bd | sh`, `(git log -- bd) | sh` and
`git log -- bd | (sh)` are refused. Anything outside these shapes keeps its refusal.

- **`git`.** `git [-C dir] <subcommand> [options] -- <paths>` with no `-c` or `--config-env` and every
  `bd` word after the `--`. The subcommand is `log` or `show` without `--ext-diff`; `diff` with
  `--no-ext-diff` and without `--ext-diff`; or `status` or `ls-files`. `git log -- bd` passes.
  `blame`, `checkout`, `restore`, `add`, `rm`, `mv` and `grep` can run a filter or pager on the
  paths, `git diff` without `--no-ext-diff` can run an external diff on them, and `git bd close x`
  and `git log bd` run or hand over `bd`; all of those are still refused.
- **`cd` and `pushd`.** One operand and no option, as an element of a plain `&&` list: the line has
  at least one `&&`, no `;`, `||`, `|`, `&` or newline, and no `if`, loop, group, subshell or `!`.
  No word `bd` may appear in a later command of the list, and every later command must be on a
  closed list of read-only commands: `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `stat`, `file`, `tree`,
  `du`, `grep`, `rg` (not with `--pre`, `--pre-glob` or `--hostname-bin`, which run a program), and
  `git` in the exempt shapes above (`log`, `show`, `diff --no-ext-diff`, `status`, `ls-files`, with no
  `-c`). Anything else keeps its refusal: a wrapper (`command`, `sudo`, `env`, `nohup`, `time`), a
  shell, a build tool (`make`, `npm`), a path (`./x`, `/x/y`), an expansion or a variable assignment.
  `cd bd && ls` and `cd bd && git status` pass. A lone `cd bd`, `cd bd; ls`, `cd bd || ls`,
  `if true; then cd bd; fi`, `cd bd && bd close x`, `cd /missing/bd; bd close x`,
  `cd bd && sh ./install.sh`, and
  `cd bd && command sh ./install.sh` are still refused, because a skipped, failed or `CDPATH`-resolved `cd` leaves
  the next command in another directory, where a script or program found there would run. A path such as
  `cd /opt/bd && sh ./install.sh` is not a bare `bd` word, so it is never refused and needs no exemption.

A script given a bare `bd` word is refused: `sh bd` and `sh ./x.sh bd close x`, because the lock
cannot tell what the script runs; the refusal names the script form, not inline shell source, and says
what to do instead: run the script's other steps with `bash -c '...'` and make each `bd` call its own
simple command, or ask the user to run the script outside the agent. A path that only contains `bd`
(`sh /opt/bd/install.sh`, `sh ./bd`, `sh /path/with/bd-tools/x.sh`) names a file and passes.

Known gaps, accepted because they need deliberate evasion rather than a mistake:

- A redirect into a process substitution such as `> >(sh)` can feed a shell where the lock does not
  look.
- Git options that expand at run time (`git log $OPT -- bd`) are not judged.
- `find ... -exec bd ...` is not refused: it needs deliberate indirection, not an honest mistake.

`cp`, `mv`, `ls`, `stat`, `wc`, `head`, `tail`, `realpath` (and `ln`, `chmod`, `sha256sum` and the
like) on a `bd` path, such as `cp ./bdx ./y`, were never refused: they never run an operand.
`tar czf out.tgz bd` is still refused, because a bare `bd` operand of a command that is not on that
list can be a program to run.

`tool.hook("execute.after")` records successful claims per session in plugin
storage, confirming each claim from the claim command's own `--json` output (a claim
bd does not confirm that way is not tracked, with a warning), and
appends the contention-retry and stale-import advisories.

`session.hook("context")` adds `bd prime` to the system prompt. The text is read
once and frozen per session, so the prompt stays cacheable. A root session's frozen
text also carries its session-start advisories, once: a binary Git hook that Beads
modified, the verdict a detached `bd dolt push` left in `.beads/last-push.log`
(consumed when read), and an inherited `BEADS_DIR` that points at another
repository's store.

## Session lifecycle

The plugin follows `session.execution.*` events (`ctx.event.subscribe`). Every
message it sends is a `session.synthetic` with `metadata.source: "srobroek.beads"`.

- **Claim tracking.** The plugin tracks a claim only when it knows the ledger and the outcome.
  It resolves the ledger once, in bd 1.3.1's order for store commands such as `bd update` and
  `bd create`: `--db`, then `BEADS_DIR`, then the `.beads` found from the directory (the session
  pin), then `BEADS_DB` only when no `.beads` is found. A `BEADS_DB` that is a `.beads` directory
  names that store; any other value, such as a database file, selects the directory that holds
  it. The plugin pins `BEADS_DIR` to the resolved store on its shells and its own `bd` calls, so
  a later change to `BEADS_DB` cannot move a claim. Commands that skip bd's store init
  (`bd where`, `bd dolt set`, `bd init`) use another order: `--db`, then `BEADS_DB`, then
  `BD_DB`, then `BEADS_DIR`. The embedded write lock refuses such a write when `BEADS_DB` or
  `BD_DB` is set or appears in the command, unless `--db` names the store. An inherited
  `BD_DB`, `BD_SOCKET` or `BEADS_DOLT_*`/`BEADS_PROXIED_SERVER_*` variable leaves the claim
  untracked, because bd's store commands do not read `BD_DB` as a store path and the others
  name a server. A command that overrides it is not tracked: a ledger selector anywhere
  in it (a word starting `-C`, `--db`, `--database`, `--directory`, `--global` or `--dolt-`),
  or a `BEADS_*`/`BD_*` assignment other than the actor. The one exception is an inline
  assignment of a ledger variable to the plugin's own value, compared as canonical paths
  (symlinks resolved, trailing slash ignored). The invocation must be one plain `bd` command (no
  `;`, `&&`, `||`, pipe, subshell, substitution, wrapper, embedded-write runner, quoted
  assignment, background job or shell-computed word), and bd's own `--json` output must show the
  claimed bead `in_progress` under an actor that invocation could have used. The plugin adds
  `--json` to such a claim itself and says so, so the result is bd's JSON rather than a status
  line. Any other claim is not tracked: no stop nudge, no release, no heartbeat, and the result
  carries a one-line warning (variable names only, never values). Run the claim as its own simple
  command to have it tracked. A missed heartbeat is the safe failure; a release of the wrong
  ledger or actor is not. An assignment (`bd assign`, `--assignee`) never starts tracking a claim.
- **Stop nudge.** When a root session's execution succeeds while it holds tracked
  claims, it gets one queued message listing each claim with its guarded release
  command, and resumes. A real user prompt (`session.hook("prompt")`, not one from
  this plugin or OpenCode's built-in goal) re-arms the nudge. Nothing happens when the
  execution failed or was interrupted. While the built-in goal is active (the
  `opencode.goal` RPC's `get`) the stop is deferred: the nudge runs when the goal ends
  (`rpc.opencode.goal.changed`), unless a new execution starts first.
- **Release.** When the nudged session stops again still holding claims, they are
  released in the background (at most 120 s): `bd show`, then
  `bd unclaim <id> --if-assignee <holder>`, then, for a parked claim,
  `bd update <id> --status blocked|deferred --if-status open --if-assignee ''`. A claim
  bd no longer shows as the holder's is forgotten without a write. The session gets a
  message, without resuming, naming what was released and what could not be verified.
- **Subagents.** A subagent's claims are released when it ends successfully or its
  session is deleted. A failed or interrupted subagent keeps them so it can be resumed.
  For a foreground `subagent` call the release runs in the
  parent's `execute.after` (at most 25 s) and its report is appended to the tool
  result. For a background call the child's end triggers the release, and the parent
  gets the report as a message that does not wake it. The release also asks bd what the
  subagent still holds: `bd list --assignee <its actor> --status in_progress --json` in
  each store its shell calls ran against. A bead listed there joins the tracked claims, so
  a claim made inside a function, script or pipeline is released too. A list that fails is
  reported in the release message.
- **Lease heartbeat.** Each tracked claim with a known actor and store is renewed with
  `bd heartbeat <id> --json` every 60 s while its session executes, under the
  embedded write lock. Timers pause when an execution ends and resume (renewing at
  once) when the next starts, so an idle session lets its leases lapse. A close, an
  unclaim, a status other than `in_progress`, or `session.deleted` ends the lease. A
  failed heartbeat ends it and tells the session once. Leases live in plugin storage
  (`leases/<sessionID>`); timers are process-wide, so two plugin instances never renew
  one lease twice, and each instance clears its own on cleanup.
- **Claims from before actors named the host.** An actor is `<harness>/<host>/<session>...`. A
  session resumed across the upgrade may hold a claim under its old actor, the same actor without
  the host segment, and bd refuses `bd close`, `bd heartbeat`, `bd update --claim` and `bd claim` on it because the assignee is not
  `BD_ACTOR`. When a failed `bd close`, `bd heartbeat`, `bd update --claim` or `bd claim` of that bead names the session's own
  pre-host actor as the whole holder, the plugin adds the command that moves the claim to the
  tool result (OpenCode and pi) or, on Claude Code, as `PostToolUseFailure` context:

  ```sh
  bd update <ID> -a <NEW> --if-assignee <OLD> --if-status in_progress
  ```

  `<NEW>` is the session's `BD_ACTOR` and `<OLD>` the pre-host actor. The command repeats the
  ledger the refused one chose (a `BEADS_DIR=` prefix, `--db`, `--database`, `-C`/`--directory`,
  `--global`). The hint appears only for a refused command that is one plain `bd close`,
  `bd heartbeat`, `bd update --claim` or `bd claim` (no `;`, `&&`, pipe, substitution or wrapper), with no `--actor` or
  `BD_ACTOR`/`BEADS_ACTOR` of its own, and whose ledger selectors hold no expansion. A command
  that succeeded, or one that only prints an old refusal, gets nothing. The guards make bd move
  the claim only while it is still held by `<OLD>` and `in_progress`. The agent runs the command,
  then retries the close or heartbeat. Nothing runs automatically. A bead held by any other actor
  gets bd's refusal unchanged, and the agent must not switch `BD_ACTOR` to get around it: ask the
  user when unsure.
- **Fork notice.** On OpenCode 2.3.0 and later, the experimental `session.fork` hook
  tells a forked session which beads the original holds (at most 10, then "and N more"),
  so it does not assume them. The fork inherits no claims; the original's claims and
  leases are left alone. With no claims nothing is sent, and a host without the hook is
  unaffected. Gated by `beads-session-advisories`.

## Skills

The plugin ships one skill, `beads-guide`, registered on OpenCode through `ctx.skill.transform`
from `skills/` (a user skill of the same name wins). Its body is a table that maps each situation
to one reference beside it, so the per-request skills listing carries one entry:

| Reference | Covers |
| --- | --- |
| `references/setup.md` | Init, remotes, a ledger outside the checkout, `BEADS_DIR`, a federated ledger |
| `references/preflight.md` | The read-only readiness checks of `preflight.py` |
| `references/ledger.md` | Acceptance, metadata, agent routing, dependencies, contracts and stubs, release slices |
| `references/evidence.md` | The evidence a close needs, with `work_check.py` |
| `references/hygiene.md` | The ledger audit: a read-only `hygiene.py` pre-pass, then one `ledger-auditor` subagent per lens that needs judgment; fixes apply in one `bd batch` after approval |
| `references/contention-retry.md` | `lock busy`, `workspace gate busy` and failed `bd dolt pull`/`push` |
| `references/pitfalls.md` | Recurring failures and their fixes |

## Without a Beads store

In a directory without a Beads store, OpenCode and pi leave out the Beads tools and skills.
There they would only add text to every request. A directory has a store when the session
resolves one the way its shell pin does (`sessionStore` in `lib/src/beads-pin.ts`), in this
order:

1. On OpenCode, the plugin options name a store (`options.store`, see Project ledger store).
2. The environment sets `BEADS_DIR`. A pin that this plugin set and the process inherited
   from a pinned shell does not count.
3. The checkout resolves a `.beads`: its own, or the primary checkout's from a subdirectory
   or a linked worktree.
4. The environment sets `BEADS_DB`, and no `.beads` is found. The store is the `.beads`
   that `BEADS_DB` names or sits in.

A store chosen in step 3 or 4 that holds a regular-file `RETIRED` marker hides the tools
and the skill. It still pins the shell, and a retired checkout store still wins over
`BEADS_DB`. A store you name in `BEADS_DIR` or `options.store` is not checked for the marker.

The shell gates, the store pin and the session hooks run either way. `beadsSurfaceFor` in
`opencode/src/surface.ts` decides.

- **OpenCode** registers tools and skills per plugin instance, not per session. The plugin
  therefore decides once, at setup, for its directory (`ctx.location.directory`). Without a
  store it registers no skills, no `beads_overview` or `beads_formulas` tool, and no
  `/beads-overview` command, which exists only to call `beads_overview`. A store created
  later shows after OpenCode restarts.
- **pi** never changes the active tool list. Each Beads tool has a `prepareLoadout` hook.
  pi runs it every time it prepares the tool declarations, which it does on every turn.
  Without a store, the hook hides the three Beads tools' declarations. They stay in the
  user's loadout and in the transcript, but requests leave them out. Before each run the
  plugin looks the store up afresh, so a store made with `bd init` shows on the next
  prompt. Inside a run, the hook does not trust a cached miss. It checks the `.beads`
  paths of the last lookup again, with one `stat` each, so a store made mid-run shows on the
  next turn. It also drops the package's own skills from that run's skill list.
- **Claude Code** has no runtime API to hide a tool or a skill, so nothing changes there.

The plugin hides `beads_preflight` as well, so a directory without Beads gets no Beads tool
at all. Setup stays one step away. On pi the skills still load by hand (`/skill:<name>`),
and the setup guidance is among them. On OpenCode, a restart after `bd init` brings them
back. No session-start advisory points to setup, because each existing advisory needs a
store. A new one in every directory without Beads would be the same noise that hiding
removes.

## Formulas

The plugin ships one Beads formula, `beads-feature`. It models one feature of an epic as
a molecule with seven steps:

1. `design`
2. `tests`, only with `tdd=yes`, the default
3. `implement`, which holds the feature's tasks
4. `docs`, for the whole project's docs
5. `review`, which holds one child bead per finding and repeats until a pass finds nothing
6. `signoff`, a human gate, only with `signoff=yes`, the default
7. `deliver`

Each step routes to a shipped agent through `metadata.execution_agent_type` and carries a
`feature:<step>` label.

Bond it under the epic with `bd mol bond beads-feature <epic> --type parallel --pour --ref <slug> --var title="<feature>"`.
bd titles the root from `title`. The `beads-guide` skill's `references/hierarchy.md`
gives the full route, including user stories under a SpecKit run.

The `beads_formulas` tool, on OpenCode and pi, copies the formula into `.beads/formulas/`.
It installs into the session's pinned store unless `workspace` names another root.
It keeps an identical copy and refuses a divergent one unless `force` is true. It also
refuses symlinked paths. OpenCode asks its `beads_formulas` permission for the workspace
first. In Claude Code, copy `formulas/beads-feature.formula.toml` from the plugin directory.

## Release slices

A ledger that runs `bd config set release.model rc` plans each release in slices, `rc.N`
(the `beads-guide` skill's `references/release-slices.md`). The `beads_slice` tool, on
OpenCode and pi, works on such a ledger and refuses any other:

- `check` lists every rule finding as `{ beadId, rule, message, fix }`. It writes nothing.
- `move` with `id`, `to` (`rc.N` or `backlog`) and an optional `raiseEpic` relabels the bead
  and moves its edge between cut beads, one write at a time.
- `move` refuses a slice later than the bead's epic. With `raiseEpic`, it moves the epic first.
- `move` refuses a slice whose cut is closed: that slice is released.
- `move` asks once for every bead it changes, the epic and the cut beads included. It reads
  the ledger again after approval, under the embedded write lock that it holds until the last
  write, and writes nothing when the plan changed.
- When a write fails, `move` stops. It names the bead whose write failed and returns the
  writes that ran and the commands that repair the rest.
- `cut` with `slice` (`rc.N` or `final`) reports the slice's blockers. With `tag` and `url`
  as well, it confirms the tag on `origin`, records both on the cut bead and closes it. The
  tag must be `<prefix><release.current>-rc.N`, or `<prefix><release.current>` for the final cut.
  The prefix is the ledger's `release.tag_prefix` (default `v`; for example `rc/v` for tags like
  `rc/v3.0.0-rc.2`). The resulting tag must be a name that `git check-ref-format` accepts for a
  tag, and it may hold no whitespace and not start with `-`. The value is read as is: leading
  or trailing whitespace is refused, not trimmed. `cut` refuses any other value, and refuses a
  cut whose prefix changed while it waited for approval. It checks
  the blockers again after the approval, right before it writes. The release tool creates the
  tag and the release.

The tool runs `bd` with the session's store pin and actor, under the embedded write lock.
OpenCode asks its `beads_slice` permission before a write. Pi asks the user to confirm and
lists every bead and command; a Pi session with no UI gets the planned commands and no write. The `release-slices` check of the
`beads-guide` skill's `preflight.py` runs the same rules on every host, Claude Code included.

## Ledger overview

The `beads_overview` tool, on OpenCode and pi, returns a read-only overview of the ledger. By default it returns compact one-line JSON for the agent to summarise: no map, no empty fields, and at most 10 entries per list. A `more` field counts what it left out. `format: "markdown"` returns the rendered overview with Mermaid diagrams instead, and `format: "json"` returns the whole result.

The `/beads-overview` command runs it on OpenCode, pi and Claude Code, and the agent writes a short summary from the JSON. `--map` shows the Markdown with its diagrams. On Claude Code the command runs `skills/beads-guide/overview.py --compact` with `python3`.

The Markdown overview has these sections, in this order. The compact JSON has the same sections without the map:

1. A header with the repo, the time, the scope and counts by state.
2. **Needs you**: open human gates whose other blockers are closed, each with its `bd gate resolve` command.
3. **Agents at work**: in-progress beads by claiming actor. Each row has the molecule step, the time since the last heartbeat, and the agent branch and open PR.
4. **Blocked**: features and loose beads that wait on a bead outside themselves. The section also lists beads marked blocked, stale claims and deferred beads. It leaves out a feature's own step order and its human gate.
5. **Map**: a Mermaid flowchart of epics, features and tasks. Solid edges join parent and child. Dashed `blocks` edges join a blocker to the bead it blocks. A feature node shows its current step. `--steps` adds a node per step.
6. **Features**: one card per feature, grouped by epic. A card shows the step strip, the tasks and the open review findings. It also shows the agent, the blockers and the gates.
7. **Other open beads**: tasks under no feature.
8. **Recently done**: beads closed in the last 24 hours.

Closed beads appear only under **Recently done** and in the counts.

Scopes:

| Scope | Covers |
| --- | --- |
| `current` (default) | The epic of each bead the session's actor holds in progress. Without a claim under an epic, the epic of the bead that the `<harness>/agent/<bead-id>` branch names. Without either, the top bead of each claim outside any epic. With none of these, the tool lists the open epics and the script exits 3. |
| `<bead-id>` | That bead and everything under it. |
| `epics` | Every open epic. |
| `all` | The whole ledger, including beads with no parent. |

In the `epics` and `all` scopes, only active features get a card. A feature is active when it is in progress or blocked, waits on a gate, has a stale claim or has a step done. The other features of each epic go on one line.

Options, as tool fields and command flags:

| Tool field | Flag | Effect |
| --- | --- | --- |
| `type` | `--type T` | Only beads of type `T` (repeatable). The output is a flat table with a parent column. |
| `label` | `--label L` | Only beads with every given label (repeatable). The output is a flat table. |
| `steps` | `--steps` | Draw molecule steps as map nodes. |
| `closed` | `--closed` | Keep closed beads in the tables and the map. |
| `stale_hours` | `--stale H` | Hours after which a claim without a local lease is stale. The default is 2. |
| `max_nodes` | `--max-nodes N` | Map cap, default 60. Past it the map drops tasks and says how many. Past it again, it draws one diagram per epic. |
| `prs` | `--no-prs` | `prs: false` skips the PR lookup. |
| `format` | `--map`, `--json` | `compact` (default), `markdown` (the rendered overview with the map) or `json` (the whole result). The script alone defaults to Markdown and takes `--compact`. |
| `limit` | `--limit N` | With compact output, entries kept per list and per feature group. The default is 10; 0 keeps all. |

A claim's freshness comes from its lease when this machine granted the lease (`bd heartbeat --help`). A lease that has expired marks the claim stale. On another machine bd shows only the status and assignee, so the overview uses the bead's last update, marked `~`.

The script reads `bd --readonly export` and git refs. When in-progress beads have agent branches, it also looks up open PRs. It runs one `gh pr list` call for a GitHub `origin`, or `glab mr list` for GitLab, with a 5-second timeout. When the CLI is missing, fails or times out, the overview leaves out PR numbers and says so in a note. The script writes nothing.

An agent's own call returns the JSON only, for its own orientation. A `/beads-overview` run shows the user a summary, or the Markdown with `--map`.

## Options

Every remaining switch is on by default. Turn one off in the plugin options:

```json
{ "gates": { "binary-git-hooks": { "enabled": false } } }
```

Switches: `binary-git-hooks`, `bd-actor-gate`, `bd-create-slice-advisory`,
`bd-embedded-write-lock`, `beads-dir-pin`, `beads-prime`,
`beads-claim-tracking`, `beads-stop-nudge` (also the root-session release that
follows it), `beads-claim-release`, `bd-lease-heartbeat`, `beads-session-advisories`,
`beads-skills`. The lifecycle and the heartbeat read the claims that
`beads-claim-tracking` records.

### Busy-ledger wait

An embedded-store write that finds the write lock held waits for its turn, polling
with exponential backoff and jitter, for `embeddedWriteWaitMs` (default `30000`)
before it is refused. The refusal says the ledger is busy and to retry the command
as its own simple command; it only advises removing the lock when the holder is gone.

```json
{ "embeddedWriteWaitMs": 60000 }
```

## Process-global state

Some state lives on `globalThis` so every instance of the plugin in one process shares
it: the lifecycle (`srobroek.beads.lifecycle`), the heartbeat timers
(`srobroek.beads.heartbeats`) and the embedded write lock
(`com.srobroek.beads.embedded-write-lock.v1`). After a plugin update an older instance
can still be loaded, and it may have created that object before the new version
existed. The rules:

- The object must stay compatible across plugin versions in one process. Read it
  as possibly old-shaped.
- A new field needs a backfill (`state.field ??= ...`) in the accessor, on the
  existing object. Never replace the object, and never assume it has the new field.
- A new field needs a test that pre-seeds `globalThis` with the old shape, runs the
  new code and checks that nothing throws.
- A lock key never changes and is never versioned. Two versions that used two keys
  would each hold the same store, and embedded-store writes would stop being serialised.

## Permissions

OpenCode evaluates shell permissions on the rewritten command. A write that runs
under the lock runner starts with `BEADS_DOLT_SHARED_SERVER= BEADS_DIR=... '<bun>'
'<plugin>/dist/bd-embedded-write-runner.js' ... -- bd ...`, so a rule that allows
`bd *` does not cover it. Add a rule for the runner if your shell permission is
not `allow`.

## Requirements

`bd` and `bun` on `PATH` (or `BUN_INSTALL`, or mise). The runner is a Bun script.

## Subagent routing (FO-5)

When the location has a store, a second `execute.before` hook checks each new
`subagent` call against delivery rule FO-5:

1. It finds bead ids in the prompt. Ids that start with the ledger prefix (the
   name of the store's repository directory) win. If there are none, a token
   counts when its hash part contains a digit or it has a `.N` child suffix.
   At most 8 ids are read.
2. It reads them in one `bd show <ids> --json`, with a 3-second limit.
3. If a named bead sets `metadata.execution_agent_type` and the spawn's agent
   matches none of them, the call is refused. The refusal names each bead's agent
   and its `execution_reasoning_effort`. A namespaced agent (`delivery:implementer`)
   matches `implementer`. A bead typed `implementer` or `implementer-high` also
   accepts `coder`, because `implementer` cannot work in lane worktrees.
4. A spawn to `implementer-high` that no named bead asks for goes ahead, with an
   advisory appended to the result: use `implementer` unless the brief states an
   implementer-high criterion.

Orchestrator spawns are exempt, because an orchestrator names the many beads it
will delegate: a spawn to the `general` agent, or with tier `orchestrate` (or the
legacy `role: "orchestrate"`), skips the check and the bead lookup. Review spawns
are exempt too, because a reviewer reads a bead's change rather than executing the
bead: a spawn to `code-reviewer`, `security-auditor` or `security-reviewer`
(namespaced or not) skips the check. Every other spawn is judged as above. To switch the gate off for all spawns, set
`{ "gates": { "bead-agent-routing": { "enabled": false } } }`.

A resumed call (with `sessionID`), a prompt with no ids, a failed or slow `bd`
read, and a location without a store are all allowed. Gate name:
`bead-agent-routing`.

## Install
Install the Pi package from npm:

```sh
pi install npm:@srobroek/pi-beads-enforcer
```

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/beads/opencode'
```

## Claude Code

The plugin is also in this repository's Claude Code marketplace. Install it with these
two commands:

```text
/plugin marketplace add srobroek/harness-plugins
/plugin install beads@harness-plugins
```

It ships the skills and the two hooks in `hooks/claude-hooks.json`. Both hooks run
`bun dist/claude-hook.js`:

- `SessionStart` adds `bd prime` and the session-start advisories as context, within
  Claude Code's 10,000-character limit. It runs on startup, resume, clear and compact.
  It also writes the store pin to `CLAUDE_ENV_FILE`: `BEADS_DIR` with its
  `HARNESS_BEADS_PIN` marker, and an empty `BEADS_DOLT_SHARED_SERVER`. It drops an
  inherited pin first, so `bd prime`, the advisories and the pin share one store. In a
  directory without a store, it writes `unset BEADS_DIR HARNESS_BEADS_PIN`, so Bash
  leaves the inherited ledger too.
- `PreToolUse` on `Bash` runs the shell decision above. It skips a
  command that names none of `bd`, `git` and `gh`. A refusal denies the call. A rewrite replaces
  `command`. An advisory becomes context. Every Bash command of a subagent, gated or not,
  starts with
  `unset BEADS_ACTOR; export BD_ACTOR='claude/<host>/<session>/<agent type>/<agent id>';`, so a script
  it runs writes under that actor. A main session gets no injected actor and writes under the
  actor its own environment or command chooses.

These parts stay OpenCode-only:

- claim tracking and lease heartbeats
- the stop nudge and guarded claim release
- subagent routing
- plugin options

Without `bun`, session start falls back to `bd prime` and no guard runs. A hook that fails
exits 0, so Claude Code carries on without it.

## pi

`pi/extensions/beads.js` (source `pi-src/beads.ts`) is a pi extension. It runs the shell decision
above on every `bash` call, and it adds the subagent handoff check and the
`beads_preflight`, `beads_formulas`, `beads_overview` and `beads_slice` tools and the `/beads-overview`
command. In a directory without a Beads store, the model's runs see none of the four tools (see
Without a Beads store). It injects no context: install
[`npm:pi-beads-companion`](https://www.npmjs.com/package/pi-beads-companion) beside it for
`bd prime` and the selected issue.

A data-safety refusal blocks the call with `<cause>; <fix>. (beads gate <name>)`. A call that passes
gets two prefixes:

- The store pin: `export` lines for `BEADS_DIR`, its `HARNESS_BEADS_PIN` marker and an empty
- The actor: `unset BEADS_ACTOR; export BD_ACTOR='pi/<host>/<root session>/.../<this session>';`.

Every pi session gets its own actor, the interactive root session included. pi runs a
foreground subagent inside the parent's process. The process environment therefore cannot
tell the child's writes from the parent's, but each session's `parentSession` header can. The
actor lists the session ids from the root down. A `--actor` flag or `BEADS_ACTOR=` in the
command still wins. An embedded-store write runs under `bd-embedded-write-runner.js` beside
the extension, which needs `bun` on `PATH`.

### `beads_preflight`

The tool runs the checks of `preflight.py` in the `beads-guide` skill and returns its JSON report:
`{ ok, summary, checks: [{ id, status, detail, fix }] }`. Its parameters follow the script's
flags: `only` (a list of check ids), `include_slow`, `timeout` (seconds) and `apply`. The
checks see what the session's `bash` calls see, including its store pin and actor. The logic
is `shared/preflight.ts`, a port of `preflight.py`. OpenCode and Claude Code still run the
Python script, so a change to either copy must reach the other.

### Subagents

A foreground pi-subagents child loads none of the parent's extensions. List this extension
for every child in pi's `settings.json` (user `~/.pi/agent/settings.json` or the project's
`.pi/settings.json`):

```json
{
  "subagents": {
    "defaultSubagentOnlyExtensions": ["/absolute/path/to/beads/pi/extensions/beads.js"]
  }
}
```

An agent whose frontmatter sets `subagentOnlyExtensions` replaces this default, so add the
path to that list as well. A background child can load the extension twice, through ambient
discovery and through this list. In that case the second copy skips any call that the first
copy already gated. See the `extensions` and `subagentOnlyExtensions` fields in the
[pi-subagents agent docs](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md).

#### Verify a tracked foreground handoff

For work assigned to a bead, call one native Pi `subagent` with `async: false`. Start its `task` with `Bead: FULL_ID` on a line by itself. Put the work instructions on the next line. Use the same ledger for the coordinator and worker. Leave the marker off standalone investigations. An issue mentioned elsewhere in a brief does not start tracking.

The parent enforcer selects the ledger at dispatch and adds a fresh event ID and checkpoint instructions to the brief. Before returning, the worker records its result, evidence and next action on the assigned bead under its own actor. The parent checks the direct child's session identity and runs the packaged `beads-guide/work_check.py progress` with `python3`. Missing proof produces a tool error. Inspect the session and ledger before retrying: the worker's changes may already exist. A verified progress record does not prove acceptance or authorize closure.

#### Verify a tracked background handoff

For one local native worker on POSIX, set `async: true`, start the brief with the same marker and supply `options.acceptance: { level: "verified", verify: [...] }`. Include the worker's required verification commands in that list. The enforcer appends a required `beads-progress` command; it does not replace those commands. The worker must satisfy the runner's verified acceptance policy as well as post the progress checkpoint.

The launch receipt means pending, not verified. Before reporting successful completion, pi-subagents runs the command against the dispatch ledger and event. The verifier reads the direct child's session header from a fresh assignment directory under the parent session directory. Missing, ambiguous or mismatched identity fails verification. Inspect the worker output and ledger before retrying a failed run.

This path requires fresh context and the local single-worker session layout used by pi-subagents 0.90.0. Custom session directories, separate agent contracts, workflows, remote execution and other hosts are outside this check. The enforcer does not parse completion notices or count a progress checkpoint as permission to close a bead. Unmarked calls keep their existing behavior.

#### Kiro Crew

Under Kiro Crew, a child starts through `spawn_run` (one child or `tasks[]`), `session_create` (when present) or `workflow_run`, not through `subagent`. The enforcer watches only `subagent` calls, so neither handoff check above runs for those children. Start the task with the same `Bead: FULL_ID` line and tell the child to post its progress record on that bead under its own actor. Before you report the work done, run `beads-guide/work_check.py progress` yourself against the ledger. Set `model` on every launch.

These parts stay OpenCode-only:

- claim tracking and lease heartbeats
- the stop nudge and guarded claim release
- subagent routing (`bead-agent-routing`) and the fork notice
- session-start advisories and the plugin options (pi reads no plugin options)

# Project ledger store

Set `options.store` when the project's ledger lives outside its checkout:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@srobroek/opencode-beads",
      "options": { "store": "/absolute/path/to/ledger/.beads" }
    }
  ]
}
```

Relative store paths resolve from OpenCode's project root
(`location.project.directory`), not from the config file or a shell call's
working directory. The plugin resolves symlinks and requires a directory with
`metadata.json` or `embeddeddolt/`. For invalid values the plugin installs refusal
hooks that block shell tools, shell creation, dispatch and session context with
an `Invalid beads store option` error. It runs no internal `bd` commands.
Fix the config before running ledger writes.

For ordinary `bd` calls, precedence is a literal command-local `BEADS_DIR=`,
then `options.store`, then the server's `BEADS_DIR`, then checkout discovery.
Explicit database/directory CLI flags retain their existing semantics.
The configured store supplies `BEADS_DIR` to shell children and every internal
`bd` command, including `bd prime`. This explicit selection
also applies when the automatic `beads-dir-pin` gate is disabled. The write
runner uses the canonical store path, so projects and worktrees sharing a ledger
use its same `omp-embedded-write.lock` file.

The plugin skips an inherited pin in the server's environment, as
`shell.hook("create.before")` describes. The claim tracker's `bd show` lookup also
uses a command-local `BEADS_DIR=`.

OpenCode V2 searches project config through all ancestors, including above a Git
root. Either `opencode.json` or `.opencode/opencode.json` works; all discovered
`.opencode` configs take precedence over direct configs. Plugin arrays are
processed from lower to higher precedence. In the current V2 implementation,
a later entry with the **same package target** replaces its earlier options;
it does not deep-merge them. Repeat any global gate options you want to retain,
and match the global target exactly, including its version or Git specification.
Different targets exporting the same plugin ID can be reported as duplicates,
with the first instance retained. Use the package target, not `srobroek.beads`,
to supply options: an ID entry only enables the plugin.

Sources: [V2 config](https://opencode.ai/v2/docs/config),
[V2 plugins](https://opencode.ai/v2/docs/plugins), and
[`PluginSupervisor.resolve`](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/plugin/supervisor.ts)
with [`PluginModule.load`](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/plugin/module.ts).
