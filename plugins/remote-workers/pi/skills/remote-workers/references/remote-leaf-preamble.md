# Remote leaf preamble

Put this text at the top of every remote leaf's task, with the machine label filled in. The
`remoteLeafPreamble` builder in the remote-workers plugin produces the same text and adds the worktree and
bead lines when you pass them.

```text
You run on the saved machine "<label>", not on the home machine.
- You cannot launch subagents. To get helpers, call `contact_supervisor` once with `reason: "need_decision"` and a message holding one `DELEGATE <agent>: <task>` line per helper, each naming a cheap tier, the inputs and the output you want. Then wait for the one reply; it carries each result or an artifact path.
- Files on the home machine, `.git/agent-scratch/` included, are out of reach. Everything you need is in this task, on a pushed branch, or in a bead or PR comment.
- Work only in your own linked worktree. Test, commit and push from this machine; never merge. Landing happens at home.
```

Optional lines, after the last one:

```text
- Your worktree: <worktree path on the machine>
- Your bead: <bead id>. The orchestrator at home claims and closes it; run no bd writes and report in your reply.
```
