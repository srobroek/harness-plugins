/**
 * The skill pitfalls format: each `## ` entry of `references/pitfalls.md` carries `**Symptom:**`,
 * `**Cause:**` and `**Fix:**` lines in that order, the Symptom quoting exact text in a code span,
 * and the skill's `SKILL.md` points to the file.
 */

import type { Finding } from "./markdown.ts"

export const PITFALLS_POINTER = "references/pitfalls.md"

const FIELDS = ["Symptom", "Cause", "Fix"] as const

/** Findings for one pitfalls file. */
export function lintPitfalls(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  const finding = (line: number, message: string): Finding => ({ file, line, rule: "pitfalls-format", severity: "error", message })
  const lines = text.split(/\r?\n/)
  const starts = lines.flatMap((line, index) => (/^## \S/.test(line) ? [index] : []))
  if (starts.length === 0) return [finding(1, "no `## <title>` entry")]
  starts.forEach((start, n) => {
    const body = lines.slice(start + 1, starts[n + 1] ?? lines.length)
    let from = 0
    for (const field of FIELDS) {
      const pattern = new RegExp(`^(?:[-*] )?\\*\\*${field}:\\*\\* \\S`)
      const at = body.findIndex((line, index) => index >= from && pattern.test(line))
      if (at < 0) {
        findings.push(finding(start + 1, `entry lacks "**${field}:**" (after the previous field)`))
        return
      }
      if (field === "Symptom" && !/`[^`]+`/.test(body[at] ?? "")) findings.push(finding(start + 2 + at, "Symptom quotes no exact text in a code span"))
      from = at + 1
    }
  })
  return findings
}

/** A finding when a skill has a pitfalls file but its `SKILL.md` (`text`, `undefined` when missing) does not point to it. */
export function lintPitfallsPointer(file: string, text: string | undefined): Finding[] {
  return text?.includes(PITFALLS_POINTER)
    ? []
    : [{ file, line: 1, rule: "pitfalls-pointer", severity: "error", message: `SKILL.md does not point to ${PITFALLS_POINTER}` }]
}
