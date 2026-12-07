---
description: Run a bounded product decision council with the UX, end-user, advocate and skeptic advisors
argument-hint: "<question> [--scope ...] [--non-goals ...]"
---

Run a council on the user's product question and constraints at the end of this prompt. If the user gave no question, ask for one.

1. Before you orchestrate, load the council protocol. Under Kiro Crew (`spawn_run` is in your tool list), find the `llm-council` skill with `skill_search` and read it. On standalone pi, read pi-subagents' `council-mode` skill.
2. Follow the protocol you loaded, with its required references. Do not type or invoke another slash command. Under Kiro Crew, launch the advisors with `spawn_run`, one task each with its own `model`, and open each brief with `Act as the agent defined in <package>/agents/<name>.md`. Resolve `<package>` per advisor, because the roster spans two packages: `council-ux` and `council-user` ship in this design package (this prompt's install directory, `@srobroek/pi-design`); `council-advocate` and `council-skeptic` ship in the debate package (`@srobroek/pi-debate`, beside this one; `skill_search` for `debate` shows its path). Check that each agent file exists before you launch. If the debate package is not installed, tell the user which advisors are missing and stop; never brief an advisor from a file you have not read.
3. Use exactly this roster: `council-ux,council-user,council-advocate,council-skeptic`.
4. Cap the council at three passes.
5. Frame the question with these parts:
   - the product or UI decision, and who it is for
   - scope and non-goals
   - evidence targets
   - evidence on the users and the tasks the decision touches: research, analytics, journeys, support notes
   - evidence on the design system and the current surface: tokens, components, `DESIGN.md`, rendered-surface reports
6. Tell the user the roster, the known context modes and the pass cap.
7. Ask every advisor for an independent assessment. Each advisor challenges the framing and cites evidence.
8. Run the independent first pass with the council protocol.
9. Synthesize the reports. Cross-examine only disputed claims and missing proof.
10. Write the council memo. You alone decide which feedback holds.

Question and options:

$@
