---
description: Run a bounded security decision council with the security advisor and three council advisors
argument-hint: "<question> [--scope ...] [--non-goals ...]"
---

Run a council on the user's question and constraints at the end of this prompt. If the user gave no question, ask for one.

1. Use exactly this roster: `council-security,council-advocate,council-skeptic,council-pragmatist`. Each advisor's brief is the body of `<package>/agents/<advisor>.md`, where `<package>` is this package's install directory.
2. Cap the council at three passes.
3. Frame the question with these parts:
   - the threat model
   - scope and non-goals
   - evidence targets
   - evidence on trust boundaries and data exposure
   - evidence on permission and secret handling, and on failure modes
4. Run the council yourself. Do not type or invoke another slash command.
   - Under Kiro Crew (`spawn_run` is in your tool list): find the `llm-council` skill with `skill_search`, read it, and follow it in **adversarial** mode. The framed question is its target. Each member's task is the skill's adversarial member prompt, opened with `Act as the agent defined in <package>/agents/<advisor>.md`. Pin every member to its own model family as the skill says. Its failure rule holds: drop a failed member; if no member returns, stop and tell the user the council did not run. Do not write a self-review in its place. End with its Chairman step: SHIP, REVISE or REJECT by severity, and the changes needed to reach SHIP.
   - Standalone pi only, without Kiro Crew: load pi-subagents' council guide with `subagent({ action: "guide", options: { topic: "council" } })` and follow it. Set the model on every child, spread over model families. If no child-agent tool runs, write a critique pass labelled **self-review**.
5. Tell the user the roster, each advisor's model and the pass cap.
6. Write the council memo. You alone decide which feedback holds.

Question and options:

$@
