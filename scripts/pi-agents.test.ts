// Checks every shipped Pi agent against how pi-subagents runs a child session: the child
// gets only the tools its `tools` list names, a foreground child loads none of its parent's
// extensions, and a child without `write` or `edit` hands a file back only through the
// `output` option, which saves its final reply.

import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { CONTEXT_MODE_TOOLS, PI_LENS_TOOLS, PI_WEB_TOOLS, type PiAgent, piAgents } from "./pi-agents.ts"

const PLUGINS = path.join(import.meta.dir, "..", "plugins")

/** Pi's built-in tools and the child tools pi-subagents adds; no extension provides them. */
const BUILTIN_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "subagent", "contact_supervisor"])

/** The tools of the third-party Pi packages the agents load. */
const THIRD_PARTY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "npm:context-mode": CONTEXT_MODE_TOOLS,
  "npm:pi-lens": PI_LENS_TOOLS,
  "npm:pi-web-access": PI_WEB_TOOLS,
}

/** Tools that change files. `lsp_navigation` applies renames and code actions. */
const WRITE_TOOLS = ["edit", "write", "ast_grep_replace", "lsp_navigation"]

/** The rule every agent without `write` or `edit` carries, word for word. */
const OUTPUT_FILE_RULE =
  "You have no write tool. When the task names an output file, your final reply becomes that file: pi-subagents saves it there. Never try to write the file yourself, even when told to; do not mention that you cannot, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save."

/** The names a Pi extension bundle registers, read by running it against a host that records `registerTool`. */
async function registeredTools(bundle: string): Promise<string[]> {
  const names: string[] = []
  const host = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === "registerTool" ? (tool: { name: string }) => void names.push(tool.name) : () => undefined,
    },
  )
  const mod = (await import(bundle)) as { default?: (pi: unknown) => unknown }
  await mod.default?.(host)
  return names
}

