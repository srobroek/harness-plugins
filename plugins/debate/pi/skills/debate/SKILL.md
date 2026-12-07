---
name: debate
description: Use to stress-test an architectural decision, technology choice or feature proposal from both sides before committing.
---
# Debate

Analyze and debate the topic from the user request.

Answer an already-specified request directly. Ask only for missing context that changes the decision; use the `grilling` skill when a deeper interview is warranted.

## Process

### Phase 0: Context questions

Infer decision type and scope from the request and available evidence. Ask about unresolved constraints only, in one round through the channels in the `grilling` skill's **Asking questions** section (your preferred question tool, otherwise chat), with a recommended answer for each. Research when requested or when current facts are material. Do not require the user to choose an agent strategy.

### Phase 1: Decomposition

Choose only the investigation angles material to the request: user need, simpler alternatives, reversibility, implementation or operational cost.

### Phase 2: Research (conditional)

Research inline for bounded questions. For multiple independent investigations that warrant delegation, launch one parallel batch with a scoped brief per angle. Codebase-aware work uses repository evidence; isolated analysis does not import local project assumptions. If delegation is unavailable, research inline and disclose the lack of an independent reader.

### Phase 3: Main analysis

Synthesize into structured sections:
- **Problem Validation** -- is the problem real and worth solving?
- **Pros** -- with evidence strength (strong / moderate / weak)
- **Cons** -- with severity (blocker / major / minor)
- **Tradeoffs** -- what you gain vs. what you give up
- **Alternatives** -- "Do nothing" is always first; "Simplest viable approach" is always second
- **Overengineering Assessment** -- answer these five questions:
  1. Would doing nothing solve the problem adequately?
  2. What is the simplest thing that could possibly work?
  3. Which part of this solution is solving a problem we don't have yet?
  4. If we had to ship this in 48 hours, what would we cut?
  5. How hard is this to undo if we're wrong?
- **Reversibility** -- one-way door, two-way door, or reversible with cost

### Phase 4: Devil's advocate

For an ordinary request, present the strongest counterargument directly. For a consequential or contested decision -- hard to reverse, or involving architecture, technology or security choices -- use an independent council instead of a single critic.

Run the council yourself; a slash command typed in your reply does not run. Use `council-advocate,council-skeptic,council-pragmatist` by default; choose `council-architect,council-advocate,council-skeptic,council-pragmatist` for architecture, or `council-security,council-advocate,council-skeptic,council-pragmatist` for security. Each advisor's brief is the body of `<package>/agents/<advisor>.md`, where `<package>` is this package's install directory. Cap the council at three passes.

Give the council the proposal, your finished Phase 3 two-sided analysis, constraints, evidence targets, scope and non-goals. Ask each advisor to make an independent assessment, challenge the analysis rather than accept it, and cite evidence. Tell the user the roster, each advisor's model and the pass cap. Treat the council memo as evidence for your synthesis, not as your framing or verdict; the debate remains yours.

1. Under Kiro Crew (`spawn_run` is in your tool list): find the `llm-council` skill with `skill_search`, read it, and follow it in **adversarial** mode. The target is your Phase 3 analysis with the proposal and constraints. Each member's task is the skill's adversarial member prompt, opened with `Act as the agent defined in <package>/agents/<advisor>.md`, where `<package>` is this package's install directory. Pin every member to its own model family as the skill says. Its failure rule holds: drop a failed member; if no member returns, tell the user the council did not run and do not write a self-review in its place. Its Chairman verdict (SHIP, REVISE or REJECT by severity) is the council memo.
2. Standalone pi only, without Kiro Crew: load pi-subagents' council guide with `subagent({ action: "guide", options: { topic: "council" } })` and follow it. First pass: one parallel batch, one child per advisor, none seeing another's reply, each with its own model, spread over model families. Cross-examine only disputed claims and missing proof with the advisor who made the claim. Stop at the pass cap. If no child-agent tool can run the council, or an advisor fails, run a separate critique pass and label it **self-review**, not independent evidence.
3. You alone decide which feedback holds.

### Phase 5: Synthesis

Merge the main analysis with the devil's advocate critique:
- Incorporate valid criticisms; note deflected points with reasoning
- Calibrate confidence: High (75-95%), Medium (40-74%), Low (10-39%)
- Produce a conditional verdict: "This makes sense IF... It does NOT make sense IF..."

Offer additional rounds only when an unresolved tradeoff warrants discussion. Ask them the same way: one question per open tradeoff, usually `show_options` with the alternatives' pros and cons and the verdict's pick as the recommendation. When an answer opens dependent decisions, hand off to the `grilling` skill. If your preferred question tool was used, close the round with it.

### Phase 6: Save

Save to `research/debate-<slug>.md` only when the user requests a file; otherwise return the report in chat.

## Rules

- YAGNI is the default stance. Burden of proof is on complexity.
- "Do nothing" is mandatory and must be taken seriously.
- An independent critique receives the finished analysis, not raw research.
- Verdict is ALWAYS conditional, never binary.
- Overengineering assessment must be substantive, not perfunctory.
