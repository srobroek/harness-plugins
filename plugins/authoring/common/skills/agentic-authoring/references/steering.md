# Steering

Steering is the text a harness puts in front of the model without a task asking for it: `AGENTS.md`
and `CLAUDE.md` files and rules. It costs tokens in every session, so it holds only what applies to
every session in its scope.

## Files and what loads them

| File | Loaded by | Scope |
| --- | --- | --- |
| repository `AGENTS.md` | pi, from the working directory and each parent | the repository |
| repository `CLAUDE.md` | Claude Code, and pi when no `AGENTS.md` sits beside it | the repository |
| `~/.pi/agent/AGENTS.md` | pi | every session on the machine |
| `~/.claude/CLAUDE.md` | Claude Code | every session on the machine |
| always-on rule | the rules loader, in full | every session |
| rule with `description` or `globs` | the rules loader, as one index line | read when relevant |
| rule with a trigger (`condition`, `scope`) | the rules loader, when the trigger matches | the matching call or text |

Keep one source for the steering of a repository. Write `AGENTS.md`, and give Claude Code a
`CLAUDE.md` that imports it with an `@AGENTS.md` line.

The pi harness has no rules resource of its own. A harness-plugins package that ships
`common/rules/` gets the `_kit/rules.ts` loader from harness-kit. The loader adds a system prompt
section with each always-on rule in full and one index line for each other rule.

## Precedence

When guidance conflicts, a higher layer wins:

1. the harness or system prompt, then the user's request, which cannot override a system or
   harness constraint
2. the repository `AGENTS.md` or `CLAUDE.md`
3. the global `AGENTS.md` and the always-on rules
4. rules that a task or a file triggers
5. skills
6. agent prompts

A lower layer adds to the layers above it and never overrides them. A rule, skill or agent that
needs different behavior gets it by a change to the higher layer, so the two never contradict.

## What goes where

- Repository `AGENTS.md`: the commands, the layout and the conventions an agent needs for any
  change in this repository, and which files are generated.
- Global `AGENTS.md` and always-on rules: standards that hold in every repository, such as the
  shell the user runs, the secrets policy and the guard standard. Keep each one short and point
  to the skill that holds the detail.
- A rule with a description, globs or a trigger: guidance that applies to some tasks or files.
  A trigger is the cheapest surface, at zero tokens until it fires.
- A skill: procedures and judgment for one kind of work, loaded on demand.

## Write a steering line

- Write each line as an instruction the agent can act on, in a normal tone. Add the reason in one
  clause when it is not obvious.
- State a boundary as what may proceed and what needs approval.
- Leave out what a tool, a gate or a check already enforces; name the check instead.
- Keep changing state, such as a date, a count or a status, out of steering. It changes the system
  prompt and breaks the provider's prompt cache. Put such state in a tool result or a message.
- Prefix a rule file with its plugin's name (`<plugin>-<topic>.md`), so two packages cannot ship the same rule name.

## Rule template

```markdown
---
name: <plugin>-<topic>
description: <when the rule applies, in one short line>
globs: ["<optional file glob>"]
---

<The rule: instructions, each with its reason in one clause where needed.>
```

Set `alwaysApply: true` in place of `description` and `globs` for a rule that every session needs.
