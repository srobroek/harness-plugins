import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentPermission } from "@srobroek/opencode-lib/agent-files"
import { readOfferedMode } from "@srobroek/opencode-lib/pi-mode-registry"
import { decideToolCall } from "../../modes/pi-src/policy.ts"
import { SPEC_HELPERS, SPEC_SHELL_ALLOW, SPEC_SHELL_DENY, SPEC_TOOLS, specMode } from "./spec-mode.ts"

const PLUGIN = join(import.meta.dir, "..")

function frontmatter(file: string): Record<string, unknown> {
  const text = readFileSync(file, "utf8")
  return Bun.YAML.parse(/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "") as Record<string, unknown>
}

const agentRules = frontmatter(join(PLUGIN, "agents.src", "spec.md")).permissions as AgentPermission[]
const patterns = (action: string, effect: AgentPermission["effect"]) =>
  agentRules.filter((rule) => rule.action === action && rule.effect === effect).map((rule) => rule.resource)

describe("the spec mode stays in step with the spec agent", () => {
  test("its shell allowlist and denials are the agent's", () => {
    expect(SPEC_SHELL_ALLOW).toEqual(patterns("shell", "allow"))
    expect(SPEC_SHELL_DENY).toEqual(patterns("shell", "deny"))
  })

  test("its helpers are the agent's, with pi's scout for OpenCode's explore", () => {
    expect(SPEC_HELPERS).toEqual(patterns("subagent", "allow").map((name) => (name === "explore" ? "scout" : name)))
  })

  test("its tools include the speckit tools of the spec phases, and no implement-time watch", () => {
    expect(SPEC_TOOLS).toEqual(expect.arrayContaining(["speckit_setup", "speckit_start", "speckit_commit"]))
    expect(SPEC_TOOLS).not.toContain("speckit_watch")
    expect(SPEC_TOOLS).not.toContain("contact_supervisor")
  })

  test("its tools leave out every Kiro Crew launcher, since a Crew child can write anywhere", () => {
    for (const tool of ["spawn_run", "spawn_continue", "workflow_run", "workflow_rerun_subtree"]) {
      expect(SPEC_TOOLS).not.toContain(`mcp__kirocrew_core__${tool}`)
      expect(readOfferedMode(specMode(() => "body"))?.tools).not.toContain(`mcp__kirocrew_core__${tool}`)
    }
  })
})

// Invariant: in spec mode nothing can cause a write outside the spec, directly or through work it starts. A Crew child
// gets an agent that can write anywhere: `spawn_run` takes any agent name (the default and `kirocrew-research` both have
// fs_write and execute_bash), and a workflow can start a UI writer (design-review's fix phase). The guard checks only the
// tool name, so every tool that starts or resumes work is denied; tools that only read a run stay allowed.
const CREW = "mcp__kirocrew_core__"
const env = { cwd: "/repo", home: "/home/u" }
describe("the modes guard on Kiro Crew's delegation tools in spec mode", () => {
  test.each([
    ["spawn_run", { task: "look up X" }, "deny"],
    ["spawn_run", { agent: "kirocrew-research", task: "look up X" }, "deny"],
    ["spawn_run", { agent: "kirocrew-worker", task: "edit src/app.ts" }, "deny"],
    ["spawn_continue", { conversation: "r1", task: "go on" }, "deny"],
    ["spawn_status", { agent_id: "r1" }, "allow"],
    ["workflow_run", { workflow: "design-review", args: { fix: true } }, "deny"],
    ["workflow_run", { intent: "research the origin of pizza" }, "deny"],
    ["workflow_rerun_subtree", { run_id: "w1", from_index: 2 }, "deny"],
    ["workflow_status", { run_id: "w1" }, "allow"],
    ["workflow_result", { run_id: "w1" }, "allow"],
    ["spawn_steer", {}, "deny"],
    ["spawn_release", {}, "deny"],
    ["workflow_cancel", {}, "deny"],
    ["artifact_save", {}, "deny"],
    ["send_message", {}, "deny"],
    ["set_project", {}, "deny"],
  ] as const)("%s %j is %s", (tool, input, effect) => {
    expect(decideToolCall(specMode(() => "body"), `${CREW}${tool}`, input, env).effect).toBe(effect)
  })
})

const shippedBody = () =>
  readFileSync(join(PLUGIN, "pi", "agents", "spec.md"), "utf8")
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .trim()

describe("specMode", () => {
  test("is a valid offer whose role is the shipped agent body, told it runs as the main session", () => {
    const mode = specMode(shippedBody)
    expect(readOfferedMode(mode)).toEqual(mode)
    expect(mode.role).toStartWith("You run as the main session")
    expect(mode.role).toContain("You drive one SpecKit feature")
    expect(mode.role).not.toContain("subagentOnlyExtensions")
  })

  test("still offers a short role when the agent file cannot be read", () => {
    const mode = specMode(() => {
      throw new Error("missing")
    })
    expect(readOfferedMode(mode)?.role).toContain("Drive one SpecKit feature")
  })
})
