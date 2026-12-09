# agent-researcher

A `researcher` subagent that answers one scoped research question from the
codebase, its docs and the web, with cited observations kept apart from inferences.

## Agent

`researcher` (mode `subagent`, steps 80) takes a question in its brief, or a bead id that
holds one. It:

- reads the narrowest relevant repository paths first and uses `websearch` and
  `webfetch` for external sources, preferring primary sources over summaries;
- spawns no subagents: for a lookup too broad to do itself, it asks its supervisor
  once, as a decision request with one `DELEGATE <agent>: <task>` line per helper
  (under pi-subagents, a `contact_supervisor` call with `reason: "need_decision"`),
  and waits for the one reply;
- cites every material claim with a path and line range or a URL, and marks each as
  an observation or an inference;
- with a bead id, claims the bead, records the finding with `bd comment` and leaves
  the bead open for the dispatcher; without one, returns the answer only;
- edits nothing, changes no bead links, and makes only read-only `gh`/`glab` calls.

Its reply starts with `VERDICT: DONE|BLOCKED` and ends with a fenced `json` block
(`verdict`, `answer`, and optional `bead_id`, `uncertainty`, `notes`), the shape the
delivery plugin's verdict hook parses.

Its permissions are an allowlist: read, grep, glob, the `repomix` skill, Code Mode
(`execute`, for `repomix_pack`), the `lsp_*` tools, shell (for `bd` and forge reads),
`webfetch`, `websearch`, `repomix_pack` (from the repomix plugin, for packing an
external repo to a temp file). It may spawn no subagent. Every other skill is denied,
so the skill listing stays out of its requests. Reads outside the workspace (`external_directory`) ask.

The agent pins no model. It declares the `standard` tier through the
`x-opencode-model-role` request header, so with the model-roles plugin that tier
picks its model; without it the agent inherits the caller's model. Set
`agent.researcher.model` to pin one.

## With delivery

The id stays `researcher`, so beads routing (`execution_agent_type=researcher`)
works with or without delivery. Delivery ships the same agent as a fallback and
skips it when this plugin (`srobroek.agent-researcher`) is installed. If delivery's
copy registers first, this plugin replaces it rather than layering over it, so either load order leaves one
agent.

## MCP tools

`researcher` cannot call MCP tools unless a rule allows them. The `tools` option adds allow rules for MCP tool patterns after the agent's own rules. OpenCode names an MCP tool's permission action `<server>_<tool>`, so `context7_*` allows every tool of the `context7` server and `context7_query-docs` allows one. Characters outside letters, digits, `_` and `-` become `_`.

| Option | Default | Effect |
| --- | --- | --- |
| `tools` | `["context7_*"]` | Context7 is allowed by default. Add MCP patterns such as `aws-mcp_*` for AWS projects; an array replaces the default. `false` or `[]` adds no rules; the agent keeps its fixed allowlist. |

```jsonc
"options": { "tools": ["context7_*", "<server>_<tool>"] }
```

Patterns must name MCP server tools only (`<server>_<tool>`). The option refuses a pattern that could match a tool from a plugin in this repository or from OpenCode itself, such as `dep_*`, `delivery_*`, `quality_*`, `lsp_*` or `opencode_*`, and a pattern that starts with a wildcard, and logs a warning. Only add read-only tools: an allowed MCP tool runs without a prompt. The option refuses a pattern that matches a built-in action (`shell`, `edit`, `write`, `patch`, `external_directory`, `subagent`, `*` and the like) and logs a warning, so it cannot widen file or shell access.

This agent allows `execute`, so it reaches MCP tools through Code Mode; each nested call is checked against the same rules (`packages/core/src/tool.ts:337-339`, OpenCode v2.2.6).

## Pi tools

Pi `researcher` carries no `tools` list, so its tool selection is unset: the child gets Pi's configured defaults plus the extensions it loads explicitly, and it is read-only by prompt. Tools only a parent extension provides, MCP included, are absent in a foreground child; ambient MCP servers reach only runner-launched (background) children. Its prompt expects `web_search`, `fetch_content`, `get_search_content`, and `source_check` from `pi-web-access`. It adds `symbol_search`, `module_report`, `project_report`, `read_symbol`, `read_enclosing`, `ast_grep_search`, `ast_grep_outline`, `lens_diagnostics`, and `pi_lens_activate_tools` from `pi-lens`. `repomix_pack` comes from `@srobroek/pi-repomix`.

Required companion packages: `pi-subagents`, `pi-web-access`, `pi-lens`, and `@srobroek/pi-repomix`. The agent no longer selects `mcp:context7`, because pi-subagents can express an MCP selection only inside the `tools` list, which would reintroduce an allowlist. A foreground researcher with omitted `tools` still gets `context7` from `~/.pi/agent/mcp.json`. Verified with pi-subagents 0.90.0 and Pi's built-in MCP adapter, not pi-mcp-adapter (harness-plugins-pous.6): the child had `mcp__context7__resolve_library_id` and `mcp__context7__query_docs`. Only servers that an ambient parent extension registers with `pi.registerMcpServer()` are absent in a foreground child. A user override that sets an explicit `tools` list must add `mcp:context7` (whole server) or `mcp:context7/<tool>` (one tool).

pi-lens keeps `ast_grep_*` tools inactive until `pi_lens_activate_tools` runs; they are available starting the next turn. The prompt tells the agent not to use `lsp_navigation` mutations or `ast_grep_replace`.

Pi `researcher` has no `write` or `edit`. Its definition sets `output: research.md`, so pi-subagents saves its final reply as `research.md` under the run's artifact directory. To save the report in the project, pass an absolute path as the `output` option of the `subagent` call.

## Kiro Crew

Under Kiro Crew, pi's `subagent` tool is blocked, so these pi launches do not apply.
Crew does not load a pi agent file: a launch that names only the question runs a plain
child, without the researcher's role or its `DELEGATE` rule. The caller runs these steps:

1. Launch: `spawn_run` with `model` set and a self-contained `task`: the body of this
   package's `agents/researcher.md` (everything below its frontmatter), then the question.
   Several independent questions: one `tasks[]` wave, each entry built the same way with
   its own `model`.
2. Wait for the run's completion event. A result with `DELEGATE <agent>: <task>` lines is
   interim, not the report: keep that run's id.
3. Run each helper with `spawn_run` the same way: the helper agent's body, then its task.
   Wait for each helper's completion event.
4. Resume: `spawn_continue` on the original researcher's run id, with the helpers'
   findings. Repeat from step 2 until a result carries no `DELEGATE` line.
5. Save: there is no `output` option, so the caller writes only that finished report to
   the output path.

Research in phases that may rerun uses `workflow_run`; each step's prompt starts with the
same researcher body. Research on a remote host uses `session_create` with `crew` and
`work_item`, from the owner's conductor only, with the same self-contained brief.

## Install
Install the Pi package from npm:

```sh
pi install npm:@srobroek/pi-agent-researcher
```

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/agent-researcher/opencode'
```
OMP installs the agent from the generated OMP directory:

```sh
omp plugin install /path/to/harness-plugins/plugins/agent-researcher/omp
```

This plugin ships no skills, so it is not in the Claude Code marketplace.

This package ships no `*-remote` agent twin: work on a remote host goes through `session_create` with `crew` and `work_item`.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-lens` | yes | code-intelligence tools for the subagent | `pi install npm:pi-lens` |
| `@srobroek/pi-repomix` | yes | the repomix_pack tool | `pi install npm:@srobroek/pi-repomix` |
| `pi-web-access` | yes | web research tools | `pi install npm:pi-web-access` |
