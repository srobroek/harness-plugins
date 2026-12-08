// The Pi pr-reviewer reads untrusted pull request content, so this gate holds its `bash` and `read`
// calls to the two `gh` reads its prompt names, one command per call, and to the skill files
// pi-subagents gives the child. Every other bash command and every other read is refused. The agent
// carries no `tools` allowlist, so the child's tool selection is unset (Pi defaults plus explicitly loaded extensions); this gate
// is therefore the evidence boundary and refuses every tool except `bash`, `read` (both gated) and
// `contact_supervisor`. The gate acts only in a pr-reviewer child: a pi-subagents child, or a Kiro
// Crew `spawn_run` child whose task names the agent (see `isCrewPrReviewer`).

import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isPiChildAgent } from "@srobroek/opencode-lib/pi-child-agent"

export const PR_REVIEWER = "pr-reviewer"

/** The line that names the agent: pi-subagents puts it in the child's system prompt; a Kiro Crew caller puts it in the task. */
export const PR_REVIEWER_TAG = `<active_agent name="${PR_REVIEWER}"/>`

/** Set by Kiro Crew's pi launcher in every pi session it starts. */
export const CREW_GATE_ENV = "KIROCREW_PI_GATE_SESSION"

/** The session key Kiro Crew gives each process; a `spawn_run` child's key is `subagent:<id>`. */
export const CREW_SESSION_KEY_ENV = "KIROCREW_SESSION_KEY"

/** The text of a session entry when it is a user message, else `undefined`. */
function userText(entry: unknown): string | undefined {
  const message = (entry as { type?: unknown; message?: { role?: unknown; content?: unknown } })?.message
  if ((entry as { type?: unknown })?.type !== "message" || message?.role !== "user") return undefined
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
}

/**
 * Whether this is a Kiro Crew `spawn_run` pr-reviewer child. Two keys, both required:
 * - the session is a `spawn_run` child: Crew's pi launcher set `CREW_GATE_ENV`, and the session key
 *   Crew gives the child is `subagent:<id>`. A parent (`dashboard:`, `cron:`, a channel) never
 *   matches, so a parent that forwards the tagged brief is not gated.
 * - the child is the pr-reviewer: Crew passes a pi child no agent name, so the caller puts
 *   `PR_REVIEWER_TAG` on a line of its own in the task. Only the session's first user message counts:
 *   that is the caller's task, and pull request content arrives later.
 * shortcut: a caller that leaves the tag out gets an ungated child; the shipped delivery orchestrator
 * and the README tell callers to add it. Upgrade when Crew hands a pi child its agent name.
 */
export function isCrewPrReviewer(entries: readonly unknown[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env[CREW_GATE_ENV] || !env[CREW_SESSION_KEY_ENV]?.startsWith("subagent:")) return false
  for (const entry of entries) {
    const text = userText(entry)
    if (text !== undefined) return text.split("\n").some((line) => line.trim() === PR_REVIEWER_TAG)
  }
  return false
}

const NUMBER = "[1-9][0-9]*"
const REPO = "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+"
const FIELDS = "[A-Za-z]+(?:,[A-Za-z]+)*"

/** The only commands the agent may run, whole: no operator, redirection, substitution or second line fits. */
const FORGE_READS: readonly RegExp[] = [
  new RegExp(`^gh pr view ${NUMBER} --repo ${REPO} --json ${FIELDS}$`),
  new RegExp(`^gh pr diff ${NUMBER} --repo ${REPO}$`),
]

export const COMMAND_REASON =
  "blocked by agent-reviewer: pr-reviewer runs only `gh pr view <number> --repo <owner>/<name> --json <fields>` " +
  "and `gh pr diff <number> --repo <owner>/<name>`, one command per call. Report anything else as an evidence gap."

export const TOOL_REASON =
  "blocked by agent-reviewer: pr-reviewer may use only its two gh reads (bash) and skill-file reads. " +
  "Edit, write, search, MCP and every other inherited tool are refused. Report the gap as missing evidence."

