# Agents

An agent is a subagent definition: frontmatter that sets its description, tools and model, and a
body that becomes its system prompt. The parent sees the description when it picks an agent; the
body loads when the agent is spawned.

## Where agents live

- Claude Code reads `agents/<name>.md` from a plugin, `.claude/agents/` or `~/.claude/agents/`.
- pi runs agents through pi-subagents, from a package's `agents/` or the user's agent directory.
  Under Kiro Crew, pi's `subagent` tool is blocked and a pi agent file is not loaded: spawn with
  `spawn_run` (one child, or `tasks[]` for parallel children, each with its model set), use
  `workflow_run` for multi-phase work that reruns steps, and from the owner's conductor
  `session_create(crew=..., work_item=...)` for work on a remote host. Put the agent's body in the
  brief.
- In harness-plugins, write `plugins/<name>/agents.src/<id>.md` in the OpenCode form. The build
  composes `common/agents/<id>.opencode.md` and translates it to `<id>.claude.md`, `<id>.pi.md` and
  `<id>.omp.md`; those files are output. A `{{include <fragment>}}` line inlines
  `lib/src/<fragment>.md`, and `{{include shared/<id>}}` inlines a body several plugins share.

## Frontmatter

- The description says what the agent does, when the parent spawns it and where its job ends, in at
  most 150 characters in harness-plugins. An agent that only a pipeline spawns by name needs a few words.
- Give the agent the tools its role needs and no more. A reviewer reads, and an implementer also writes.
- The pi translation drops each tool that has no pi counterpart. An agent that only OpenCode
  permissions restrict needs a `.pi.md` variant or an explicit tool list.
- In harness-plugins, pin no model. Name a model-roles tier (`cheap`, `standard`, `strong`,
  `reviewer`, `orchestrate`) in the `x-opencode-model-role` request header. On pi, the model comes
  from `subagents.agentOverrides.<name>.model` in the user's settings. Only `delivery` keeps fallback models.
- In harness-plugins, set `steps` to a positive integer. `bun run agent-roles` checks the tier, the
  model and `steps`. The `authoring_lint` tool runs these checks only on `agents.src/` and
  `common/agents/` in a repository with a `harness-kit.json`. On any other agent it checks the
  frontmatter and the description length.
- Each skill in the `skills:` list of a pi agent ships in the agent's plugin or in a global pi
  package, as `scripts/pi-agents.test.ts` checks. The pi-subagents runner drops an unknown name without a message.

## Body

- Open with the role in one sentence and the scope boundary in another.
- Give the task and its decision boundaries. Say what the agent settles alone, what goes back to
  the parent, and what belongs to another agent.
- Put the constraints of the task in the body or in the spawn prompt. No hook supplies them.
- Leave out generic advice on being an agent, which the harness gives already. Leave out
  instructions to verify or to spawn a verifier.
- End with the output contract: the first line of the reply (a verdict from a fixed set), sections
  that appear only when non-empty, evidence as `path:line`, and a length cap. Tell the agent to
  reference code and diffs by location instead of reprinting them.

## Template

```markdown
---
description: "<what it does>; <when to spawn it>; <where its job ends>."
mode: subagent
steps: 40
request:
  headers:
    x-opencode-model-role: standard
permissions:
  - action: "*"
    resource: "*"
    effect: deny
  - action: read
    resource: "*"
    effect: allow
---

You are <role>. <Scope boundary.>

## Task

<The goal, the inputs the parent passes, and the decision boundaries.>

## Output

Begin your reply with `VERDICT: PASS`, `VERDICT: PARTIAL` or `VERDICT: FAIL` and one line of why.
Then list findings as `path:line` with one line each; leave out a section that is empty. Stay under
<N> words.
```
