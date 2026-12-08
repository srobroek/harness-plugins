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

/** Plugins whose subject is pi-subagents itself: every file under them may name it. */
const ALLOWED_PLUGINS: Readonly<Record<string, string>> = {
  "child-gates": "registers gates in pi-subagents children",
  "herdr-core": "opens pi-subagents inspectors",
  modes: "dropped plugin, pi-subagents modes",
  "remote-workers": "dropped plugin, pi-subagents remote children",
}

/** Files that may name a route anywhere, by exact repo-relative path. Keep this short. */
const ALLOWED_FILES: Readonly<Record<string, string>> = {
  "plugins/project/common/skills/project-scaffold/references/plugins.md": "describes child-gates and herdr-core",
  // Rewritten by open S36 PRs; clean them after those land.
  "plugins/agent-researcher/pi/README.md": "#446",
  "plugins/agent-reviewer/pi/README.md": "#444",
  "plugins/speckit-beads/pi/README.md": "#446",
  "plugins/authoring/common/skills/agentic-authoring/references/pitfalls.md": "#442",
  "plugins/dep-update/pi/README.md": "#442",
  "plugins/find-tools/pi/README.md": "#442",
  "plugins/quality/pi/README.md": "#442",
  "plugins/trunk-dev/pi/README.md": "#442",
  "plugins/worktrunk/pi/README.md": "#442",
}

interface AllowedLine {
  readonly file: string
  /** The whole line, trimmed. Any edit to the line, an appended leak included, voids it. */
  readonly line: string
  readonly reason: string
}

/** Legacy lines that may still name a route, each pinned to one file. */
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
  { file: "plugins/architecture/common/agents/architect.pi.md", line: "2. Map existing structure before proposing any. Read touched modules, callers, and contracts. Use `grep` and `find` for lookup and discovery. For recon spanning several files or when behavior location is unknown, delegate it to a read-only recon child when delegation is authorized, and set its model explicitly: the `scout` agent through `subagent` under standalone pi, or one read-only recon task through `spawn_run` (with its `model`) under Kiro Crew, which blocks `subagent`. When neither is available, do the recon yourself.", reason: "pi agent definition, S37-a" },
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

function wholeFileAllowed(rel: string): boolean {
  const plugin = rel.split("/")[1] ?? ""
  return Object.hasOwn(ALLOWED_PLUGINS, plugin) || Object.hasOwn(ALLOWED_FILES, rel)
}

function lineAllowed(rel: string, line: string): boolean {
  return ALLOWED_LINES.some((entry) => entry.file === rel && entry.line === line)
}

/** The route lines in `text` that no allowance covers, as `rel:line: text`. */
function leaks(rel: string, text: string): string[] {
  if (wholeFileAllowed(rel)) return []
  return text.split("\n").flatMap((raw, i) => {
    const line = raw.trim()
    if (!ROUTES.some((route) => route.test(line)) || lineAllowed(rel, line)) return []
    return [`${rel}:${i + 1}: ${line}`]
  })
}

const DEBATE = "plugins/debate/common/skills/debate/SKILL.pi.md"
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
  { name: "file of a pi-subagents plugin", rel: "plugins/modes/common/agents/debug.pi.md", text: OLD_DEBATE, leak: false },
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
  expect(files).toContain("plugins/autopilot/pi/README.md")
})

test("no standalone-pi route outside the allow lists", () => {
  const stray = scannedFiles().flatMap((rel) => leaks(rel, readFileSync(path.join(ROOT, rel), "utf8")))
  expect(stray).toEqual([])
})

test("every allowance still matches, so the lists only shrink", () => {
  const files = scannedFiles()
  const texts = new Map(files.map((rel) => [rel, readFileSync(path.join(ROOT, rel), "utf8")]))
  const hasRoute = (text: string) => text.split("\n").some((line) => ROUTES.some((route) => route.test(line)))
  const stalePlugins = Object.keys(ALLOWED_PLUGINS).filter(
    (plugin) => ![...texts].some(([rel, text]) => rel.split("/")[1] === plugin && hasRoute(text)),
  )
  const staleFiles = Object.keys(ALLOWED_FILES).filter((rel) => !hasRoute(texts.get(rel) ?? ""))
  const staleLines = ALLOWED_LINES.filter(
    ({ file, line }) => !(texts.get(file) ?? "").split("\n").some((raw) => raw.trim() === line),
  )
  expect({ stalePlugins, staleFiles, staleLines }).toEqual({ stalePlugins: [], staleFiles: [], staleLines: [] })
})
