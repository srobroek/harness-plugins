---
name: ratchet
description: "Use for /ratchet: set up and run a measured improvement loop that keeps a change only when the plugin's gate says it beats the best within budgets."
metadata:
  opencode/autoinvoke: false
---

# ratchet

A ratchet run improves a measurable process. Each round makes one change. The plugin measures the
change and decides. You interview the user, apply the changes and call the `ratchet_*` tools. You never
decide whether a round stays.

## Rules

- Obey the gate. Never overrule it.
- Never write `state.json` or `config.json` under `.ratchet/<run>/`. The plugin refuses those writes.
- Edit only the worktree that `ratchet_init` returns. Edit only the change paths.
- Make one idea per round. The analyzer subagent proposes the idea. You apply it.
- Keep test data out of the analyzer's input. The analyzer sees training data only.
- Pass the output of `ratchet_train_view` to the analyzer without changes.
- After `ratchet_attempt` returns, stop calling tools. The measurement runs in the background. The
  session wakes with a gate message.

## Phases

1. **Interview.** Read `references/interview.md`. Ask all questions in one round. Then call
   `ratchet_init` with the answers.
2. **Pilot.** Call `ratchet_pilot`. Show the user the table. The table lists the smallest change that
   each preset detects. It also lists the time and the cost in USD of a round. If the plugin refuses a preset,
   or a preset is too slow, change the preset or the cases.
3. **Approve.** Call `ratchet_approve`. The user answers in the Plannotator Inbox when it is on, else in a pi
   dialog. You never answer for the user. If the user asks for a revision, change the config and ask again. If
   the user aborts, stop. A question that waits in the Inbox can take hours; do not call `ratchet_approve` again
   while it is open.
4. **Rounds.** Follow `references/round.md`. When the gate message names a fired stop rule, stop.
5. **Finish.** Call `ratchet_finish`. Tell the user where `report.md` and the run branch are.

## References

- `references/interview.md`: the setup questions, and how to turn the answers into the config.
- `references/round.md`: the round procedure and the stall classification.
- `references/analyzer-brief.md`: the brief for the analyzer subagent, with its `CHANGE` output schema.
- `references/contract.md`: what a harness prints so that the plugin can measure it.
