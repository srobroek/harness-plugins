import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { type AgentPermission, permissionEffect } from "../lib/src/agent-files.ts"
import { DEFAULT_LEAN_AGENTS } from "../plugins/agent-efficiency/opencode/src/lean.ts"
import { isTranslatedAgentFile, openCodeForms } from "./agent-files.ts"
import { PI_WEB_TOOLS, piAgents } from "./pi-agents.ts"

const PLUGINS = path.join(import.meta.dir, "..", "plugins")
const ROUTER_ROW = /^\|.*\|\s*`([\w-]+)`\s*\|\s*$/
const UPSTREAM_ROW = /^\|\s*(`[^|]*)\|/

type Profile = {
  hidden: boolean
  /** The Code Mode tools the prompt calls, which are the only reason to allow `execute`. */
  codeMode: readonly string[]
  web: boolean
}

/** The lean profile of every shipped agent, by id. A new agent must be added here. */
const PROFILES: Readonly<Record<string, Profile>> = {
  coder: { hidden: false, codeMode: ["dep_scan", "dep_apply", "version_gap_scan"], web: true },
  mechanic: { hidden: false, codeMode: [], web: false },
  researcher: { hidden: false, codeMode: ["repomix_pack"], web: true },
  "adversarial-challenger": { hidden: false, codeMode: [], web: true },
  "code-challenger": { hidden: false, codeMode: ["challenge_scan", "challenge_lib_facts"], web: true },
  "refactor-challenger": { hidden: false, codeMode: ["challenge_scan", "challenge_lib_facts"], web: true },
  "code-reviewer": { hidden: false, codeMode: [], web: false },
  "pr-reviewer": { hidden: true, codeMode: [], web: false },
  "security-auditor": { hidden: false, codeMode: [], web: false },
  seance: { hidden: false, codeMode: ["seance_read"], web: false },
  architect: { hidden: false, codeMode: [], web: true },
  "external-repo-worker": { hidden: false, codeMode: ["repomix_pack"], web: true },
  implementer: { hidden: true, codeMode: [], web: false },
  "implementer-high": { hidden: true, codeMode: [], web: false },
  operator: { hidden: true, codeMode: [], web: false },
  shepherd: { hidden: true, codeMode: ["delivery_land", "delivery_cleanup"], web: false },
  orchestrator: {
    hidden: false,
    codeMode: ["delivery_land", "delivery_cleanup", "seance_read", "subagent_worktree_merge"],
    web: true,
  },
  "a11y-auditor": { hidden: false, codeMode: ["browser", "design_impeccable_scan"], web: true },
  "design-critic": { hidden: false, codeMode: ["browser", "design_impeccable_scan"], web: true },
  "ui-implementer": { hidden: false, codeMode: ["browser", "design_impeccable_scan"], web: false },
  "ui-ux-specialist": { hidden: false, codeMode: ["browser", "design_impeccable_scan"], web: true },
  "journey-scribe": { hidden: true, codeMode: ["journeys_index"], web: false },
  "journey-validator": { hidden: true, codeMode: ["browser"], web: false },
  "speckit-sync": { hidden: true, codeMode: [], web: false },
  "speckit-verify": { hidden: true, codeMode: [], web: false },
  "ledger-auditor-fast": { hidden: true, codeMode: [], web: false },
  "ledger-auditor": { hidden: true, codeMode: [], web: false },
  "ledger-auditor-high": { hidden: true, codeMode: [], web: false },
  spec: { hidden: false, codeMode: ["parley", "speckit_setup", "speckit_start"], web: false },
  debug: { hidden: false, codeMode: ["worktree_create", "worktree_remove"], web: true },
  refactor: { hidden: false, codeMode: [], web: true },
  concept: { hidden: false, codeMode: ["parley", "wire-dsl_*"], web: true },
  "whats-new": { hidden: false, codeMode: [], web: true },
}

/** Agents that keep a denylist: journey-validator drives the product through MCP tools named per project. */
const DENYLIST = new Set(["journey-validator"])

/** Agents that change state without the edit tool. */
const WRITERS = new Set(["shepherd"])

/**
 * Code Mode tools a Pi child reaches through another tool: it has no parley panel, so it asks its supervisor,
 * it creates and removes worktrees with git through `bash`, and the design agents drive the design package's
 * Playwright MCP server. The orchestrator reads a child's transcript through pi-subagents' `subagent` status
 * and merges a child's worktree with git through `bash`.
 */
const PI_EQUIVALENTS: Readonly<Record<string, string>> = {
  parley: "contact_supervisor",
  worktree_create: "bash",
  worktree_remove: "bash",
  browser: "mcp:playwright",
  seance_read: "subagent",
  subagent_worktree_merge: "bash",
}

/** Optional MCP tools a Pi agent leaves out: an `mcp:` entry for a server that is not configured fails the launch. */
const PI_OPTIONAL: ReadonlySet<string> = new Set(["wire-dsl_*"])

/**
 * Code Mode tools a Pi agent must not have. A pi-subagents child has no UI, and with `"delivery": {"confirm": false}`
 * pi's `delivery_land` merges unasked, so on pi the interactive lead lands and cleans up, not a delivery agent.
 */
const PI_WITHHELD: Readonly<Record<string, readonly string[]>> = {
  orchestrator: ["delivery_land", "delivery_cleanup"],
  shepherd: ["delivery_land", "delivery_cleanup"],
}

type Agent = { plugin: string; id: string; hidden: boolean; rules: AgentPermission[] }

function agents(): Agent[] {
  return [...new Bun.Glob("*/common/agents/*.md").scanSync(PLUGINS)].filter((file) => !isTranslatedAgentFile(file)).sort().map((file) => {
    const text = readFileSync(path.join(PLUGINS, file), "utf8")
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ""
    const data = (Bun.YAML.parse(front) ?? {}) as { hidden?: boolean; permissions?: AgentPermission[] }
    const [plugin = "", , , name = ""] = file.split("/")
    return { plugin, id: name.replace(/(\.opencode)?\.md$/, ""), hidden: data.hidden === true, rules: data.permissions ?? [] }
  })
}

// A skill's file may be its OpenCode variant (`SKILL.opencode.md`), which the OpenCode tree ships as SKILL.md.
const skillFiles = () => openCodeForms("SKILL.md").flatMap((name) => [...new Bun.Glob(`*/common/skills/*/${name}`).scanSync(PLUGINS)])
const shipped = new Set(skillFiles().map((file) => file.split("/")[3] as string))

/** Upstream skills the design-upstream-preflight table routes to; design agents may allow them. */
const upstream = new Set(
  readFileSync(path.join(PLUGINS, "design/common/skills/design-upstream-preflight/SKILL.md"), "utf8")
    .split("\n")
    .flatMap((line) => [...(UPSTREAM_ROW.exec(line)?.[1] ?? "").matchAll(/`([\w-]+)`/g)].map((match) => match[1] as string)),
)
const known = [...shipped, ...upstream]

const routerOf = new Map<string, string>()
for (const file of skillFiles()) {
  const text = readFileSync(path.join(PLUGINS, file), "utf8")
  if (!text.includes("| Load skill |")) continue
  for (const line of text.split("\n")) {
    const member = ROUTER_ROW.exec(line)?.[1]
    if (member !== undefined) routerOf.set(member, file.split("/")[3] as string)
  }
}

const allows = (agent: Agent, action: string, resource = "*") => permissionEffect(agent.rules, action, resource) === "allow"

test("pi agent variants are excluded from OpenCode agent discovery", () => {
  expect(isTranslatedAgentFile("agent.pi.md")).toBe(true)
  expect(isTranslatedAgentFile("agent.omp.md")).toBe(true)
  expect(isTranslatedAgentFile("agent.claude.md")).toBe(true)
  expect(isTranslatedAgentFile("agent.md")).toBe(false)
})

test("the upstream table and the routers parse", () => {
  expect(upstream.has("html-wireframe")).toBe(true)
  expect(upstream.has("impeccable")).toBe(false)
  expect(upstream.has("accessibility")).toBe(true)
  expect(routerOf.get("lang-rust-quality")).toBe("lang-rust")
})

test("every shipped agent has a profile", () => {
  for (const agent of agents()) expect({ id: agent.id, profiled: agent.id in PROFILES }).toEqual({ id: agent.id, profiled: true })
})

test("an agent's skill rules are family patterns or ids that exist, never a blanket allow", () => {
  for (const agent of agents()) {
    for (const rule of agent.rules.filter((rule) => rule.action === "skill" && rule.effect === "allow")) {
      const { resource } = rule
      const pattern = resource.endsWith("*")
      const prefix = pattern ? resource.slice(0, -1) : resource
      const valid = prefix.length > 0 && !prefix.includes("*")
      const matches = pattern ? known.some((id) => id.startsWith(prefix)) : known.includes(resource)
      expect({ agent: agent.id, resource, valid, matches }).toEqual({ agent: agent.id, resource, valid: true, matches: true })
    }
    expect({ agent: agent.id, unknown: permissionEffect(agent.rules, "skill", "not-a-shipped-skill") }).toEqual({
      agent: agent.id,
      unknown: "deny",
    })
  }
})

test("an agent that may load a router member may load its router", () => {
  for (const agent of agents()) {
    for (const [member, router] of routerOf) {
      if (!allows(agent, "skill", member)) continue
      expect({ agent: agent.id, member, router, allowed: allows(agent, "skill", router) }).toEqual({
        agent: agent.id,
        member,
        router,
        allowed: true,
      })
    }
  }
})

test("concept may load every skill that design-guide routes to", () => {
  const concept = agents().find((agent) => agent.id === "concept") as Agent
  const guide = readFileSync(path.join(PLUGINS, "design/common/skills/design-guide/SKILL.md"), "utf8")
  const routed = [...guide.matchAll(/\|[^|]*\|\s*`([\w-]+)`\s*\|/g)].map((match) => match[1] as string)
  expect(routed.length).toBeGreaterThan(10)
  for (const skill of routed) expect({ skill, allowed: allows(concept, "skill", skill) }).toEqual({ skill, allowed: true })
})

test("execute, web access and hidden match each agent's profile", () => {
  for (const agent of agents()) {
    const profile = PROFILES[agent.id] as Profile
    expect({ id: agent.id, hidden: agent.hidden }).toEqual({ id: agent.id, hidden: profile.hidden })
    if (DENYLIST.has(agent.id)) {
      for (const action of ["webfetch", "websearch", "skill"]) expect(permissionEffect(agent.rules, action)).toBe("deny")
      continue
    }
    expect({ id: agent.id, first: agent.rules[0] }).toEqual({ id: agent.id, first: { action: "*", resource: "*", effect: "deny" } })
    expect({ id: agent.id, execute: allows(agent, "execute") }).toEqual({ id: agent.id, execute: profile.codeMode.length > 0 })
    for (const tool of profile.codeMode) expect({ id: agent.id, tool, allowed: allows(agent, tool) }).toEqual({ id: agent.id, tool, allowed: true })
    const web = allows(agent, "webfetch") || allows(agent, "websearch")
    expect({ id: agent.id, web }).toEqual({ id: agent.id, web: profile.web })
  }
})

test("a Pi agent keeps its profile's Code Mode tools, and has the web tools exactly when its profile has web access", () => {
  for (const agent of piAgents(PLUGINS)) {
    const profile = PROFILES[agent.id]
    if (profile === undefined || DENYLIST.has(agent.id)) continue
    const withheld = PI_WITHHELD[agent.id] ?? []
    const codeMode = profile.codeMode
      .filter((tool) => !PI_OPTIONAL.has(tool) && !withheld.includes(tool))
      .map((tool) => PI_EQUIVALENTS[tool] ?? tool)
    const missing = [...codeMode, ...(profile.web ? PI_WEB_TOOLS : [])].filter((tool) => !agent.tools.includes(tool))
    const unprofiledWeb = profile.web ? [] : agent.tools.filter((tool) => PI_WEB_TOOLS.includes(tool))
    expect({ plugin: agent.plugin, id: agent.id, missing, unprofiledWeb }).toEqual({
      plugin: agent.plugin,
      id: agent.id,
      missing: [],
      unprofiledWeb: [],
    })
  }
})

test("the pi orchestrator and shepherd have neither delivery_land nor delivery_cleanup, nor the bundles that provide them", () => {
  const delivery = piAgents(PLUGINS).filter((agent) => agent.plugin === "delivery")
  expect(delivery.map((agent) => agent.id).sort()).toEqual(Object.keys(PI_WITHHELD).sort())
  for (const agent of delivery) {
    const withheld = PI_WITHHELD[agent.id] ?? []
    expect({ id: agent.id, tools: agent.tools.filter((tool) => withheld.includes(tool)) }).toEqual({ id: agent.id, tools: [] })
    expect({ id: agent.id, bundles: agent.extensions.filter((source) => /delivery-(land|cleanup)/.test(source)) }).toEqual({ id: agent.id, bundles: [] })
  }
})

test("a Pi agent lists only shipped skills its OpenCode form allows, and inherits the catalog only when that form allows a skill", () => {
  const openCode = new Map(agents().map((agent) => [`${agent.plugin}/${agent.id}`, agent]))
  for (const agent of piAgents(PLUGINS)) {
    const source = openCode.get(`${agent.plugin}/${agent.id}`)
    if (source === undefined) continue
    const refused = agent.skills.filter((skill) => !shipped.has(skill) || !allows(source, "skill", skill))
    const allowsSkills = source.rules.some((rule) => rule.action === "skill" && rule.effect === "allow")
    expect({ plugin: agent.plugin, id: agent.id, refused, inherits: agent.inheritSkills && !allowsSkills }).toEqual({
      plugin: agent.plugin,
      id: agent.id,
      refused: [],
      inherits: false,
    })
  }
})

test("read-only agents get the lean subagent prompt by default", () => {
  for (const agent of agents()) {
    const edits = agent.rules.some((rule) => rule.action === "edit" && rule.effect === "allow")
    if (DENYLIST.has(agent.id) || WRITERS.has(agent.id) || edits) continue
    expect({ id: agent.id, lean: DEFAULT_LEAN_AGENTS.includes(agent.id) }).toEqual({ id: agent.id, lean: true })
  }
})

test("a fallback copy of an agent keeps its owner's profile", () => {
  const byId = Map.groupBy(agents(), (agent) => agent.id)
  for (const [id, copies] of byId) {
    const [owner, ...rest] = copies
    for (const copy of rest)
      expect({ id, plugin: copy.plugin, hidden: copy.hidden, rules: copy.rules }).toEqual({
        id,
        plugin: copy.plugin,
        hidden: owner?.hidden ?? false,
        rules: owner?.rules ?? [],
      })
  }
})
