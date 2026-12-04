---
description: "Beads ledger overview: needs you, agents at work, blocked, a map of epics and features, feature cards"
argument-hint: "[current|epics|all|<bead-id>] [--type T] [--label L] [--steps] [--closed] [--no-prs]"
allowed-tools: Bash(python3 ${CLAUDE_PLUGIN_ROOT}/skills/beads-guide/overview.py:*)
---
Run the read-only Beads ledger overview script from the project directory, passing the user's arguments through unchanged:

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/skills/beads-guide/overview.py" $ARGUMENTS
```

The script picks the current epic from the claim of `$BEADS_ACTOR` or `$BD_ACTOR`. Without a claim, it uses the bead that a `<harness>/agent/<bead-id>` branch names. When neither names one, it exits 3 and lists the open epics: show that list and ask which one to use, or suggest `epics` or `all`. Any other non-zero exit is an error: show its message.

Show the overview to the user as it is: the Markdown, with its Mermaid blocks, unchanged.

If you have the Plannotator Inbox (a `plannotator_inbox` tool or the `plannotator-inbox` MCP server), also send the overview there with `send_message`, body unchanged:

- when this conversation came from an Inbox thread, reply into that thread (`reply_to` its latest message id);
- otherwise post to the thread named "Beads overview · <repo>", with the repo name from the overview's second line.
