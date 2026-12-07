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
 * True when a tool call asks for the whats-new skill body: pi loads a skill by reading its SKILL.md, and Kiro Crew
 * loads it natively with `skill_search` action `read` on the skill's key. Only a body read counts: a read tool
 * (`read`, `read_file`, `fs_read`, MCP-prefixed or not) whose path ends `whats-new/SKILL.md`, or a bash command
 * that runs a file reader (`cat`, `head`, `tail`, `less`, `more`, `bat`, `nl`, `sed`) on that path. Finding,
 * listing, grepping or naming the path does not: those show the filename, not the instructions. A Crew key
 * counts when it is `whats-new` or ends in `/whats-new`.
 */
export function loadsWhatsNewSkill(event: ToolCallLike): boolean {
  const input = event.input && typeof event.input === "object" ? event.input as Record<string, unknown> : {}
  if (/(^|__)skill_search$/.test(event.toolName)) {
    return input.action === "read" && typeof input.key === "string" && /(^|\/)whats-new$/.test(input.key.trim())
  }
  if (/(^|__)(read|read_file|fs_read)$/.test(event.toolName)) {
    return [input.path, input.file_path, input.filePath].some((value) => typeof value === "string" && SKILL_FILE.test(value))
  }
  if (event.toolName === "bash" && typeof input.command === "string") {
    // shortcut: splits on shell separators without parsing quotes; a reader hidden in a subshell or xargs is missed.
    return input.command.split(/&&|\|\||[;|\n]/).some((segment) => {
      const words = segment.trim().split(/\s+/)
      return FILE_READERS.has(words[0] ?? "") && words.slice(1).some((word) => SKILL_FILE.test(word.replace(/^['"]|['"]$/g, "")))
    })
  }
  return false
}

const SKILL_FILE = /(^|[^\w-])whats-new[\\/]SKILL\.md$/
const FILE_READERS = new Set(["cat", "head", "tail", "less", "more", "bat", "nl", "sed"])

/**
 * True when prompt or tool-result text carries the whats-new skill body. These are the shapes the skill arrives
 * in (kiro_crew 0.14.2.6, pi 1.8.0): Crew's `$whats-new` expansion and its trigger delivery write
 * `[Skill: <key>]`, its session-start delivery writes `### Skill: <key>`, `skill_search` renders a body as
 * `- **whats-new** (`<key>`): ...` followed by `[Skill instructions`, and pi expands `/skill:` into
 * `<skill name="whats-new" ...>`. A bare mention (`$whats-new`, an index line, a load hint) does not count.
 */
export function carriesWhatsNewSkill(text: string): boolean {
  return runsWhatsNewSkillCommand(text) ||
    /(^|\n)\[Skill: (?:[^\]\n]*\/)?whats-new\]/.test(text) ||
    /(^|\n)### Skill: (?:\S*\/)?whats-new[ \t]*(\n|$)/.test(text) ||
    /<skill name="whats-new"[\s>]/.test(text) ||
    /(^|\n)- \*\*whats-new\*\* \(`[^`\n]*`\):[^\n]*\n\s*\[Skill instructions/.test(text)
}

/** The text parts of a tool result's content. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text
      : ""))
    .join("\n")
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

type EntryLike = { type: string; customType?: string; data?: unknown; message?: unknown }
type ActiveData = { active?: unknown; via?: unknown; toolCallId?: unknown }
type ToolResultLike = { role?: unknown; toolCallId?: unknown; isError?: unknown; content?: unknown }

/** True when a tool result delivered something: not an error, and some text in it. */
export function deliveredBody(isError: unknown, content: unknown): boolean {
  return isError !== true && resultText(content).trim() !== ""
}

/**
 * True when the session file records the gate as on and the record still holds. A marker from a tool load
 * names its call, and counts only when the saved result of that call delivered a body. A marker from a prompt
 * (`via: "prompt"`) counts as is. A marker with neither, as written at `tool_call` before the result was known,
 * is dropped: it may record a read that failed.
 */
export function activeInEntries(entries: readonly EntryLike[]): boolean {
  return entries.some((entry) => {
    if (entry.type !== "custom" || entry.customType !== ACTIVE_ENTRY) return false
    const data = (entry.data ?? {}) as ActiveData
    if (data.via === "prompt") return true
    if (typeof data.toolCallId !== "string") return false
    return entries.some((other) => {
      const message = (other.type === "message" ? other.message : undefined) as ToolResultLike | undefined
      return message?.role === "toolResult" && message.toolCallId === data.toolCallId &&
        deliveredBody(message.isError, message.content)
    })
  })
}

/**
 * The gate is keyed on the skill: it turns on once the skill reaches the model by any load path (a body read of
 * its SKILL.md, Crew's `skill_search` read or a search that inlines it, `/skill:whats-new`, Crew's
 * `$whats-new` expansion, trigger or session-start delivery), when `WHATS_NEW_READONLY=1` is set, or in a
 * pi-subagents whats-new child. So the skill runs report-only in place in any pi session, a Kiro Crew-run one
 * included. A tool load counts only at `tool_result`, once the tool delivered a body: a failed or empty read of
 * SKILL.md leaves the gate off. Once on, it stays on for the rest of the session: the activation is written to
 * the session file and checked again on every `session_start`, so a reload or resume keeps it and a new
 * session starts without it.
 */
export default function registerReportOnlyGate(pi: ExtensionAPI): void {
  let skillLoaded = false
  const activate = (data: { via: "prompt" } | { toolCallId: string }) => {
    if (skillLoaded) return
    skillLoaded = true
    pi.appendEntry(ACTIVE_ENTRY, { active: true, ...data })
  }
  pi.on("session_start", (_event, ctx) => {
    skillLoaded = activeInEntries(ctx.sessionManager.getEntries() as readonly EntryLike[])
  })
  pi.on("input", (event) => {
    if (carriesWhatsNewSkill(event.text)) activate({ via: "prompt" })
    return { action: "continue" as const }
  })
  pi.on("before_agent_start", (event) => {
    const prompt = "prompt" in event ? event.prompt : undefined
    if (typeof prompt === "string" && carriesWhatsNewSkill(prompt)) activate({ via: "prompt" })
    return undefined
  })
  pi.on("tool_result", (event) => {
    if (!deliveredBody(event.isError, event.content)) return undefined
    const loads = loadsWhatsNewSkill(event) ||
      (/(^|__)skill_search$/.test(event.toolName) && carriesWhatsNewSkill(resultText(event.content)))
    if (loads) activate({ toolCallId: event.toolCallId })
    return undefined
  })
  pi.on("tool_call", (event, ctx) => {
    const header = ctx.sessionManager.getHeader() as { parentSession?: unknown } | undefined
    const child = typeof header?.parentSession === "string"
    const prompt = ctx.getSystemPrompt() ?? ""
    if (!skillLoaded && !readonlyByEnv() && !isWhatsNewWorkflow(prompt, pi.getSessionName(), child)) return
    const reason = reportOnlyBlockReason(event)
    return reason ? { block: true, reason } : undefined
  })
}
