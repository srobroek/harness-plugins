/**
 * Size limits on what a plugin adds to every model request: a tool's first description line and
 * input schema, a skill or agent description, and a context-hook instructions block.
 */

import { parseSkillFile } from "../skill-files.ts"
import { type Finding, frontmatterData } from "./markdown.ts"

/** Code Mode lists only a tool's first description line, cut at this many characters. */
export const TOOL_FIRST_LINE = 120
/** Input schema limit for a tool that opts out of Code Mode and so sits in every request. */
export const TOOL_SCHEMA = 1500
/** Input schema limit for a Code Mode tool, whose schema reaches the model only through `search`. */
export const CODEMODE_TOOL_SCHEMA = 3000
export const SKILL_DESCRIPTION = 160
export const AGENT_DESCRIPTION = 150
export const CONTEXT_BLOCK = 1000

export type ToolInfo = {
  name: string
  description?: unknown
  input?: unknown
  options?: { codemode?: boolean }
}

/** Findings for one registered tool, reported at `where`. `direct` says the plugin source justifies `codemode: false`. */
export function lintTool(where: string, tool: ToolInfo, direct: boolean): Finding[] {
  const findings: Finding[] = []
  const finding = (rule: string, message: string): Finding => ({ file: where, line: 1, rule, severity: "error", message })
  const first = String(tool.description ?? "").split("\n", 1)[0]?.trim() ?? ""
  if (first.length > TOOL_FIRST_LINE)
    findings.push(
      finding(
        "tool-first-line",
        `first description line is ${first.length} characters (max ${TOOL_FIRST_LINE}); move detail to later lines`,
      ),
    )
  const schema = JSON.stringify(tool.input ?? {}).length
  const limit = tool.options?.codemode === false ? TOOL_SCHEMA : CODEMODE_TOOL_SCHEMA
  if (schema > limit)
    findings.push(finding("tool-schema", `input schema is ${schema} characters (max ${limit}); trim property descriptions`))
  if (tool.options?.codemode === false && !direct)
    findings.push(
      finding(
        "tool-codemode",
        "codemode: false puts the full schema in every request; justify it with a `check-descriptions: direct <reason>` comment",
      ),
    )
  return findings
}

function descriptionLine(text: string): number {
  const at = text.split(/\r?\n/).findIndex((line) => /^description\s*:/.test(line))
  return at < 0 ? 1 : at + 1
}

/** Findings for a `SKILL.md` description over SKILL_DESCRIPTION. It returns none for a file without a frontmatter `name`: `skill-frontmatter` reports that file. */
export function lintSkillDescription(file: string, text: string): Finding[] {
  let length: number
  try {
    length = parseSkillFile(text).description?.length ?? 0
  } catch {
    return []
  }
  return length > SKILL_DESCRIPTION
    ? [
        {
          file,
          line: descriptionLine(text),
          rule: "skill-description",
          severity: "error",
          message: `description is ${length} characters (max ${SKILL_DESCRIPTION})`,
        },
      ]
    : []
}

/** Findings for an agent description over AGENT_DESCRIPTION, or an `agent-frontmatter` error when the frontmatter does not parse. */
export function lintAgentDescription(file: string, text: string): Finding[] {
  let data: Record<string, unknown> | undefined
  try {
    data = frontmatterData(text)
  } catch (error) {
    return [{ file, line: 1, rule: "agent-frontmatter", severity: "error", message: `frontmatter does not parse: ${(error as Error).message}` }]
  }
  const length = typeof data?.description === "string" ? data.description.length : 0
  return length > AGENT_DESCRIPTION
    ? [
        {
          file,
          line: descriptionLine(text),
          rule: "agent-description",
          severity: "error",
          message: `description is ${length} characters (max ${AGENT_DESCRIPTION})`,
        },
      ]
    : []
}

/** Findings for a context-hook instructions block over CONTEXT_BLOCK characters. */
export function lintContextBlock(file: string, text: string): Finding[] {
  const length = text.trim().length
  return length > CONTEXT_BLOCK
    ? [
        {
          file,
          line: 1,
          rule: "context-block",
          severity: "error",
          message: `context block is ${length} characters (max ${CONTEXT_BLOCK}); move detail into a skill`,
        },
      ]
    : []
}