/** The bundles of the plugin whose Pi package is `name`. */
function packageBundles(name: string): string[] {
  for (const plugin of readdirSync(PLUGINS)) {
    const manifest = path.join(PLUGINS, plugin, "pi", "package.json")
    if (!existsSync(manifest) || (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name !== name) continue
    const dir = path.join(PLUGINS, plugin, "pi", "extensions")
    return existsSync(dir)
      ? readdirSync(dir)
          .filter((file) => file.endsWith(".js"))
          .map((file) => path.join(dir, file))
      : []
  }
  return []
}

/** The tools one `subagentOnlyExtensions` entry of `agent` provides; undefined when the entry resolves to nothing. */
async function providedTools(agent: PiAgent, source: string): Promise<string[] | undefined> {
  const thirdParty = THIRD_PARTY_TOOLS[source]
  if (thirdParty !== undefined) return [...thirdParty]
  const bundles = source.startsWith("npm:")
    ? packageBundles(source.slice("npm:".length))
    : [path.resolve(PLUGINS, agent.plugin, "pi", "agents", source)].filter(existsSync)
  if (bundles.length === 0) return undefined
  return (await Promise.all(bundles.map(registeredTools))).flat()
}

const agents = piAgents(PLUGINS)
const label = (agent: PiAgent) => `${agent.plugin}/${agent.id}`

test("the scan finds the shipped Pi agents", () => {
  expect(agents.map(label)).toContain("architecture/architect")
  expect(agents.map(label)).toContain("journeys/journey-scribe")
})

describe("each tool a Pi agent names is a built-in or comes from an extension it loads", () => {
  test.each(agents.map((agent) => [label(agent), agent] as const))("%s", async (_name, agent) => {
    const provided = new Set<string>()
    for (const source of agent.extensions) {
      const tools = await providedTools(agent, source)
      expect({ source, resolves: tools !== undefined }).toEqual({ source, resolves: true })
      for (const tool of tools ?? []) provided.add(tool)
    }
    const unprovided = agent.tools.filter((tool) => !tool.startsWith("mcp:") && !BUILTIN_TOOLS.has(tool) && !provided.has(tool))
    expect(unprovided).toEqual([])
  })
})

/**
 * The `mcp:` selectors that `subagents.agentOverrides` in `~/.pi/agent/settings.json` (chezmoi-managed)
 * add to pi-subagents' built-in agents, which this repository does not ship.
 */
const OVERRIDE_MCP_SELECTORS: Readonly<Record<string, readonly string[]>> = {
  scout: ["mcp:context7"],
  worker: ["mcp:context7"],
  reviewer: ["mcp:context7"],
}

/** Whether `selectors` grant `selector`: the same selector, or its whole server (`mcp:<server>`). */
const grants = (selectors: readonly string[], selector: string) =>
  selectors.includes(selector) || selectors.includes(selector.split("/", 1)[0] as string)

/**
 * The `<helper>: <selector>` pairs `launcher` cannot grant. An omitted `allowedAgents` lets pi-subagents
 * launch any agent, so it stands for every helper in `helperSelectors`.
 */
function ungrantedSelectors(
  launcher: Pick<PiAgent, "tools" | "allowedAgents">,
  helperSelectors: ReadonlyMap<string, readonly string[]>,
): string[] {
  const own = launcher.tools.filter((tool) => tool.startsWith("mcp:"))
  return (launcher.allowedAgents ?? [...helperSelectors.keys()]).flatMap((helper) =>
    (helperSelectors.get(helper) ?? []).filter((selector) => !grants(own, selector)).map((selector) => `${helper}: ${selector}`),
  )
}

test("a launcher that omits allowedAgents must grant every helper's MCP servers", () => {
  const helperSelectors = new Map([["scout", ["mcp:context7"]]])
  expect(ungrantedSelectors({ tools: ["subagent"], allowedAgents: undefined }, helperSelectors)).toEqual(["scout: mcp:context7"])
  expect(ungrantedSelectors({ tools: ["subagent"], allowedAgents: [] }, helperSelectors)).toEqual([])
})

describe("a Pi agent that launches helpers selects every MCP server they select", () => {
  // pi-subagents exposes in a child session only the MCP tools that child selects and hides the rest. A
  // helper the child launches resolves its `mcp:` selectors against the child's session, so a hidden
  // server fails the launch: "Agent 'scout' selects MCP tools that Pi's built-in MCP does not offer".
  const helperSelectors = new Map<string, string[]>(Object.entries(OVERRIDE_MCP_SELECTORS).map(([id, selectors]) => [id, [...selectors]]))
  for (const agent of agents) helperSelectors.set(agent.id, agent.tools.filter((tool) => tool.startsWith("mcp:")))
  const launchers = agents.filter((agent) => agent.allowNestedSubagents || agent.tools.includes("subagent"))

  test("the design lead launches helpers", () => {
    expect(launchers.map(label)).toContain("design/ui-ux-specialist")
  })

  test.each(launchers.map((agent) => [label(agent), agent] as const))("%s", (_name, agent) => {
    expect(ungrantedSelectors(agent, helperSelectors)).toEqual([])
  })
})

describe("a Pi agent without write or edit hands files back through output", () => {
  const readOnly = agents.filter((agent) => !agent.tools.includes("write") && !agent.tools.includes("edit"))

  test("some shipped agents are read-only", () => {
    expect(readOnly.map(label)).toContain("agent-reviewer/code-reviewer")
  })

  test.each(readOnly.map((agent) => [label(agent), agent] as const))("%s", (_name, agent) => {
    expect({
      writes: agent.tools.filter((tool) => WRITE_TOOLS.includes(tool)),
      rule: agent.body.includes(OUTPUT_FILE_RULE),
      acceptanceRole: agent.acceptanceRole,
    }).toEqual({ writes: [], rule: true, acceptanceRole: "read-only" })
  })
})

describe("a Pi agent with write or edit writes its own files", () => {
  const writers = agents.filter((agent) => agent.tools.includes("write") || agent.tools.includes("edit"))

  test("the architect writes its design and research documents", () => {
    expect(writers.map(label)).toContain("architecture/architect")
  })

  test.each(writers.map((agent) => [label(agent), agent] as const))("%s", (_name, agent) => {
    expect({ rule: agent.body.includes(OUTPUT_FILE_RULE), readOnlyRole: agent.acceptanceRole === "read-only" }).toEqual({
      rule: false,
      readOnlyRole: false,
    })
  })
})

test("every npm package a plugin's Pi agents load is a required companion of that plugin", () => {
  for (const [plugin, owned] of Map.groupBy(agents, (agent) => agent.plugin)) {
    const manifest = JSON.parse(readFileSync(path.join(PLUGINS, plugin, "package.json"), "utf8")) as {
      "agent-plugins"?: { companions?: { package: string; required?: boolean }[] }
    }
    const required = new Set(
      (manifest["agent-plugins"]?.companions ?? []).filter((companion) => companion.required).map((companion) => companion.package),
    )
    const own = (JSON.parse(readFileSync(path.join(PLUGINS, plugin, "pi", "package.json"), "utf8")) as { name: string }).name
    const loaded = new Set(
      owned.flatMap((agent) => agent.extensions.filter((source) => source.startsWith("npm:")).map((source) => source.slice("npm:".length))),
    )
    const missing = [...loaded].filter((name) => name !== own && !required.has(name))
    expect({ plugin, missing }).toEqual({ plugin, missing: [] })
  }
})

/** Every agent file a shipped pi tree carries, as `<plugin>/<file>`: what pi-subagents loads from `subagents.agents`. */
const shippedPiAgentFiles = () => [...new Bun.Glob("*/pi/agents/*.md").scanSync(PLUGINS)].filter((file) => !file.endsWith(".chain.md")).sort()

test("the delivery pi tree ships only the orchestrator and shepherd, from their hand-written pi forms", () => {
  // piAgents stays false: the composed agents stay OpenCode variants, so harness-kit translates none of them
  // for pi. researcher and pr-reviewer would clash with agent-researcher and agent-reviewer.
  expect(shippedPiAgentFiles().filter((file) => file.startsWith("delivery/"))).toEqual(["delivery/pi/agents/orchestrator.md", "delivery/pi/agents/shepherd.md"])
  for (const id of ["orchestrator", "shepherd"])
    expect(readFileSync(path.join(PLUGINS, "delivery", "pi", "agents", `${id}.md`), "utf8")).toBe(
      readFileSync(path.join(PLUGINS, "delivery", "common", "agents", `${id}.pi.md`), "utf8"),
    )
})

test("no two pi packages ship different agents of one name", () => {
  // pi-subagents loads every package's agents; two different ones of a name make the pick arbitrary.
  // A byte-identical copy (one agent several plugins share) is the same agent.
  const byName = Map.groupBy(shippedPiAgentFiles(), (file) => path.basename(file))
  const differing = [...byName].filter(([, files]) => new Set(files.map((file) => readFileSync(path.join(PLUGINS, file), "utf8"))).size > 1)
  expect(differing.map(([name, files]) => `${name}: ${files.join(", ")}`)).toEqual([])
  expect(byName.size).toBeGreaterThan(10)
})
