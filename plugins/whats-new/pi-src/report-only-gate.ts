import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isPiChildAgent } from "@srobroek/opencode-lib/pi-child-agent"
import skillFile from "../common/skills/whats-new/SKILL.md" with { type: "text" }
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
  if (SKILL_SEARCH.test(event.toolName)) {
    return input.action === "read" && typeof input.key === "string" && /(^|\/)whats-new$/.test(input.key.trim())
  }
  if (READ_TOOL.test(event.toolName)) {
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
 * True when prompt text carries the whats-new skill body. These are the shapes the skill arrives in
 * (kiro_crew 0.14.2.6, pi 1.6.1): Crew's `$whats-new` expansion and its trigger delivery write
 * `[Skill: <key>]`, its session-start delivery writes `### Skill: <key>`, and pi expands a known `/skill:` into
 * `<skill name="whats-new" ...>`. Each header must be followed by a body. A bare mention (`$whats-new`, an
 * index line, a load hint, or a raw `/skill:whats-new` that pi did not expand) does not count.
 */
export function carriesWhatsNewSkill(text: string): boolean {
  return loaded("prompt", text)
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

/** True when user input asks pi to run the skill as a command: `/skill:whats-new`, alone or with arguments. */
export function runsWhatsNewSkillCommand(text: string): boolean {
  return /^\/skill:whats-new(\s|$)/.test(text.trimStart())
}

/**
 * How the skill reached the model: `read` is a file read of SKILL.md (a read tool or a shell reader), `lookup`
 * is Crew's `skill_search`, `prompt` is text in the user message or agent prompt (Crew expansion or delivery,
 * pi's `/skill:` expansion).
 */
export type LoadKind = "read" | "lookup" | "prompt"

// One line of a read result: an optional line-number prefix (`cat -n`, a `N:` or `N|` gutter), then the text.
const LINE_NUMBER = /^[ \t]*\d+[ \t]*[:|\t→][ \t]?/
// The instruction body of the SKILL.md this package ships: its lines after the frontmatter's closing `---` that
// hold a letter, trimmed. Frontmatter lines, blank lines and pure punctuation (a fence, a rule) are not in it.
const BODY_LINES = new Set(
  skillFile.split(/\r?\n/).slice(skillFile.split(/\r?\n/).indexOf("---", 1) + 1).map((line) => line.trim())
    .filter((line) => /\p{L}/u.test(line)),
)

/**
 * True when a read of SKILL.md delivered part of the instruction body: a line of content after the frontmatter's
 * closing `---`. The read was already tied to the file by its path, so this looks only at what came back: each
 * line as the reader shows it (a line-number gutter removed, JSON-wrapped or JSON-escaped text unwrapped) is
 * checked against the shipped body. So a slice of the frontmatter alone, the reader's paging notice, or display
 * text such as `(no output)` does not count, and any offset or limit slice that holds a body line does.
 */
function deliversBody(text: string): boolean {
  let source = text
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === "object" && typeof (parsed as { content?: unknown }).content === "string") {
      source = (parsed as { content: string }).content
    }
  } catch {
    // not JSON: the text is the file content as the reader shows it
  }
  return source.split(/\r?\n|\\n/).some((line) => BODY_LINES.has(line.replace(LINE_NUMBER, "").trim()))
}
// Crew skill_search's success block for the skill, on read and on a search that inlines the body.
const CREW_LOOKUP_BODY = /(^|\n)- \*\*whats-new\*\* \(`(?:[^`\n]*\/)?whats-new`\):[^\n]*\n[ \t]*\[Skill instructions[^\n]*\n[ \t]*\S/
const PROMPT_BODIES = [
  /(^|\n)\[Skill: (?:[^\]\n]*\/)?whats-new\][ \t]*\n\s*(?!\[End of skill\])\S/,
  /(^|\n)### Skill: (?:\S*\/)?whats-new[ \t]*\n\s*\S/,
  /<skill name="whats-new"[^>\n]*>\s*(?!<\/skill>)\S/,
]

/**
 * The one success predicate for every load path: true only when `result` shows the whats-new SKILL.md body was
 * delivered. A read needs part of the instruction body after the frontmatter (`deliversBody`); a Crew lookup needs
 * skill_search's success block for the skill; a prompt needs a delivery header followed by a body. An error
 * result, an empty body, display text such as `Error: ...` or `(no output)`, or a shape it does not know is
 * false. `result` is a tool result (`{ isError, content }`) or, for a prompt, the text itself.
 */
export function loaded(kind: LoadKind, result: unknown): boolean {
  let text: string
  if (typeof result === "string") {
    text = result
  } else if (result && typeof result === "object") {
    const { isError, content } = result as { isError?: unknown; content?: unknown }
    if (isError === true) return false
    text = resultText(content)
  } else {
    return false
  }
  if (text.trim() === "" || /^\s*Error\b/.test(text)) return false
  if (kind === "read") return deliversBody(text)
  if (kind === "lookup") return CREW_LOOKUP_BODY.test(text)
  if (kind === "prompt") return PROMPT_BODIES.some((shape) => shape.test(text))
  return false
}

/** The load kind of a tool that can deliver the skill, or undefined for any other tool. */
function toolLoadKind(toolName: unknown): LoadKind | undefined {
  if (typeof toolName !== "string") return undefined
  if (SKILL_SEARCH.test(toolName)) return "lookup"
  if (READ_TOOL.test(toolName) || toolName === "bash") return "read"
  return undefined
}

const SKILL_SEARCH = /(^|__)skill_search$/
const READ_TOOL = /(^|__)(read|read_file|fs_read)$/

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
type MessageLike = { role?: unknown; toolCallId?: unknown; toolName?: unknown; isError?: unknown; content?: unknown }

/**
 * True when the session file records the gate as on and the record still holds under `loaded`. A marker from a
 * tool load names its call, and counts only when the saved result of that call passes `loaded` for the tool's
 * kind. A marker from a prompt (`via: "prompt"`) counts only when a saved user message passes `loaded("prompt")`.
 * Any other marker, such as one written at `tool_call` before the result was known, is dropped.
 */
export function activeInEntries(entries: readonly EntryLike[]): boolean {
  const messages = entries
    .map((entry) => (entry.type === "message" ? entry.message : undefined) as MessageLike | undefined)
    .filter((message): message is MessageLike => message !== undefined && message !== null)
  return entries.some((entry) => {
    if (entry.type !== "custom" || entry.customType !== ACTIVE_ENTRY) return false
    const data = (entry.data ?? {}) as ActiveData
    if (data.via === "prompt") {
      return messages.some((message) => message.role === "user" && loaded("prompt", resultText(message.content)))
    }
    if (typeof data.toolCallId !== "string") return false
    return messages.some((message) => {
      const kind = toolLoadKind(message.toolName)
      return message.role === "toolResult" && message.toolCallId === data.toolCallId && kind !== undefined &&
        loaded(kind, message)
    })
  })
}

/**
 * The gate is keyed on the skill: it turns on once the skill reaches the model by any load path (a body read of
 * its SKILL.md, Crew's `skill_search` read or a search that inlines it, pi's `/skill:whats-new` expansion,
 * Crew's `$whats-new` expansion, trigger or session-start delivery), when `WHATS_NEW_READONLY=1` is set, or in a
 * pi-subagents whats-new child. So the skill runs report-only in place in any pi session, a Kiro Crew-run one
 * included. Every load path arms through `loaded`, so an attempt that did not deliver the body (an error, a
 * missing file, an empty or skipped read, an out-of-scope lookup, an unknown `/skill:`) leaves the gate off.
 * Once on, it stays on for the rest of the session: the activation is written to the session file and checked
 * again with `loaded` on every `session_start`, so a reload or resume keeps it and a new session starts without
 * it.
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
    if (loaded("prompt", event.text)) activate({ via: "prompt" })
    return { action: "continue" as const }
  })
  pi.on("before_agent_start", (event) => {
    const prompt = "prompt" in event ? event.prompt : undefined
    if (loaded("prompt", prompt)) activate({ via: "prompt" })
    return undefined
  })
  // A steered or queued `/skill:` is expanded without a before_agent_start, so its user message is checked too.
  pi.on("message_start", (event) => {
    const message = (event as { message?: MessageLike }).message
    if (message?.role === "user" && loaded("prompt", resultText(message.content))) activate({ via: "prompt" })
    return undefined
  })
  pi.on("tool_result", (event) => {
    const kind = toolLoadKind(event.toolName)
    if (kind === undefined) return undefined
    // A read counts only for a call that asked for SKILL.md; any skill_search call counts when it returned the body.
    if (kind === "read" && !loadsWhatsNewSkill(event)) return undefined
    if (loaded(kind, event)) activate({ toolCallId: event.toolCallId })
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
