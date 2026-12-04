---
description: "Beads ledger overview: needs you, agents at work, blocked, feature cards; --map for the Mermaid map"
argument-hint: "[current|epics|all|<bead-id>] [--type T] [--label L] [--steps] [--closed] [--no-prs] [--limit N] [--map]"
---
Call the `beads_overview` tool for a Beads ledger overview.

Map the user's arguments onto its fields:

- Take the flags and their values first: `--type X`, `--label X`, `--stale H`, `--max-nodes N` and `--limit N` each use the word after them.
- The word left over that is not a flag or a flag's value is `scope`. With none left, use the default scope, `current`.
- `--type X` and `--label X` add `X` to `type` and `label`.
- `--steps` and `--closed` set those fields to true.
- `--map` sets `format` to `markdown`, and `--json` sets `format` to `json`.
- `--no-prs` sets `prs` to false.
- `--stale H` sets `stale_hours`, `--max-nodes N` sets `max_nodes`, and `--limit N` sets `limit`.

Arguments: ${@:-none}

Read the compact JSON and write the user a short summary, at most about 30 lines. Never paste the JSON.

- `needs_you` first: each gate, what it waits on and its `resolve` command.
- Agents at work, marking stale ones.
- Blocked beads and what blocks them.
- Feature cards that are in progress or blocked, with their step.
- One line for the rest: counts and recently done.

When `more` shows entries were left out, say so and offer a narrower scope, a type or label filter, or `--limit 0`.

When the user passed `--map`, show the Markdown as it is, with its Mermaid blocks, unchanged.

If you have the Plannotator Inbox (a `plannotator_inbox` tool or the `plannotator-inbox` MCP server), also send what you showed there with `send_message`:

- when this conversation came from an Inbox thread, reply into that thread (`reply_to` its latest message id);
- otherwise post to the thread named "Beads overview · <repo>", with the repo name from the overview's `repo` field.

If the tool reports no current epic, show its list of open epics and ask which one to use, or suggest `epics` or `all`.
