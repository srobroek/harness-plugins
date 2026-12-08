import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const ROOT = path.join(import.meta.dir, "..")
const PLUGINS = path.join(ROOT, "plugins")

/**
 * A line that routes work through standalone pi: the pi-subagents package, or branch wording
 * such as "on standalone pi" that names no package. Kiro Crew is the only route (S37).
 */
const ROUTES: readonly RegExp[] = [/pi-subagents/, /standalone[- ]pi\b/i]

interface AllowedLine {
  readonly file: string
  /** The whole line, trimmed. Any edit to the line, an appended leak included, voids it. */
  readonly line: string
  readonly reason: string
}

/**
 * Legacy lines that may still name a route, each pinned to one file, with its reason. These exact
 * pairs are the only allowance: no plugin or file is exempt, so a new route line fails anywhere.
 */
const ALLOWED_LINES: readonly AllowedLine[] = [
  { file: "plugins/agent-coder/pi/README.md", line: "Required companion packages: `pi-subagents`, `pi-lens`, `pi-web-access`, `@srobroek/pi-code-quality`, `@srobroek/pi-dep-update`, and `@srobroek/pi-whats-new`.", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/agent-coder/pi/README.md", line: "| `pi-subagents` | yes | the subagent tool | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/agent-mechanic/pi/README.md", line: "Pi `mechanic` carries no `tools` list, so its tool selection is unset: the child gets Pi's configured defaults plus the extensions it loads explicitly. Tools only an ambient parent extension provides are absent in a foreground child; MCP servers configured in `mcp.json`, such as `context7`, are present. Verified 2026-12 (pi-subagents 0.90.0, harness-plugins-pous.6): a foreground local child with omitted `tools` gets the `mcp__context7__*` tools from `~/.pi/agent/mcp.json`. Only servers registered by an ambient parent extension (`pi.registerMcpServer()`) are absent in a foreground child. An explicit `tools` list must name `mcp:context7` for the whole server, or `mcp:context7/<tool>` for one tool. It expects `symbol_search`, `module_report`, `project_report`, `read_symbol`, `read_enclosing`, `ast_grep_search`, `ast_grep_outline`, `lens_diagnostics`, `pi_lens_activate_tools`, `ast_grep_replace`, and `lsp_navigation` from required companion `pi-lens` in the parent. `pi-subagents` is also required for the subagent runtime.", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/agent-mechanic/pi/README.md", line: "| `pi-subagents` | yes | the subagent tool | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/agent-researcher/common/agents/researcher.pi.md", line: "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save.", reason: "pi agent definition, S37-a" },
  { file: "plugins/agent-reviewer/common/agents/adversarial-challenger.pi.md", line: "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save.", reason: "pi agent definition, S37-a" },
  { file: "plugins/agent-reviewer/common/agents/code-reviewer.pi.md", line: "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save.", reason: "pi agent definition, S37-a" },
  { file: "plugins/agent-reviewer/common/agents/pr-reviewer.pi.md", line: "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save.", reason: "pi agent definition, S37-a" },
  { file: "plugins/agent-reviewer/common/agents/security-auditor.pi.md", line: "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save.", reason: "pi agent definition, S37-a" },
  { file: "plugins/autopilot/pi/README.md", line: "[pi-subagents](https://www.npmjs.com/package/pi-subagents): the run's write", reason: "pi agent file loading, S37-a" },
  { file: "plugins/autopilot/pi/README.md", line: "A foreground pi-subagents child loads none of the parent's extensions. For the", reason: "pi agent file loading, S37-a" },
  { file: "plugins/autopilot/pi/README.md", line: "| `pi-subagents` | yes | the subagent tool that runs the run's write lanes and reviewers | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/beads/pi/README.md", line: "A foreground pi-subagents child loads none of the parent's extensions. List this extension", reason: "pi agent file loading, S37-a" },
  { file: "plugins/beads/pi/README.md", line: "[pi-subagents agent docs](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md).", reason: "pi agent file loading, S37-a" },
  { file: "plugins/beads/pi/README.md", line: "The launch receipt means pending, not verified. Before reporting successful completion, pi-subagents runs the command against the dispatch ledger and event. The verifier reads the direct child's session header from a fresh assignment directory under the parent session directory. Missing, ambiguous or mismatched identity fails verification. Inspect the worker output and ledger before retrying a failed run.", reason: "pi agent file loading, S37-a" },
  { file: "plugins/beads/pi/README.md", line: "This path requires fresh context and the local single-worker session layout used by pi-subagents 0.90.0. Custom session directories, separate agent contracts, workflows, remote execution and other hosts are outside this check. The enforcer does not parse completion notices or count a progress checkpoint as permission to close a bead. Unmarked calls keep their existing behavior.", reason: "pi agent file loading, S37-a" },
  { file: "plugins/build/pi/README.md", line: "Pi `external-repo-worker` carries no `tools` list, so its tool selection is unset: the child gets Pi's configured defaults plus the extensions it loads explicitly. Tools only an ambient parent extension provides are absent in a foreground child. Verified 2026-12 (pi-subagents 0.90.0, harness-plugins-pous.6): a foreground local child with omitted `tools` gets the `mcp__context7__*` tools from `~/.pi/agent/mcp.json`. Only servers registered by an ambient parent extension (`pi.registerMcpServer()`) are absent in a foreground child. An explicit `tools` list must name `mcp:context7` for the whole server, or `mcp:context7/<tool>` for one tool. It expects `symbol_search`, `module_report`, `project_report`, `read_symbol`, `read_enclosing`, `ast_grep_search`, `ast_grep_outline`, `lens_diagnostics`, and `pi_lens_activate_tools` from required companion `pi-lens`, `web_search`, `fetch_content`, `get_search_content`, and `source_check` from required companion `pi-web-access`, and `repomix_pack` from required companion `@srobroek/pi-repomix`. `pi-subagents` is required for the subagent runtime. The agent no longer selects `mcp:context7`; with `tools` omitted the child still gets it from `mcp.json` (harness-plugins-pous.6). Under Kiro Crew, `~/.pi/agent/mcp.json` is empty on work hosts: Crew passes its `context7` server to the pi session instead, under the same `mcp__context7__*` names, so use those tools if connected and do not assume a pi-subagents child gets them.", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/build/pi/README.md", line: "| `pi-subagents` | yes | the subagent tool | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/debate/pi/README.md", line: "| `pi-subagents` | no | the council in standalone pi; Kiro Crew uses spawn_run | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/delivery/common/agents/orchestrator.pi.md", line: "# Strong tier: pi-subagents takes the model from subagents.agentOverrides.orchestrator.model.", reason: "pi agent definition, S37-a" },
  { file: "plugins/delivery/common/agents/shepherd.pi.md", line: "# Standard tier: pi-subagents takes the model from subagents.agentOverrides.shepherd.model.", reason: "pi agent definition, S37-a" },
  { file: "plugins/delivery/pi/README.md", line: "- The `orchestrator` and `shepherd` agents for pi-subagents, in `agents/`. Their", reason: "pi agent file loading, S37-a" },
  { file: "plugins/delivery/pi/README.md", line: "OpenCode form. Both need `pi-subagents` to launch on standalone pi, and the", reason: "pi agent file loading, S37-a" },
  { file: "plugins/delivery/pi/README.md", line: "pi-subagents' `subagent` tool is blocked, their prompts name Kiro Crew's tools", reason: "pi agent file loading, S37-a" },
  { file: "plugins/delivery/pi/README.md", line: "| `pi-subagents` | no | standalone pi only: the orchestrator and shepherd agents and the orchestrator's subagent tool. A Kiro Crew pi session needs none of it: delivery_land and delivery_cleanup run without it, and the orchestrator uses spawn_run | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/design/pi/README.md", line: "| `ui-ux-specialist` | read, edit, write, bash, the pi-subagents launch tool, `contact_supervisor`, `design_impeccable_scan`, web tools, Playwright |", reason: "pi agent file loading, S37-a" },
  { file: "plugins/design/pi/README.md", line: "| `pi-subagents` | yes | the design agents, /design-review and /council-product | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/journeys/pi/README.md", line: "On Pi, pi-subagents gives each agent only the tools its `tools` list names. Both agents", reason: "pi agent file loading, S37-a" },
  { file: "plugins/journeys/pi/README.md", line: "to standalone Pi with pi-subagents. Kiro Crew blocks Pi's subagent tool and runs no", reason: "pi agent file loading, S37-a" },
  { file: "plugins/ratchet/pi/README.md", line: "pi install npm:pi-subagents", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/ratchet/pi/README.md", line: "`git` is required. `wt`, `gh` and `glab` are optional. The companion `pi-subagents` is required", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/ratchet/pi/README.md", line: "| `pi-subagents` | yes | the analyzer subagent of each round | `pi install npm:pi-subagents` |", reason: "companion pin, S37-d (#453)" },
  { file: "plugins/speckit-beads/common/agents/speckit-sync.pi.md", line: "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save.", reason: "pi agent definition, S37-a" },
  { file: "plugins/speckit-beads/common/agents/speckit-verify.pi.md", line: "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save.", reason: "pi agent definition, S37-a" },
  { file: "plugins/whats-new/pi/README.md", line: "`spawn_run(backend=\"pi\")` child that loads the skill is gated too. A pi-subagents", reason: "pi agent file loading, S37-a" },
  { file: "plugins/whats-new/pi/README.md", line: "by pi-subagents in standalone pi. A Kiro Crew `spawn_run(backend=\"pi\")` child runs no agent", reason: "pi agent file loading, S37-a" },
  { file: "plugins/agent-researcher/pi/README.md", line: "(under pi-subagents, a `contact_supervisor` call with `reason: \"need_decision\"`),", reason: "rewritten by #446" },
  { file: "plugins/agent-researcher/pi/README.md", line: "Required companion packages: `pi-subagents`, `pi-web-access`, `pi-lens`, and `@srobroek/pi-repomix`. The agent no longer selects `mcp:context7`, because pi-subagents can express an MCP selection only inside the `tools` list, which would reintroduce an allowlist. A foreground researcher with omitted `tools` still gets `context7` from `~/.pi/agent/mcp.json`. Verified with pi-subagents 0.90.0 and Pi's built-in MCP adapter, not pi-mcp-adapter (harness-plugins-pous.6): the child had `mcp__context7__resolve_library_id` and `mcp__context7__query_docs`. Only servers that an ambient parent extension registers with `pi.registerMcpServer()` are absent in a foreground child. A user override that sets an explicit `tools` list must add `mcp:context7` (whole server) or `mcp:context7/<tool>` (one tool).", reason: "rewritten by #446" },
  { file: "plugins/agent-researcher/pi/README.md", line: "Pi `researcher` has no `write` or `edit`. Its definition sets `output: research.md`, so pi-subagents saves its final reply as `research.md` under the run's artifact directory. To save the report in the project, pass an absolute path as the `output` option of the `subagent` call.", reason: "rewritten by #446" },
  { file: "plugins/agent-researcher/pi/README.md", line: "| `pi-subagents` | yes | the subagent tool | `pi install npm:pi-subagents` |", reason: "rewritten by #446" },
  { file: "plugins/agent-reviewer/pi/README.md", line: "- `read` opens only the skill files that pi-subagents lists for it.", reason: "rewritten by #444" },
  { file: "plugins/agent-reviewer/pi/README.md", line: "These agents are read-only by prompt instruction, not by tool restriction. To get a review or challenge as a file under Pi, pass the `output` option of the pi-subagents launch: pi-subagents saves the agent's final reply to that path. Give an absolute path for a file in the project; pi-subagents puts a relative `output` path under the run's artifact directory. On a harness without that option, the parent writes the child's final reply to the file.", reason: "rewritten by #444" },
  { file: "plugins/agent-reviewer/pi/README.md", line: "| Work | Pi (pi-subagents) | Kiro Crew |", reason: "rewritten by #444" },
  { file: "plugins/authoring/common/skills/agentic-authoring/references/pitfalls.md", line: "**Cause:** The lint applies the harness-plugins agent contract to every `agents/*.md` file, and a Claude Code or pi-subagents agent has no model-roles header or `steps`.", reason: "rewritten by #442" },
  { file: "plugins/child-gates/pi/README.md", line: "Registers the safety and Beads gate packages as required child extensions of pi-subagents, so", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "launch before pi-subagents runs it, and refuses one whose gates it cannot prove are in force.", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "Install it in the top-level pi session. It does nothing unless pi has installed `pi-subagents`,", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "Install one copy only: `pi-subagents` refuses a second registration. `@srobroek/pi-safety` 3.x", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "pi-subagents' foreground children load no ambient extensions. A child runs without cc-safety-net and", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "pi-subagents' API", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "([Required host extensions](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md#required-host-extensions)).", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "[nicobailon/pi-subagents#3427](https://github.com/nicobailon/pi-subagents/issues/3427).", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "pi-subagents no longer refuses any runner for these gates. So the refusal of an external runner", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "child-gates registers with the pi-subagents that pi loaded. It finds that package from the file", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "child-gates also checks each launch tool call itself, before pi-subagents does any work, and gives", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "pi-subagents 0.90.0 does:", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "as pi-subagents does. The launch is refused in these open cases:", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "- a placement field whose type pi-subagents would coerce, such as a number for `machine`;", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "Attestation is built and tested but dormant. It runs only when the installed pi-subagents offers", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "[docs/pi-subagents-admit-machine.md](docs/pi-subagents-admit-machine.md) proposes the hook. With", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "it, pi-subagents asks child-gates about each child at launch, on every route. child-gates then", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "1. It resolves the selector to the host pi-subagents would use. A Rex SSH host in the user", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "2. Over batch-mode ssh, as pi-subagents' own transport does, it runs the plan command that the", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "These limits come from pi-subagents 0.90.0:", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "- pi-subagents has no placement admission hook. A child on a machine starts with the gates", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "[`admitPlacement` proposal](docs/pi-subagents-admit-machine.md) and for", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "pi-subagents' own refusal, with its wording:", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "- A resumed run starts with the gate snapshot it saved at launch. pi-subagents does not merge", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "the child gets that list from pi-subagents. In a child, pi-subagents registers the `subagent`", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "tool from its inline `pi-subagents:fanout-child` factory. That source shows in pi as", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "`<inline:pi-subagents:fanout-child>`. In such a child, child-gates does not register. It checks", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "source: no source, a file outside pi-subagents, or another inline name.", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "trusted SDK host can name its own factory `pi-subagents:fanout-child`, and then it gets the", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "run restarts. The list that a child inherited is private to pi-subagents, so child-gates cannot", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "[nicobailon/pi-subagents#3427](https://github.com/nicobailon/pi-subagents/issues/3427) asks for a", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/child-gates/pi/README.md", line: "- pi-subagents does not apply these to a placed run:", reason: "dropped plugin: registers gates in pi-subagents children" },
  { file: "plugins/dep-update/pi/README.md", line: "To load this extension in foreground pi-subagents, add its path to `subagents.defaultSubagentOnlyExtensions` or an agent's `subagentOnlyExtensions` setting.", reason: "rewritten by #442" },
  { file: "plugins/find-tools/pi/README.md", line: "Pi loads the extension from `pi/extensions/find-tools.js`. For foreground pi-subagents children, add `find-tools` to `subagents.defaultSubagentOnlyExtensions`; agents can set `subagentOnlyExtensions` instead.", reason: "rewritten by #442" },
  { file: "plugins/herdr-core/pi/README.md", line: "[pi-subagents](https://github.com/nicobailon/pi-subagents). With it, the pi-subagents", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "(herdr-core) terminals. The built-in Herdr inspector of pi-subagents needs the Herdr TUI", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "The package needs pi-subagents 0.72.0 or later, Node.js, and `hc` on `PATH`. It has no", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "`pi-subagents:inspector-register:v1` event.", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "- pi-subagents tries its built-in Herdr, Ghostty and tmux inspectors first. It uses `hc`", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "- In a pi-subagents child (`PI_SUBAGENT_CHILD=1`), the extension registers nothing. A", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "- The side terminal runs a Node.js loop that starts the pi-subagents inspector runner", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "- The steer and stop controls in the pane follow the pi-subagents authority policy.", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/herdr-core/pi/README.md", line: "machine needs `hc`, Node.js and pi-subagents. The extension calls only `hc`.", reason: "dropped plugin: opens pi-subagents inspectors" },
  { file: "plugins/modes/pi/README.md", line: "This OpenCode plugin provides agents for work beyond building a feature: finding a root cause, restructuring code without behavior changes, and deciding what to build. OMP packages the same three agents as task agents; native `/plan`, plan review, `/goal`, and `/vibe` replace OpenCode mode switching and reminders. OMP cannot enforce agent-specific file-path limits, so those boundaries are prompt instructions rather than technical guards. The pi package ships the three agents for pi-subagents, a guard extension that enforces their limits, and a `/mode` command that switches the main session into one of them.", reason: "dropped plugin: pi-subagents modes" },
  { file: "plugins/modes/pi/README.md", line: "`@srobroek/pi-agent-modes` ships `debug`, `refactor` and `concept` as pi-subagents agents and the `modes` extension. It needs pi-subagents, pi-lens, pi-web-access and context-mode. This package adds no plan mode, plan state or plan review.", reason: "dropped plugin: pi-subagents modes" },
  { file: "plugins/modes/pi/README.md", line: "Each agent carries no `tools` list, so its tool selection is unset: a child gets Pi's configured defaults plus the extensions it loads explicitly, and tools only an ambient parent extension provides are absent in a foreground child. Verified 2026-12 (pi-subagents 0.90.0, harness-plugins-pous.6): a foreground local child with omitted `tools` gets the `mcp__context7__*` tools from `~/.pi/agent/mcp.json`. Only servers registered by an ambient parent extension (`pi.registerMcpServer()`) are absent in a foreground child. Under Kiro Crew, `~/.pi/agent/mcp.json` is empty on work hosts: Crew passes its `context7` server to the pi session instead, under the same `mcp__context7__*` names, so use those tools if connected and do not assume a pi-subagents child gets them. An explicit `tools` list must name `mcp:context7` for the whole server, or `mcp:context7/<tool>` for one tool. It loads the `modes` extension, pi-lens, pi-web-access and context-mode through `subagentOnlyExtensions`. It uses `systemPromptMode: append` and inherits the project's context files and skills. The `modes` extension guards each tool call in the child, and it is the boundary for the mode's writes and commands.", reason: "dropped plugin: pi-subagents modes" },
  { file: "plugins/modes/pi/README.md", line: "The guard runs in a main session after `/mode`, and in a child launched as one of the three agents. pi-subagents tags each child's prompt with `<active_agent name=\"…\"/>`, and the guard reads the mode from that tag. Children of other agents are not guarded. The guard fails closed: a tool outside the list, a target it cannot read, or an error refuses the call.", reason: "dropped plugin: pi-subagents modes" },
  { file: "plugins/modes/pi/README.md", line: "- **Tools.** Only the mode's list runs. pi-lens's `ast_grep_replace` and `lsp_navigation` are left out because they write files past the path checks. context-mode's `ctx_execute` and `ctx_batch` are refused because they run code the guard cannot check. `ctx_search`, `ctx_resume`, `ctx_stats` and `ctx_doctor` pass, and `ctx_upgrade` and `ctx_purge` are not on the list. `ctx_index` passes with `content`, and with a `url` when the mode's `webfetch` rule allows it. With a `path` it is refused, because it would read files, and folders recursively, past the `read` rules such as the `.env` confirmation. pi-subagents' child tools (`structured_output`, `contact_supervisor`, `intercom`, `bg_wait`) pass.", reason: "dropped plugin: pi-subagents modes" },
  { file: "plugins/modes/pi/README.md", line: "- A `debug`, `refactor` or `concept` child is guarded as its own agent, not as the parent's mode. Its tools stay what it was launched with, plus `modes_status`. The guard refuses any tool outside `MODE_TOOLS`, the pi-subagents runtime tools and context7's docs tools.", reason: "dropped plugin: pi-subagents modes" },
  { file: "plugins/modes/pi/README.md", line: "| `pi-subagents` | yes | the debug, refactor and concept agents and their helper launches | `pi install npm:pi-subagents` |", reason: "dropped plugin: pi-subagents modes" },
  { file: "plugins/project/common/skills/project-scaffold/references/plugins.md", line: "| child-gates | Registers the safety and Beads gate packages in every native pi-subagents child, and refuses a launch whose gates are not in force |", reason: "describes the child-gates and herdr-core plugins" },
  { file: "plugins/project/common/skills/project-scaffold/references/plugins.md", line: "| herdr-core | Opens pi-subagents inspectors in an hc side terminal under Herdr desktop, on this machine or a remote hc machine |", reason: "describes the child-gates and herdr-core plugins" },
  { file: "plugins/quality/pi/README.md", line: "pi-subagents keeps the first package's copy of an agent name and skips the rest, so a", reason: "rewritten by #442" },
  { file: "plugins/remote-workers/common/skills/remote-workers/SKILL.md", line: "Run leaf agents on other machines that Herdr Core (`hc`) reaches, with pi-subagents `machine:` placement. A machine is an hc machine name (`hc machine ls`) that is also a Herdr saved machine (`herdr machine list`), because pi-subagents places through the `herdr` multiplexer. The home machine is the one this session runs on.", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/common/skills/remote-workers/SKILL.md", line: "- It never writes settings. When pi-subagents' `subagents.machines.<label>.cwd` does not name the clone, `settings.suggestion` is the exact JSON entry to add. Show it to the user, who adds it to pi's user settings or the project's `.pi/settings.json`. Placement and cleanup need it.", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/common/skills/remote-workers/SKILL.md", line: "- pi-subagents refuses managed worktrees for machine placement. The leaf creates its own (step 6).", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/common/skills/remote-workers/SKILL.md", line: "pi-subagents refuses nested delegation from a machine-placed child, so leaves ask instead of spawning.", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/common/skills/remote-workers/SKILL.md", line: "- **The leaf** calls `contact_supervisor` once with `reason: \"need_decision\"` and a message holding one `DELEGATE <agent>: <task>` line per helper, each naming a cheap tier, the inputs and the output wanted. Then it waits. pi-subagents adds `contact_supervisor` to every child.", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/pi/README.md", line: "[pi-subagents](https://github.com/nicobailon/pi-subagents). The lead, every orchestrator,", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/pi/README.md", line: "pi-subagents at the same versions as home, plus the tools its repositories set up with", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/pi/README.md", line: "ls`. pi-subagents still places leaves through the `herdr` multiplexer, so a machine you place on must be an hc machine and also a `herdr machine list` saved machine; the doctor warns when it is not. This second dependency goes away when pi-subagents places on hc machines. The repository root on each machine is pi-subagents' own", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/pi/README.md", line: "6. It reads `subagents.machines` the way pi-subagents' placement does and reports", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/pi/README.md", line: "| `machine-settings` | `warn` when the machine has no `subagents.machines` cwd, with the entry to add, the machine is not a Herdr saved machine (pi-subagents cannot place there), an entry names a label Herdr has not saved, or `herdr machine list` cannot be read; never fails |", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/remote-workers/pi/README.md", line: "configured clone, `subagents.machines.<label>.cwd`, read the way pi-subagents' placement", reason: "dropped plugin: pi-subagents remote children" },
  { file: "plugins/speckit-beads/pi/README.md", line: "On pi it is a pi-subagents agent, from `common/agents/spec.pi.md`. Its own session loads", reason: "rewritten by #446" },
  { file: "plugins/speckit-beads/pi/README.md", line: "write tool. Both declare `acceptanceRole: read-only`, so pi-subagents asks them for no", reason: "rewritten by #446" },
  { file: "plugins/speckit-beads/pi/README.md", line: "writer's acceptance report. pi-subagents saves the reply to `<id>.md` in the output", reason: "rewritten by #446" },
  { file: "plugins/trunk-dev/pi/README.md", line: "pi-subagents' foreground children do not load the parent's extensions ([required host extensions](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md#required-host-extensions)). List this extension for every child in `~/.pi/agent/settings.json`, with the path where pi installed this repository:", reason: "rewritten by #442" },
  { file: "plugins/worktrunk/pi/README.md", line: "The worktree strategy has no pi counterpart: pi has no worktree-strategy hook. pi-subagents allocates", reason: "rewritten by #442" },
  { file: "plugins/worktrunk/pi/README.md", line: "pi-subagents' foreground children do not load the parent's extensions ([required host extensions](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md#required-host-extensions)). List this extension for every child in `~/.pi/agent/settings.json`, with the path where pi installed this repository:", reason: "rewritten by #442" },
]

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : [full]
  })
}

/**
 * Every `common/` file and `pi/README.md` under plugins/, as repo-relative paths.
 * `pi/README.md` is built from the plugin's `README.md`: fix a hit there.
 */
function scannedFiles(): string[] {
  return readdirSync(PLUGINS).flatMap((plugin) => {
    const base = path.join(PLUGINS, plugin)
    const files: string[] = []
    const common = path.join(base, "common")
    if (existsSync(common)) files.push(...walk(common))
    const readme = path.join(base, "pi", "README.md")
    if (existsSync(readme)) files.push(readme)
    return files.map((file) => path.relative(ROOT, file))
  })
}

function lineAllowed(rel: string, line: string): boolean {
  return ALLOWED_LINES.some((entry) => entry.file === rel && entry.line === line)
}

/** The route lines in `text` that no allowance covers, as `rel:line: text`. */
function leaks(rel: string, text: string): string[] {
  return text.split("\n").flatMap((raw, i) => {
    const line = raw.trim()
    if (!ROUTES.some((route) => route.test(line)) || lineAllowed(rel, line)) return []
    return [`${rel}:${i + 1}: ${line}`]
  })
}

const DEBATE = "plugins/debate/common/skills/debate/SKILL.pi.md"
const SCAFFOLD = "plugins/project/common/skills/project-scaffold/references/plugins.md"
const CHALLENGER = "plugins/code-challenge/common/agents/code-challenger.pi.md"
const OLD_DEBATE = "2. If no child-agent tool can run the council, run it with pi-subagents on standalone pi."
const ALLOWED = ALLOWED_LINES[0] as AllowedLine

// Leak cases from the X329 review of #455, plus the allowances' own edges.
const CASES: readonly { name: string; rel: string; text: string; leak: boolean }[] = [
  { name: "standalone instruction in a skill", rel: DEBATE, text: OLD_DEBATE, leak: true },
  {
    name: "same instruction with 'companion'",
    rel: DEBATE,
    text: "2. Otherwise run the council with the pi-subagents companion.",
    leak: true,
  },
  { name: "instruction in an agent body", rel: CHALLENGER, text: OLD_DEBATE, leak: true },
  {
    name: "branch wording without the package name",
    rel: CHALLENGER,
    text: "On standalone pi, wait for the `contact_supervisor` reply.",
    leak: true,
  },
  { name: "branch wording in a table header", rel: DEBATE, text: "| Need | Kiro Crew | Standalone pi |", leak: true },
  { name: "allowed line in its own file", rel: ALLOWED.file, text: ALLOWED.line, leak: false },
  { name: "allowed line in another file", rel: DEBATE, text: ALLOWED.line, leak: true },
  { name: "allowed line with a leak appended", rel: ALLOWED.file, text: `${ALLOWED.line} Use standalone pi.`, leak: true },
  {
    name: "new route in the project-scaffold reference (X334)",
    rel: SCAFFOLD,
    text: "On standalone pi, use the subagent tool.",
    leak: true,
  },
  { name: "new route in a dropped plugin", rel: "plugins/modes/common/agents/debug.pi.md", text: OLD_DEBATE, leak: true },
  { name: "Kiro Crew route", rel: DEBATE, text: "1. Run the council with `spawn_run`.", leak: false },
]

for (const { name, rel, text, leak } of CASES) {
  test(`scan: ${name}`, () => {
    expect(leaks(rel, text).length > 0).toBe(leak)
  })
}

test("scan covers the known sources", () => {
  const files = scannedFiles()
  expect(files).toContain(DEBATE)
  expect(files).toContain(CHALLENGER)
  expect(files).toContain(SCAFFOLD)
  expect(files).toContain("plugins/autopilot/pi/README.md")
})

test("no standalone-pi route outside the allowed lines", () => {
  const stray = scannedFiles().flatMap((rel) => leaks(rel, readFileSync(path.join(ROOT, rel), "utf8")))
  expect(stray).toEqual([])
})

test("every allowed line still matches and has a reason, so the list only shrinks", () => {
  const files = scannedFiles()
  const texts = new Map(files.map((rel) => [rel, readFileSync(path.join(ROOT, rel), "utf8")]))
  const staleLines = ALLOWED_LINES.filter(
    ({ file, line }) => !(texts.get(file) ?? "").split("\n").some((raw) => raw.trim() === line),
  )
  expect(staleLines).toEqual([])
  expect(ALLOWED_LINES.filter(({ reason }) => reason.trim() === "")).toEqual([])
})
