---
name: beads-guide
description: "Use for Beads: planning beads or deps, stubs, closing evidence, init, BEADS_DIR, lock busy, preflight, hygiene, overview."
---

# Beads guide

This guide routes. Before you answer or act, read the matching reference beside this file,
in this same turn, and every other row the task spans. Answer from the reference, not from
this table. Scripts named in a reference sit in this skill's directory.

| Situation | Read |
| --- | --- |
| A repo without `.beads/`, ledger clones, git/Dolt remotes, or `no beads database found` | [references/setup.md](references/setup.md) |
| `BEADS_DIR` or a ledger outside the checkout ([Project ledger store](https://github.com/srobroek/harness-plugins/blob/main/plugins/beads/README.md#project-ledger-store)) | [references/setup.md](references/setup.md) |
| Starting ledger work, or asked for a beads preflight (read-only readiness checks) | [references/preflight.md](references/preflight.md) |
| Creating, planning or bulk-editing beads: acceptance, metadata, routing, deps | [references/ledger.md](references/ledger.md) |
| A task that depends on another workstream's unfinished work: contracts, stubs, swap beads, soft blocks | [references/ledger.md](references/ledger.md) |
| Closing or reviewing a bead: the evidence a close needs | [references/evidence.md](references/evidence.md) |
| Auditing the ledger: status, stale or closable beads, wrong epic or feature, wrong dependencies, spec drift, ledger hygiene | [references/hygiene.md](references/hygiene.md) |
| `lock busy`, `workspace gate busy` or a failed `bd dolt pull`/`push` | [references/contention-retry.md](references/contention-retry.md) |

To see what needs the user, which agents work on what, what is blocked, and a map of an epic's features and tasks, call the `beads_overview` tool on OpenCode and pi. On Claude Code, run `python3 <this skill's directory>/overview.py --compact [scope]`. The scope is `current` (the default), `epics`, `all` or a bead id. The tool returns compact JSON: read it and summarise, never paste it. Narrow the scope or filter by type or label before you raise `limit`, and ask for `format: "markdown"` (`--map`) only when the user wants the map. The overview is read-only. Post it to the user's Plannotator Inbox only when the user asked for it or ran `/beads-overview`.

When a `bd` command is refused, the ledger is busy, a claim lapses or a bead lands in the wrong ledger, read [references/pitfalls.md](references/pitfalls.md).

## Actor attribution

The beads plugin starts every subagent shell call with `unset BEADS_ACTOR; export BD_ACTOR='opencode/<host>/<root-session>/<agent>/<session>'`. Run `bd` bare; the actor is already yours. Main sessions get no prefix and set `BEADS_ACTOR` themselves. An actor you set later in the command wins (`--actor`, then `BEADS_ACTOR`, then `BD_ACTOR`). The actor gate only warns when a subagent command ends with no actor; main sessions are not checked.
