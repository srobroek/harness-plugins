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

  test("its tools include Kiro Crew's spawn_run, so its helpers can launch under Crew", () => {
    expect(SPEC_TOOLS).toContain("mcp__kirocrew_core__spawn_run")
    expect(readOfferedMode(specMode(() => "body"))?.tools).toContain("mcp__kirocrew_core__spawn_run")
  })
})

// Under Kiro Crew the spec agent launches helpers with spawn_run, resumes a researcher that returned DELEGATE lines with
// spawn_continue, reads a run with spawn_status, and sends a phase chain that reruns parts to workflow_run. Every tool
// of that flow must pass the modes guard; Crew tools that write elsewhere or end other work stay denied.
const CREW = "mcp__kirocrew_core__"
const env = { cwd: "/repo", home: "/home/u" }
describe("the modes guard on Kiro Crew's delegation tools in spec mode", () => {
  test.each([
    ["spawn_run", "allow"],
    ["spawn_continue", "allow"],
    ["spawn_status", "allow"],
    ["workflow_run", "allow"],
    ["workflow_status", "allow"],
    ["workflow_result", "allow"],
    ["workflow_rerun_subtree", "allow"],
    ["spawn_steer", "deny"],
    ["spawn_release", "deny"],
    ["workflow_cancel", "deny"],
    ["artifact_save", "deny"],
    ["send_message", "deny"],
    ["set_project", "deny"],
  ] as const)("%s is %s", (tool, effect) => {
    expect(decideToolCall(specMode(() => "body"), `${CREW}${tool}`, {}, env).effect).toBe(effect)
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
