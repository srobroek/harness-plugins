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
 * True when a tool call loads the whats-new skill: pi loads a skill by reading its SKILL.md, and Kiro Crew
 * loads it natively with `skill_search` action `read` on the skill's key. Any path ending
 * `whats-new/SKILL.md` counts, whichever package or harness tree it sits in; a Crew key counts when it is
 * `whats-new` or ends in `/whats-new`.
 */
export function loadsWhatsNewSkill(event: ToolCallLike): boolean {
  const input = event.input && typeof event.input === "object" ? event.input as Record<string, unknown> : {}
  if (/(^|__)skill_search$/.test(event.toolName)) {
    return input.action === "read" && typeof input.key === "string" && /(^|\/)whats-new$/.test(input.key.trim())
  }
  if (event.toolName !== "read") return false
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

/** The session entry that records the gate turned on, so a reload or resume keeps it on. */
export const ACTIVE_ENTRY = "whats-new-report-only"

type EntryLike = { type: string; customType?: string }

/** True when the session file already records the gate as on. */
export function activeInEntries(entries: readonly EntryLike[]): boolean {
  return entries.some((entry) => entry.type === "custom" && entry.customType === ACTIVE_ENTRY)
}

/**
 * The gate is keyed on the skill: it turns on once the session loads the whats-new skill (a read of its
 * SKILL.md, Crew's `skill_search` read, or `/skill:whats-new`), when `WHATS_NEW_READONLY=1` is set, or in a
 * pi-subagents whats-new child. So the skill runs report-only in place in any pi session, a Kiro Crew-run one
 * included. Once on, it stays on for the rest of the session: the activation is written to the session file
 * and read back on every `session_start`, so a reload or resume keeps it and a new session starts without it.
 */
export default function registerReportOnlyGate(pi: ExtensionAPI): void {
  let skillLoaded = false
  const activate = () => {
    if (skillLoaded) return
    skillLoaded = true
    pi.appendEntry(ACTIVE_ENTRY, { active: true })
  }
  pi.on("session_start", (_event, ctx) => {
    skillLoaded = activeInEntries(ctx.sessionManager.getEntries() as readonly EntryLike[])
  })
  pi.on("input", (event) => {
    if (runsWhatsNewSkillCommand(event.text)) activate()
    return { action: "continue" as const }
  })
  pi.on("tool_call", (event, ctx) => {
    if (loadsWhatsNewSkill(event)) {
      activate()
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
