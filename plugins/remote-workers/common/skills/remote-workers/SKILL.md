---
name: remote-workers
description: Runs leaf agents on other hc machines; triggers on run this work on a remote machine, run lanes on another machine, remote lane or use more machines.
---

# Remote workers

Run leaf agents on other machines that Herdr Core (`hc`) reaches, with pi-subagents `machine:` placement. A machine is an hc machine name (`hc machine ls`) that is also a Herdr saved machine (`herdr machine list`), because pi-subagents places through the `herdr` multiplexer. The home machine is the one this session runs on.

## Shape: leaves only

- The lead, every orchestrator, landing and the beads ledger stay on the home machine.
- Only leaf agents (a coder, a researcher, a reviewer) run on other machines. A leaf does one task and launches no subagents.
- No orchestrator runs remotely, and nothing polls or reads remote panes. Steer, resume and status go over Herdr with the usual `subagent` actions.

The `remote_workers_*` tools come with this plugin. Each resolves the machine through the hc catalog and refuses a name that is not listed there, a machine that is not connected, and `local`. remote-workers has no settings of its own; limits are built-in defaults that only tool arguments change.

## 1. Choose machines

1. `remote_workers_pick` probes every connected hc machine (or the `machines` you name) and returns the one with the most spare CPU. It counts the 1-minute load plus `cpusPerLane` (default 2) for each lane already placed (`lanes`, by label) and one more, against `maxLoadPerCpu` (default 0.8), and rejects machines with less than `minFreeGiB` (default 5) free. When the task's instructions name an architecture (x86_64, aarch64, arm64, amd64), pass it as `arch`; other hosts come back in `rejected` with the reason `arch`. Equal spare CPU goes to the host with fewer placed lanes, so pass `lanes` on every call and consecutive picks spread out.
2. Give each host at most one lane per epic. Record the choice on the epic as metadata `remote_workers_host=<label>`, so lanes on other hosts leave its beads alone (the `beads-guide` skill's `references/ledger.md`, epic host ownership).
3. Run `hc machine ls` when a machine may need authentication. Never run `hc machine login` yourself, because it prompts.

## 2. Provision

`remote_workers_provision` with `machine`, `repoUrl` and optionally `path` (default `~/remote-workers/<repo>`). The worktree root is always `<path>.worktrees`. It is idempotent:

- It clones the repository, or fetches an existing clone of the same origin and fast-forwards its default branch when that is checked out and clean. Otherwise it leaves the checkout alone and returns a warning.
- It runs the repository's own setup (mise, uv, pnpm, bun, else an executable `.remote-workers/setup`). Setup runs repository code on that machine; provision trusted repositories only.
- With `.beads`, it runs `bd bootstrap --yes` and fails if the Dolt remote uses ssh. Use an https `repoUrl`, and fix an ssh Dolt remote as the `beads-guide` skill's `references/setup.md` says.
- It creates the worktree root.
- It ends with the gate step of `remote_workers_doctor` `fix` (step 3) and reports it under `gates`.
- It never writes settings. When pi-subagents' `subagents.machines.<label>.cwd` does not name the clone, `settings.suggestion` is the exact JSON entry to add. Show it to the user, who adds it to pi's user settings or the project's `.pi/settings.json`. Placement and cleanup need it.

## 3. Doctor, before every batch

Run `remote_workers_doctor` with `machine`, the clone `path` and `fix: true` on every target before a batch of leaves, and again when a machine launch fails. It prints `pass`, `fail`, `warn` or `skip` per check:

| Check | Passes when |
|---|---|
| `reach` | the machine's probe exited 0 and printed its completion marker |
| `pi` | `pi --version` matches home |
| `packages` | every pi package home lists is on the machine at the same version or commit |
| `child-gates` | advisory: `warn` on gate-plan drift or an unreadable plan, `skip` when neither side has a plan command; never fails and never blocks a launch |
| `clone` | the clone is clean, on its default branch, at origin's HEAD |
| `disk`, `load` | as in step 1, with `lanes` already placed |
| `beads-server-mode`, `dolt`, `gitlab`, `sccache` | advisory, `pass`, `warn` or `skip` only: `BEADS_DOLT_SERVER_MODE` set on the machine; the clone's Dolt server (from `.beads/metadata.json`, server mode only) accepts a TCP connect; `ssh -T git@gitlab.aws.dev` answers; `sccache` is on PATH |

The report is advice: the doctor never launches or blocks a launch, and a `fail` is yours to act on.
| `machine-settings` | `warn` only: the machine has no `subagents.machines` cwd (the detail holds the entry to add), the machine is not a Herdr saved machine, or an entry names a label Herdr has not saved |

With `fix`, when `pi` or `packages` differ, it runs `pi update --extensions` on the machine, and `pi update --self` first when the machine's pi is older, then probes and compares again. `fix.changed` lists what the update changed, and `fix.stillBehind` says the machine still differs. When home is the side that is behind, nothing is updated: `fix.homeBehind` tells you to run `pi update --extensions` and `/reload` at home. Do that yourself only if the user asks; no tool updates home.

- `identity.home`, `identity.mismatch` or `identity.unknown` in `fix.error`: the update script checked the host on its own connection and found home, a different host than the one probed, or no readable identity, so nothing was updated. Fix the hc machine entry; never work around it.
- `fix.projectDrift`: project packages differ, and fix does not update them. Trust the clone, then run `pi update --extensions` in it on the machine.

Do not launch while a check fails. A `warn` does not block.

## 4. Launch leaves

The home orchestrator launches each leaf on the machine:

```
subagent({ agent: "<leaf agent>", machine: "<label>", task: "<preamble><brief>" })
```

- `cwd` defaults to the machine's `subagents.machines.<label>.cwd`. A relative `cwd` joins it.
- For `coder`, `mechanic`, `researcher` and `code-reviewer`, launch the twin `<agent>-remote`, such as `code-reviewer-remote`.
  - pi-subagents does not place an agent that loads its own extensions. The twin omits them, so the machine's packages supply them.
  - The remote-workers gate blocks the plain name with a machine, and a twin without one.
- Start every leaf's task with the remote leaf preamble: [references/remote-leaf-preamble.md](references/remote-leaf-preamble.md).
- The leaf runs that machine's pi, packages and credentials. Gate drift is advisory; run step 3 when a leaf misbehaves.
- pi-subagents refuses managed worktrees for machine placement. The leaf creates its own (step 6).

## 5. Brokered delegation

pi-subagents refuses nested delegation from a machine-placed child, so leaves ask instead of spawning.

- **The leaf** calls `contact_supervisor` once with `reason: "need_decision"` and a message holding one `DELEGATE <agent>: <task>` line per helper, each naming a cheap tier, the inputs and the output wanted. Then it waits. pi-subagents adds `contact_supervisor` to every child.
- **The orchestrator** launches the helpers and answers the request with one `subagent_supervisor` `reply`, giving each result or an artifact path. A read-only helper may run on any machine. A writer gets its own worktree and bead.
- Instead, the orchestrator may run the helpers before the leaf and put their output in the leaf's task.

## 6. The leaf's worktree

The leaf's first step creates its own linked worktree under the worktree root, from the fresh default branch, and works only there:

```
git -C <path> fetch origin
git -C <path> worktree add <path>.worktrees/<branch-slug> -b <branch> origin/<default>
```

A repository that uses Worktrunk (`.config/wt.toml`) follows the `worktrunk-worktrees` skill instead. The clone at `path` stays on its default branch and clean, so doctor and later provisions keep passing.

## 7. Test and push from the machine, land at home

The leaf runs the tests and checks in its worktree, commits and pushes its branch from that machine, and opens a draft PR when its brief says so. It never merges. Review, merge and the landing proofs (`delivery_land` where the delivery plugin is installed) run at home.

## 8. Clean up

After the land, `remote_workers_cleanup` with `machine` and the worktree path. It removes only a linked worktree of the clone in `subagents.machines.<label>.cwd`, whose physical path sits under `<clone>.worktrees`. It refuses a symlinked root, the configured cwd itself and any path that resolves to the clone. It never forces: it refuses the main checkout, a dirty worktree and commits that no remote ref holds, and reports `state: "absent"` when the worktree is already gone. Provision again before the next batch so the clone catches up.

## Briefs

A leaf cannot read the home machine's files, `.git/agent-scratch/` included. Everything it needs is in its task text, committed on a branch it fetches, or in a durable carrier both machines read, such as a bead in the shared ledger or a PR comment. A home path in a brief is a bug.

## Beads across machines

The orchestrator owns the bead. A leaf on another machine runs no `bd` writes: it claims, closes and comments on nothing.

- Before you launch the leaf, claim the bead with `bd update <id> --claim`.
- Workers use the fleet's central Dolt server. The `BEADS_DOLT_SERVER_*` variables in `~/.config/fleet/env` select it.
- ctrl stays embedded for repos not yet moved to the server.
- When the clone has a `.beads` directory, provision always runs `bd bootstrap --yes`, in server mode too: there it clones a missing database onto the server.
- The leaf returns its result in its reply. The orchestrator records what matters with `bd comment`.
- The landing step closes the bead. `delivery_land` runs first. Then run the `bd update` and `bd close` commands from its result. They record `metadata.merge_sha`.

Orchestrators on a second host may share one ledger through its Dolt remote. They follow the federated-ledger rules in the `beads-guide` skill's `references/ledger.md`:

- claim with a pull, an immediate push and a re-read
- pull before a close and push after it
- use an actor that names its host
- respect the epic's `remote_workers_host` owner
- add a `bd comment` on the epic at each milestone and at the end.

Check a host's ledger with the `beads_preflight` tool or the `beads-guide` skill's `preflight.py`. Fix its remote as `references/setup.md` says.
