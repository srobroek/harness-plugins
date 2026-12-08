# agent-mechanic

A lean `mechanic` subagent for mechanical edits: renames, bulk edits, formatting and
moving code, where the caller has already decided the change.

## Agent

`mechanic` (mode `subagent`, steps 60):

- does exactly the described change, with no redesign or unrelated cleanup;
- finds every occurrence first, including imports, tests and docs;
- runs the check the caller names, or the repository's obvious test or typecheck;
- stops and reports anything that is not purely mechanical;
- replies with `VERDICT: DONE|PARTIAL|BLOCKED`, the changed paths and the check result,
  in at most 120 words.

It may `read`, `grep`, `glob`, `edit` (which covers `write` and `patch`) and run
`shell`. It may load skills from the `lang-*`, `quality-*` and `toolchain-*` families
that OpenCode allows it, only for how to do the change in that language. Code Mode
(`execute`) and subagents are denied. Its rules also deny questions and web access, so
its requests carry no tool catalog. `.env` reads and `external_directory` ask. It declares the `cheap` model
tier through the `x-opencode-model-role` request header, so with the model-roles plugin
that tier picks its model; without it the agent inherits the caller's model.

## Pi tools

Pi `mechanic` carries no `tools` list, so its tool selection is unset: the child gets Pi's configured defaults plus the extensions it loads explicitly. Tools only an ambient parent extension provides are absent in a foreground child; MCP servers configured in `mcp.json`, such as `context7`, are present. Verified 2026-12 (pi-subagents 0.90.0, harness-plugins-pous.6): a foreground local child with omitted `tools` gets the `mcp__context7__*` tools from `~/.pi/agent/mcp.json`. Only servers registered by an ambient parent extension (`pi.registerMcpServer()`) are absent in a foreground child. An explicit `tools` list must name `mcp:context7` for the whole server, or `mcp:context7/<tool>` for one tool. It expects `symbol_search`, `module_report`, `project_report`, `read_symbol`, `read_enclosing`, `ast_grep_search`, `ast_grep_outline`, `lens_diagnostics`, `pi_lens_activate_tools`, `ast_grep_replace`, and `lsp_navigation` from required companion `pi-lens` in the parent. `pi-subagents` is also required for the subagent runtime.

Pi `mechanic` lists the skills OpenCode allows it and inherits no other skill.

pi-lens keeps `ast_grep_*` tools inactive until `pi_lens_activate_tools` runs; they are available starting the next turn. Call `lsp_navigation` rename, rename_file and codeAction with `apply: false` to get the planned edits, check every target path is inside your working directory, then apply them with the edit/write tools.

## Launching

Set the model on every launch; a mechanical edit suits a cheap model. Pick the launcher by the shape of the work:

| Work | Pi (pi-subagents) | Kiro Crew |
|---|---|---|
| One edit | one child | `spawn_run` with `task` and `model` |
| Independent edits in parallel | parallel children | `spawn_run` with `tasks[]`, a `model` per task |
| Phases with reruns (edit, check, fix) | a workflow | `workflow_run` |
| Edit on a remote host | none: the remote twin is gone | `session_create` with `crew` and `work_item`, from the owner's conductor only |

Kiro Crew does not load these Pi agent files. Put the agent's rules and the `VERDICT` reply format in the task text.

## Install
Install the Pi package from npm:

```sh
pi install npm:@srobroek/pi-agent-mechanic
```

```sh
opencode plugin add 'github:srobroek/harness-plugins::path:plugins/agent-mechanic/opencode'
```

OMP installs the same agent from this repository's marketplace:

```sh
omp plugin marketplace add srobroek/harness-plugins
omp plugin install agent-mechanic@harness-plugins
```

In OMP the agent runs on the `@smol` role and has the `read`, `grep`, `ast_grep`,
`glob`, `edit`, `write`, `ast_edit` and `bash` tools. OMP has no per-path ask, so `.env`
reads and `external_directory` do not ask there. The generated agent file lists what
its translation drops.

This plugin ships no skills, so it is not in the Claude Code marketplace.

## Works with

This package works with these pi packages. Install them next to it.

| Package | Required | For | Install |
| --- | --- | --- | --- |
| `pi-subagents` | yes | the subagent tool | `pi install npm:pi-subagents` |
| `pi-lens` | yes | code-intelligence and structural-edit tools for the subagent | `pi install npm:pi-lens` |
