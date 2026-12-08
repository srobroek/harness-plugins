/**
 * The `spec` mode speckit-beads offers to the `modes` extension's `/mode` and its cycle shortcut.
 * The `modes` extension enforces these rules on every tool call while the mode is on; this package
 * only describes the mode (`@srobroek/opencode-lib/pi-mode-registry`).
 *
 * The rules follow the `spec` agent's OpenCode permissions (`agents.src/spec.md`): its shell
 * allowlist and its branch and switch denials, its helpers (`scout` stands in for OpenCode's
 * `explore`), and its `.env` reads. The main session has a user to ask, so where the agent's rules
 * fall through to deny, the mode asks instead: an edit outside `specs/` and `.specify/`, and any
 * command off the allowlist. `git push` and `rm -rf` are still refused.
 * `spec-mode.test.ts` keeps the shell rules in step with the agent's.
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { AgentPermission } from "@srobroek/opencode-lib/agent-files"
import type { OfferedMode } from "@srobroek/opencode-lib/pi-mode-registry"

type Effect = AgentPermission["effect"]
const rule = (action: string, resource: string, effect: Effect): AgentPermission => ({ action, resource, effect })

/** The shell commands the spec agent runs without asking, as in its OpenCode permissions. */
export const SPEC_SHELL_ALLOW: readonly string[] = [
  "bd *",
  "BEADS_DOLT_SHARED_SERVER= BEADS_DIR=*bd-embedded-write-runner.js* -- bd *",
  "specify *",
  ".specify/scripts/*",
  ".specify/extensions/*",
  "bash .specify/*",
  "sh .specify/*",
  "git status*",
  "git diff*",
  "git log*",
  "git show*",
  "git branch*",
  "git rev-parse*",
  "git ls-files*",
  "git merge-base*",
  "git switch *",
]

/** Branch and switch forms the spec agent may never run, as in its OpenCode permissions. */
export const SPEC_SHELL_DENY: readonly string[] = [
  "git branch* -d*",
  "git branch* -D*",
  "git branch* --delete*",
  "git branch* -m*",
  "git branch* -M*",
  "git branch* --move*",
  "git branch* -f*",
  "git branch* --force*",
  "git switch* --discard-changes*",
  "git switch* -f*",
  "git switch* --force*",
  "git switch* -C*",
]

/** What the agent's boundary forbids outright: pushing and recursive deletes. */
const NEVER: readonly string[] = ["git push*", "git -C * push*", "git -c * push*", "rm -rf*"]

/** The helpers the spec agent may launch on pi. */
export const SPEC_HELPERS: readonly string[] = ["scout", "researcher", "architect", "speckit-verify", "speckit-sync"]

/**
 * The pi tools the spec mode may call: the spec agent's file, shell and helper tools and the speckit tools of the spec phases.
 * Under Kiro Crew the helpers launch with `spawn_run` (pi names Crew's MCP tool `mcp__kirocrew_core__spawn_run`). The modes
 * guard checks only the tool name for it, not the helper: Crew has no `scout` or `researcher` agent, so the helper's name
 * and role go in the task text. The rest of the delegation flow is allowed with it: `spawn_continue` resumes a researcher
 * that returned `DELEGATE` lines, `spawn_status` reads a run, and a phase chain that reruns parts uses the workflow tools.
 * Crew tools that steer, release or cancel other work, or write outside the spec, stay denied.
 */
const CREW_DELEGATION_TOOLS: readonly string[] = [
  "spawn_run",
  "spawn_continue",
  "spawn_status",
  "workflow_run",
  "workflow_status",
  "workflow_result",
  "workflow_rerun_subtree",
].map((name) => `mcp__kirocrew_core__${name}`)

export const SPEC_TOOLS: readonly string[] = [
  "read",
  "ls",
  "grep",
  "find",
  "bash",
  "edit",
  "write",
  "subagent",
  ...CREW_DELEGATION_TOOLS,
  "speckit_setup",
  "speckit_start",
  "speckit_commit",
]

export const SPEC_RULES: readonly AgentPermission[] = [
  rule("*", "*", "deny"),
  rule("read", "*", "allow"),
  rule("read", "*.env", "ask"),
  rule("read", "*.env.*", "ask"),
  rule("read", "*.env.example", "allow"),
  rule("external_directory", "*", "ask"),
  rule("edit", "*", "ask"),
  rule("edit", "specs/*", "allow"),
  rule("edit", ".specify/*", "allow"),
  rule("shell", "*", "ask"),
  ...SPEC_SHELL_ALLOW.map((pattern) => rule("shell", pattern, "allow")),
  ...SPEC_SHELL_DENY.map((pattern) => rule("shell", pattern, "deny")),
  ...NEVER.map((pattern) => rule("shell", pattern, "deny")),
  // Standalone pi only: these rules gate `subagent` by helper name. Under Kiro Crew `spawn_run` carries no agent name, so
  // the guard allows it by tool name alone (SPEC_TOOLS).
  rule("subagent", "*", "deny"),
  ...SPEC_HELPERS.map((name) => rule("subagent", name, "allow")),
]

/** Prepended to the agent's instructions: they are written for a child that asks through its supervisor. */
const MAIN_SESSION_NOTE =
  "You run as the main session, not as a subagent. Where these instructions say to ask through your supervisor with `contact_supervisor`, ask the user directly in your reply instead, one question at a time with your recommendation."

/** The body of the shipped `pi/agents/spec.md`, read next to the bundle in `pi/extensions/`. */
export function shippedSpecRole(): string {
  return readFileSync(fileURLToPath(new URL("../agents/spec.md", import.meta.url)), "utf8")
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .trim()
}

/** The `spec` mode, with `role` the agent's instructions (the shipped file by default). */
export function specMode(role: () => string = shippedSpecRole): OfferedMode {
  let body: string
  try {
    body = role()
  } catch {
    body = "Drive one SpecKit feature from setup through specify, clarify, plan, tasks as beads and analyze, with the speckit tools."
  }
  return {
    id: "spec",
    name: "Spec",
    purpose:
      "you drive one SpecKit feature from setup through specify, clarify, plan, tasks as beads and analyze. You write spec artifacts and never implement.",
    allowed: "`specs/` and `.specify/`; any other edit needs the user's approval",
    next: "leave with `/mode off` to implement, or run `/speckit.implement`",
    tools: SPEC_TOOLS,
    rules: SPEC_RULES,
    role: `${MAIN_SESSION_NOTE}\n\n${body}`,
  }
}
