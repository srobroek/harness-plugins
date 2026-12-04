---
description: "Beads ledger overview: needs you, agents at work, blocked, a map of epics and features, feature cards"
argument-hint: "[current|epics|all|<bead-id>] [--type T] [--label L] [--steps] [--closed] [--no-prs]"
---
Call the `beads_overview` tool for a Beads ledger overview.

Map the user's arguments onto its fields:

- Take the flags and their values first: `--type X`, `--label X`, `--stale H` and `--max-nodes N` each use the word after them.
- The word left over that is not a flag or a flag's value is `scope`. With none left, use the default scope, `current`.
- `--type X` and `--label X` add `X` to `type` and `label`.
- `--steps`, `--closed` and `--json` set those fields to true.
- `--no-prs` sets `prs` to false.
- `--stale H` sets `stale_hours`, and `--max-nodes N` sets `max_nodes`.

Arguments: ${@:-none}

Show the overview to the user as it is: the Markdown, with its Mermaid blocks, unchanged.

If you have the Plannotator Inbox (a `plannotator_inbox` tool or the `plannotator-inbox` MCP server), also send the overview there with `send_message`, body unchanged:

- when this conversation came from an Inbox thread, reply into that thread (`reply_to` its latest message id);
- otherwise post to the thread named "Beads overview · <repo>", with the repo name from the overview's second line.

If the tool reports no current epic, show its list of open epics and ask which one to use, or suggest `epics` or `all`.
