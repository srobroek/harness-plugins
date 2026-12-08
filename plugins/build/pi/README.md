# build

An `external-repo-worker` subagent for work in a repository outside the caller's
project.

## Agent

`external-repo-worker` (mode `subagent`, steps 150) is for a task that names a repo URL,
`org/name` or an external checkout path. It:

- clones into a unique `mktemp -d /tmp/agentic/external-repos/<repo>-XXXXXX`
  checkout (or uses the exact path the parent gives), and refuses to work inside
  the caller's repository tree;
- reads the target's own `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `README.md`
  and tooling before editing, and does not import the caller's conventions;
- makes the bounded change, runs the target's verification, and reports changed
  files and the check result;
- commits, pushes or opens a PR only when the parent delegated that, and keeps
  internal ids (beads, agents, gates) out of text written to an external repo.

It may read, search, edit, run shell commands, search the web and pack a repo with
`repomix_pack` (from the repomix plugin); it may not spawn subagents. Its checkouts live outside the project, so OpenCode asks for
`external_directory` access unless your config allows `/tmp/agentic/**`.

Converted from the omp-plugins `build` agent with `scripts/convert-agent.ts`. The
agent pins no model. It declares the `standard` model tier through the
`x-opencode-model-role` request header, so with the model-roles plugin the `standard`
tier picks its model. Without it the agent inherits the caller's model; set
`agent.external-repo-worker.model` to pin one.

## Kiro Crew

Kiro Crew does not run this agent file, and it blocks pi's `subagent` tool. For the same job
there, start one `spawn_run` child with an explicit `model` and put the agent's rules in the
task: the repo URL or path, a fresh `mktemp -d` checkout outside the caller's tree, the target's
own conventions and checks, and whether it may commit, push or open a PR. The agent's
frontmatter (`subagentOnlyExtensions`, `skills`, `inheritProjectContext`, `inheritSkills`)
applies only to standalone pi with pi-subagents. A `spawn_run` child is a normal pi session
with the session's own extensions, skills and MCP servers.

## Pi tools

Pi `external-repo-worker` carries no `tools` list, so its tool selection is unset: the child gets Pi's configured defaults plus the extensions it loads explicitly. Tools only an ambient parent extension provides are absent in a foreground child. Verified 2026-12 (pi-subagents 0.90.0, harness-plugins-pous.6): a foreground local child with omitted `tools` gets the `mcp__context7__*` tools from `~/.pi/agent/mcp.json`. Only servers registered by an ambient parent extension (`pi.registerMcpServer()`) are absent in a foreground child. An explicit `tools` list must name `mcp:context7` for the whole server, or `mcp:context7/<tool>` for one tool. It expects `symbol_search`, `module_report`, `project_report`, `read_symbol`, `read_enclosing`, `ast_grep_search`, `ast_grep_outline`, `lens_diagnostics`, and `pi_lens_activate_tools` from required companion `pi-lens`, `web_search`, `fetch_content`, `get_search_content`, and `source_check` from required companion `pi-web-access`, and `repomix_pack` from required companion `@srobroek/pi-repomix`. On standalone pi, `pi-subagents` is required for the subagent runtime; Kiro Crew uses `spawn_run` instead. The agent no longer selects `mcp:context7`; with `tools` omitted the child still gets it from `mcp.json` (harness-plugins-pous.6). Under Kiro Crew, `~/.pi/agent/mcp.json` is empty on work hosts: Crew passes its `context7` server to the pi session instead, under the same `mcp__context7__*` names, so use those tools if connected and do not assume a pi-subagents child gets them.

pi-lens keeps `ast_grep_*` tools inactive until `pi_lens_activate_tools` runs; they are available starting the next turn. This agent's prompt does not use `lsp_navigation` or `ast_grep_replace`.

## Install
Install the Pi package from npm:

```sh
pi install npm:@srobroek/pi-external-repo-worker
```

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/build/opencode'
```
OMP installs the agent from the generated OMP directory:

```sh
omp plugin install /path/to/harness-plugins/plugins/build/omp
```

This plugin ships no skills, so it is not in the Claude Code marketplace.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-subagents` | no | the subagent tool in standalone pi; Kiro Crew uses spawn_run | `pi install npm:pi-subagents` |
| `pi-lens` | yes | code-intelligence tools for the subagent | `pi install npm:pi-lens` |
| `pi-web-access` | yes | web search and fetch tools for the subagent | `pi install npm:pi-web-access` |
| `@srobroek/pi-repomix` | yes | repository packing for the subagent | `pi install npm:@srobroek/pi-repomix` |
