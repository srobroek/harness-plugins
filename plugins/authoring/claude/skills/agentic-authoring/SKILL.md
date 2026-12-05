---
name: agentic-authoring
description: Use when writing, reviewing or auditing a skill, agent, AGENTS.md, rule, plugin, extension, tool, gate, command or Beads formula for Claude Code or pi.
---

# Agentic authoring

Agentic tooling is the text and code that steers a model. It includes skills, agents, steering
files, rules, plugin and extension code, tools, gates, commands and formulas. This skill holds the
standard they share, and each kind gets one reference.

## Choose the surface, then the reference

Decide where the guidance lives before you write it.

The [surface choice](references/surface-choice.md) reference maps each need to a surface: steering,
a rule, a skill, a tool, a gate, a command or an agent.

| Writing | Reference |
| --- | --- |
| a skill: `SKILL.md`, its references and scripts | [skills](references/skills.md) |
| a subagent definition | [agents](references/agents.md) |
| `AGENTS.md`, `CLAUDE.md` or a rule | [steering](references/steering.md) |
| a plugin, a package or an extension module | [plugins](references/plugins.md) |
| a tool the model calls | [tools](references/tools.md) |
| a gate that blocks a call, and its refusal | [gates](references/gates.md) |
| a slash command or a prompt template | [commands](references/commands.md) |
| a Beads formula | [formulas](references/formulas.md) |
| an audit of existing steering | [audit](references/audit.md) |

## Where the source lives

Edit the source, never an installed or generated copy:

- chezmoi owns machine-wide configuration: the global `AGENTS.md`, harness settings, MCP servers, and
  user skills, agents and extensions. Edit its source files with the `chezmoi-editor` skill when it is installed.
- The `srobroek/harness-plugins` repository owns installable packages: skills, agents, formulas and
  extension code. Its build writes every harness tree from the sources.
- A project owns its own steering and configuration: `AGENTS.md`, `.pi/` and `.claude/`.

[references/plugins.md](references/plugins.md) says how a change reaches a running session.

## Writing style

The style applies to every kind, and to this skill:

- Write in a normal tone. Current models follow a plain instruction; capitals and `CRITICAL` or `MUST`
  markers make them overtrigger.
- Give the reason in one clause when it is not obvious. The model then applies the rule to cases the text does not list.
- Describe the goal and the constraints, and let the model plan the steps.
- Put deterministic work (parsing, counting, validating) in a script or a tool. The text says when
  to run it and how to read its output.
- Leave out instructions to verify the work or to always run the tests. Current models check their own work, and such instructions make them over-verify.
- Draw decision boundaries: name what may proceed without asking and what needs approval, in place of a blanket "always ask".
- Show the wanted form with a positive example instead of a list of what to avoid.
- Keep descriptions short and make them say when to use the item; every request lists them.

[references/style.md](references/style.md) has examples for each point and the vendor guidance behind them.

## Precedence

When guidance conflicts, a higher layer wins:

1. the harness or system prompt, then the user's request, which cannot override a system or
   harness constraint
2. the repository `AGENTS.md` or `CLAUDE.md`
3. the global `AGENTS.md` and the always-on rules
4. rules that a task or a file triggers
5. skills
6. agent prompts

A lower layer adds to the layers above it and never overrides them. When a lower layer needs
different behavior, change the higher layer.

## Lint

`authoring_lint` checks skills, pitfalls files, references, agents, rules and `AGENTS.md` or
`CLAUDE.md` files against these rules. On pi, auto-lint adds the errors to the result of each
`write` or `edit` of such a file. Errors break a repository check, so fix them. Warnings flag
emphasis, hedges and model names. Fix each one unless the word is quoted or is itself the subject.
In harness-plugins, `bun run steering`, `descriptions`, `pitfalls` and `agent-roles` run the same
rules over every plugin. Claude Code has no `authoring_lint`, and those checks take its place.

## Beads and SpecKit

For Beads work, molecules and the `bd` commands, load the `beads-guide` skill. For SpecKit specs,
plans and tasks, load the speckit skills (`speckit-setup`, `speckit-ledger`, `speckit-bugfix`).
[references/formulas.md](references/formulas.md) covers only the authoring of a formula file.

## Pitfalls

Known failures and their fixes: [references/pitfalls.md](references/pitfalls.md).
