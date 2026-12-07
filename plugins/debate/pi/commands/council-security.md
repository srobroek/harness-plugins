---
description: Run a bounded security decision council with the security advisor and three council advisors
argument-hint: "<question> [--scope ...] [--non-goals ...]"
---

Run a council on the user's question and constraints at the end of this prompt. If the user gave no question, ask for one.

1. Read each advisor's brief: the body of `agents/<advisor>.md` in this package.
2. Run the council yourself with the steps below. Do not type or invoke another slash command.
3. Use exactly this roster: `council-security,council-advocate,council-skeptic,council-pragmatist`.
4. Cap the council at three passes.
5. Frame the question with these parts:
   - the threat model
   - scope and non-goals
   - evidence targets
   - evidence on trust boundaries and data exposure
   - evidence on permission and secret handling, and on failure modes
6. Tell the user the roster, each advisor's model and the pass cap.
7. Ask every advisor for an independent assessment. Each advisor challenges the framing and cites evidence.
8. Run the independent first pass as one parallel batch, one child per advisor. Under Kiro Crew, use one `spawn_run` call with `tasks[]`: one task per advisor holding its brief and the framed question, each with its own `model`. Set the model on every child and spread the advisors over model families, at least one on a family other than yours. Standalone pi only, without Kiro Crew: use pi-subagents' `subagent` tool and its council guide, `subagent({ action: "guide", options: { topic: "council" } })`. If no child-agent tool runs, write a critique pass labelled **self-review**.
9. Synthesize the reports. Cross-examine only disputed claims and missing proof, as a follow-up to the advisor who made the claim (`spawn_continue` under Kiro Crew).
10. Write the council memo. You alone decide which feedback holds.

Question and options:

$@
