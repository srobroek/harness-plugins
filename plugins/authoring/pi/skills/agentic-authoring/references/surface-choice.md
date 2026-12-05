# Choose the surface

Where a piece of guidance lives decides what it costs and how reliably it holds. Two questions
choose the surface: does it have to hold every time, and what does checking it take?

| | Matches on text or arguments | Needs evidence: files, process state | Needs typed work |
| --- | --- | --- | --- |
| Has to hold | a permission rule, or a triggered rule that interrupts | a gate on the tool call | a tool that fails closed |
| Advises | a triggered rule, or skill text | a note added to the tool result | a tool that returns findings |

- A permission rule in the harness settings is the hard boundary: it holds in every approval mode
  and needs no code. Gates and rules add judgment above it.
- A triggered rule fires on a pattern in the text or a tool's arguments. It cannot read files or
  run anything, and it costs nothing until it fires. On pi, harness-kit's rules loader runs the
  `condition` and `scope` triggers. It is defense in depth, never a security boundary.
- A gate runs code before the call: on pi a `tool_call` handler, on Claude Code a `PreToolUse`
  hook. It can read files and run subprocesses. See [gates](gates.md).
- A note on the tool result runs after the call: on pi a `tool_result` handler, on Claude Code a
  `PostToolUse` hook. It suits advice that rides on what just happened, such as a lint report.
- A tool does work the model has to remember to do, or that prose would walk through step by step.
  See [tools](tools.md).

## Text surfaces

| The guidance | Surface |
| --- | --- |
| holds in every session in a repository | the repository `AGENTS.md` |
| holds in every session on the machine | the global `AGENTS.md`, or an always-on rule |
| applies to some files or tasks | a rule with globs, a description or a trigger |
| is a procedure or judgment for one kind of work | a skill |
| needs its own context, tools or model tier | an agent |
| is a workflow the user decides to start | a command |
| is a repeatable multi-step plan tracked in Beads | a formula |

Prefer the cheapest surface that holds: a trigger over an always-on rule, a skill over steering,
a script over prose. Prose that lists deterministic steps belongs in a script or a tool. The text
then keeps only when to run it and how to read the result.
