# Formulas

A Beads formula is a TOML template that `bd` turns into a molecule: a root issue with one child
per step. This reference covers writing the file. For pouring, bonding and working molecules, and
for the `bd` commands, load the `beads-guide` skill.

## The file

```toml
formula = "<name>"
description = "<what one run delivers>, for {{title}}"
type = "workflow"
version = 1

[vars.title]
description = "The name used in every step title"
required = true

[[steps]]
id = "design"
title = "design {{title}}"
type = "task"
labels = ["<name>:design"]
metadata = { execution_agent_type = "<agent>" }
description = "<What the step delivers and when it is done.>"

[[steps]]
id = "implement"
title = "implement {{title}}"
type = "task"
needs = ["design"]
description = "<...>"
```

- A variable has a `description`, and either `required = true` or a `default`; `enum` lists the
  allowed values. `condition = "{{var}} == yes"` drops a step for the other value.
- `needs` orders the steps. A step whose work is its children stays open until they close, so
  it needs no wait of its own.
- `metadata.execution_agent_type` names the subagent that works the step. Name an agent that the
  plugin or a global package ships. The Beads routing gate routes the step by this name.
- A fixed label per step (`<name>:<step>`) lets `bd ready --label` list one step across molecules.

## Step descriptions

An agent reads the step description when it claims the step, so the writing style applies. Give
the goal, what done looks like, and the decision boundaries. Say what closes the step. When other
work can cover the step, name that work.

## In harness-plugins

Formulas live in `plugins/<name>/common/formulas/<name>.formula.toml`. A tool of the plugin copies
them into `.beads/formulas/` in the session's store. On Claude Code, the user copies the file there.
`tests/formulas.test.ts` checks every formula's text against the steering rules and its agent
names against the routing gate.
