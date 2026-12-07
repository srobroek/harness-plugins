import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isPiChildAgent } from "@srobroek/opencode-lib/pi-child-agent"
import { commandMutates, isDependencyFile } from "../shared/report-only.js"

export const REPORT_ONLY_REASON =
  "blocked by whats-new (report-only): this agent reports what changed and changes nothing itself. Do not " +
  "edit dependency manifests or lockfiles, or run installers or upgrade commands while researching."

/** pi-subagents tags each native child prompt and names its child session from the selected agent. */
export function isWhatsNewWorkflow(systemPrompt: string, sessionName: string | undefined, isChild: boolean): boolean {
  return isPiChildAgent("whats-new", systemPrompt, sessionName, isChild)
}

/**
 * True when a tool call loads the whats-new skill: pi loads a skill by reading its SKILL.md.
 * Any path ending `whats-new/SKILL.md` counts, whichever package or harness tree it sits in.
 */
export function loadsWhatsNewSkill(event: ToolCallLike): boolean {
  if (event.toolName !== "read") return false
  const input = event.input && typeof event.input === "object" ? event.input as Record<string, unknown> : {}
  const target = [input.path, input.file_path].find((value): value is string => typeof value === "string")
  return target !== undefined && /(^|[\\/])whats-new[\\/]SKILL\.md$/.test(target.trim())
}

/** True when user input runs the skill as a command: `/skill:whats-new`, alone or with arguments. */
export function runsWhatsNewSkillCommand(text: string): boolean {
  return /^\/skill:whats-new(\s|$)/.test(text.trimStart())
}

/** `WHATS_NEW_READONLY=1` turns the gate on for the whole session, for a launcher that runs whats-new work. */
export function readonlyByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WHATS_NEW_READONLY === "1"
}

export type ToolCallLike = { toolName: string; input: unknown }

export function reportOnlyBlockReason(event: ToolCallLike): string | undefined {
  const input = event.input && typeof event.input === "object" ? event.input as Record<string, unknown> : {}
  const target = [input.path, input.file_path].find((value): value is string => typeof value === "string")
  if ((event.toolName === "write" || event.toolName === "edit") && target !== undefined && isDependencyFile(target)) {
    return REPORT_ONLY_REASON
  }
  if (event.toolName === "bash" && typeof input.command === "string" && commandMutates(input.command)) {
    return REPORT_ONLY_REASON
  }
  if (event.toolName === "dep_apply") return REPORT_ONLY_REASON
  return undefined
}

export function blocksWhatsNewToolCall(
  event: ToolCallLike,
  systemPrompt: string,
  sessionName: string | undefined,
  isChild: boolean,
): boolean {
  return isWhatsNewWorkflow(systemPrompt, sessionName, isChild) && reportOnlyBlockReason(event) !== undefined
}

/**
 * The gate is keyed on the skill: it turns on once the session loads the whats-new skill (a read of its
 * SKILL.md or `/skill:whats-new`), when `WHATS_NEW_READONLY=1` is set, or in a pi-subagents whats-new child.
 * So the skill runs report-only in place in any pi session, a Kiro Crew-run one included. Once on, it stays
 * on for the rest of the session.
 */
export default function registerReportOnlyGate(pi: ExtensionAPI): void {
  let skillLoaded = false
  pi.on("session_start", () => {
    skillLoaded = false
  })
  pi.on("input", (event) => {
    if (runsWhatsNewSkillCommand(event.text)) skillLoaded = true
    return { action: "continue" as const }
  })
  pi.on("tool_call", (event, ctx) => {
    if (loadsWhatsNewSkill(event)) {
      skillLoaded = true
      return undefined
    }
    const header = ctx.sessionManager.getHeader() as { parentSession?: unknown } | undefined
    const child = typeof header?.parentSession === "string"
    const prompt = ctx.getSystemPrompt() ?? ""
    if (!skillLoaded && !readonlyByEnv() && !isWhatsNewWorkflow(prompt, pi.getSessionName(), child)) return
    const reason = reportOnlyBlockReason(event)
    return reason ? { block: true, reason } : undefined
  })
}
