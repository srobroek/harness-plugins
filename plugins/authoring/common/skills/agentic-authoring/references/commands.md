# Commands

A command is a prompt or an action the user starts with `/name`. The model does not run a
command on its own, so a command fits a workflow the user decides to start. Work the model has to
do by itself belongs in a tool or a skill.

## Prompt commands

A prompt command is a Markdown file whose body is sent as the user's message:

```markdown
---
description: Review the staged changes for one focus area
argument-hint: "[focus]"
---

Review the staged changes with a focus on $ARGUMENTS. Report findings as `path:line` with one line each.
```

- Claude Code reads `commands/<name>.md` from a plugin, namespaced as `/<plugin>:<name>`, and
  `.claude/commands/` in a project.
- pi reads prompt templates from `prompts/` in a package, `.pi/prompts/` or the user's agent
  directory. A harness-plugins tree ships them from `commands/`.
- Both fill `$ARGUMENTS` with all the arguments and `$1`, `$2` with one each.
- The description shows in the command list; keep it to one line that says what the command does.
- Write the body the way a user would ask, with the decision boundaries of the work. The writing
  style of a skill applies.

## Code commands

On pi, `pi.registerCommand` runs extension code when the user types the command. It fits session
control (start, stop, switch a mode) and actions that need the UI. The model cannot call it, so
anything the model needs too is also a tool.

## Skills as commands

A user can start a skill as a command too. For a skill that runs only on the user's word, set
`disable-model-invocation: true` in its frontmatter. The skill then leaves the model's list and
works as a command alone.
