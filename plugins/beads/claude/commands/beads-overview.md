---
description: "Beads ledger overview: needs you, agents at work, blocked, feature cards; --map for the Mermaid map"
argument-hint: "[current|epics|all|<bead-id>] [--type T] [--label L] [--steps] [--closed] [--no-prs] [--limit N] [--map]"
allowed-tools: Bash(python3 ${CLAUDE_PLUGIN_ROOT}/skills/beads-guide/overview.py:*)
---
Run the read-only Beads ledger overview script from the project directory, with `--compact` before the user's arguments, unchanged:

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/skills/beads-guide/overview.py" --compact $ARGUMENTS
```

The script picks the current epic from the claim of `$BEADS_ACTOR` or `$BD_ACTOR`. Without a claim, it uses the bead that a `<harness>/agent/<bead-id>` branch names. When neither names one, it exits 3 and lists the open epics: show that list and ask which one to use, or suggest `epics` or `all`. Any other non-zero exit is an error: show its message.

Read the compact JSON and write the user a short summary, at most about 30 lines. Never paste the JSON.

- `needs_you` first: each gate, what it waits on and its `resolve` command.
- Agents at work, marking stale ones.
- Blocked beads and what blocks them.
- Feature cards that are in progress or blocked, with their step.
- One line for the rest: counts and recently done.

When `more` shows entries were left out, say so and offer a narrower scope, a type or label filter, or `--limit 0`.

When the user passed `--map`, the script prints Markdown instead: show it as it is, with its Mermaid blocks, unchanged.

If you have the Plannotator Inbox (a `plannotator_inbox` tool or the `plannotator-inbox` MCP server), also send what you showed there with `send_message`:

- when this conversation came from an Inbox thread, reply into that thread (`reply_to` its latest message id);
- otherwise post to the thread named "Beads overview · <repo>", with the repo name from the overview's `repo` field.
