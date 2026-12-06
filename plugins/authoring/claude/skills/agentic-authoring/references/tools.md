# Tools

A tool is a typed function the model calls. Use one for deterministic work the model has to
remember to do. Use one also when prose would walk the model through steps a program can run. The
tool does the work, and the skill keeps the judgment: when to call it and what to do with the result.

## Naming and description

- Name it `<plugin>_<verb>`: `authoring_lint`, `dep_scan`.
- The first line of the description says what the tool does, in at most 120 characters. Code Mode
  lists only that line, and every request carries it. Further lines hold the detail.
- Keep the input schema small, with one short description per parameter. The harness-plugins cap
  is 1500 characters, or 3000 for a Code Mode tool (`bun run descriptions`).

## Behavior

- Return compact text with the summary or verdict on the first line, then the details. Put data a
  script needs in `details` or `structuredContent`.
- Report a failure as an error result: on pi, throw from `execute` or return `isError: true`. A
  failure that returns success text reads as success.
- A tool that guards integrity fails closed: when it cannot decide, it refuses and says why.
- A tool with side effects states its boundary in the description. When it asks for
  confirmation, a setting the user turns on controls the prompt.
- Wrap an existing script as a subprocess when one exists, so its logic and its tests stay where they are.

## Per harness

- pi: `pi.registerTool` with a TypeBox schema, in an extension.
- Claude Code: a plugin supplies tools through an MCP server in `.mcp.json`. When a harness lacks
  the tool, the skill names the script or command that does the same job there.