/**
 * The one tool besides `bash` and `read` the child may call. `contact_supervisor` messages the
 * parent session: it runs no command, reads no file and reaches no network service. Its native
 * implementation writes one bounded request to pi-subagents' own supervisor channel, never to the
 * project, and the child needs it to report a blocker. A Kiro Crew child has no supervisor channel
 * and reports a blocker in its final reply instead. Anything else, including inherited MCP tools
 * such as Kiro Crew's, is denied by name.
 */
const ALLOWED_OTHER_TOOLS: ReadonlySet<string> = new Set(["contact_supervisor"])

export const READ_REASON =
  "blocked by agent-reviewer: pr-reviewer reads only the skill files listed in its prompt, never repository " +
  "or other local files. Review from the two gh reads."

export type ToolCallLike = { toolName: string; input: unknown }

/** Resolves a path to its canonical form; throws when it cannot, like `fs.realpathSync`. */
export type Realpath = (target: string) => string

/** The directories of the skills pi-subagents lists in a child's system prompt. */
export function skillDirectories(systemPrompt: string): string[] {
  const block = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(systemPrompt)?.[1] ?? ""
  return [...block.matchAll(/<location>([^<]+)<\/location>/g)]
    .map((match) => (match[1] as string).trim())
    .filter((location) => path.isAbsolute(location))
    .map((location) => path.dirname(path.normalize(location)))
}

/** A read path as Pi's read tool resolves it: a leading `@` dropped, `~` expanded, relative to `cwd`. */
function resolveReadPath(value: string, cwd: string, home: string): string {
  const bare = value.startsWith("@") ? value.slice(1) : value
  const expanded = bare === "~" ? home : bare.startsWith("~/") ? path.join(home, bare.slice(2)) : bare
  return path.resolve(cwd, expanded)
}

/** `target` within `dir` once both are canonical, so a symlink inside a skill directory cannot reach outside it. */
function within(target: string, dir: string, realpath: Realpath): boolean {
  try {
    const real = realpath(dir)
    return target === real || target.startsWith(`${real}${path.sep}`)
  } catch {
    return false
  }
}

/**
 * Why the gate refuses a pr-reviewer tool call, or `undefined` when the call is within its surface.
 * A read whose target cannot be resolved (missing, unreadable) is refused.
 */
export function prReviewerBlockReason(
  event: ToolCallLike,
  systemPrompt: string,
  cwd: string,
  home = homedir(),
  realpath: Realpath = realpathSync,
): string | undefined {
  const input = event.input !== null && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {}
  if (event.toolName === "bash") {
    const command = typeof input.command === "string" ? input.command.trim() : ""
    return FORGE_READS.some((read) => read.test(command)) ? undefined : COMMAND_REASON
  }
  if (event.toolName === "read") {
    if (typeof input.path !== "string") return READ_REASON
    let target: string
    try {
      target = realpath(resolveReadPath(input.path, cwd, home))
    } catch {
      return READ_REASON
    }
    return skillDirectories(systemPrompt).some((dir) => within(target, dir, realpath)) ? undefined : READ_REASON
  }
  return ALLOWED_OTHER_TOOLS.has(event.toolName) ? undefined : TOOL_REASON
}

/**
 * Registers the gate. It matches a pi-subagents child by its `<active_agent>` prompt tag only, not by
 * session name: OMP loads this bundle too and may name a child session after its agent, and there
 * the gate must stay inert, since OMP's pr-reviewer reads through its `github` tool. It also matches
 * a Kiro Crew child by its task (`isCrewPrReviewer`).
 */
export default function registerPrReviewerGate(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("tool_call", (event, ctx) => {
    const prompt = ctx.getSystemPrompt?.() ?? ""
    const entries = ctx.sessionManager?.getEntries?.() ?? []
    if (!isPiChildAgent(PR_REVIEWER, prompt, undefined, true) && !isCrewPrReviewer(entries)) return
    const reason = prReviewerBlockReason(event, prompt, ctx.cwd)
    return reason ? { block: true, reason } : undefined
  })
}
