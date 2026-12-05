/**
 * Steering rules for shipped markdown: no Oh My Pi syntax outside an OMP or pi variant, `SKILL.md`
 * frontmatter that parses with a `name` and a `description`, and relative links that resolve.
 */

import path from "node:path"
import { FENCE, type Finding } from "./markdown.ts"

type OmpCheck = { pattern: RegExp; message: (match: string) => string }

const SCHEMES = ["skill", "rule", "agent", "proc", "history", "artifact", "local", "xd", "omp", "memory", "pr"]

/** omp tools with no V2 tool of that name; written as a lone backticked word in prose. */
const BACKTICKED_TOOLS = ["bash", "task", "eval", "lsp", "yield", "find", "todo"]
/** omp tool identifiers that are unambiguous anywhere. */
const IDENTIFIER_TOOLS = ["ast_grep", "ast_edit", "web_search", "todo_write", "inspect_image"]

const OMP_CHECKS: OmpCheck[] = [
  {
    pattern: new RegExp(`\\b(?:${SCHEMES.join("|")})://`, "g"),
    message: (match) => `omp URI ${match}: name the skill or use a relative path`,
  },
  {
    pattern: new RegExp(`(?<!\`)\`(?:${BACKTICKED_TOOLS.join("|")})\`(?!\`)`, "g"),
    message: (match) => `omp tool name ${match}: use the V2 tool (shell, subagent, ...) or plain words`,
  },
  {
    pattern: new RegExp(`\\b(?:${IDENTIFIER_TOOLS.join("|")})\\b`, "g"),
    message: (match) => `omp tool name ${match}: no V2 tool of that name`,
  },
  { pattern: /\bTTSR\b/g, message: () => "TTSR is omp-only: describe when to load the skill instead" },
  { pattern: /\bomp (?:plugin|config|agent)\b|~\/\.omp\b|\.omp-plugin\b/g, message: (match) => `omp CLI or config ${match}` },
]

/** Oh My Pi steering in a markdown text: omp URI schemes, omp tool names, TTSR wording, omp CLI and config paths. */
export function lintOmpSyntax(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  text.split(/\r?\n/).forEach((content, index) => {
    for (const check of OMP_CHECKS) {
      for (const match of content.matchAll(check.pattern))
        findings.push({ file, line: index + 1, rule: "omp-syntax", severity: "error", message: check.message(match[0]), match: match[0] })
    }
  })
  return findings
}

/** A finding when a `SKILL.md` has no frontmatter, frontmatter that is not strict YAML, or no `name` or `description`. */
export function lintSkillFrontmatter(file: string, text: string): Finding[] {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  const finding = (message: string): Finding[] => [{ file, line: 1, rule: "skill-frontmatter", severity: "error", message, match: "---" }]
  if (!match) return finding("SKILL.md has no frontmatter")
  let data: unknown
  try {
    data = Bun.YAML.parse(match[1] ?? "")
  } catch (error) {
    return finding(`frontmatter is not valid YAML (quote values that contain ": "): ${String(error)}`)
  }
  const fields = (data && typeof data === "object" ? data : {}) as Record<string, unknown>
  const missing = ["name", "description"].filter((key) => typeof fields[key] !== "string" || !fields[key])
  return missing.length > 0 ? finding(`frontmatter has no ${missing.join(" or ")}`) : []
}

const INLINE_LINK = /\]\(<?([^)\s#<>]+)>?(?:#[^)\s]*)?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g
const DEFINITION_LINK = /^\s{0,3}\[[^\]]+\]:\s*<?([^\s#<>]+)>?/g

/** Relative markdown links in `file` whose target, joined to the file's directory, `exists` reports missing. The rule skips code spans and fenced code. */
export function lintRelativeLinks(file: string, text: string, exists: (target: string) => boolean): Finding[] {
  const findings: Finding[] = []
  let fenced = false
  text.split(/\r?\n/).forEach((line, index) => {
    if (FENCE.test(line)) {
      fenced = !fenced
      return
    }
    if (fenced) return
    const content = line.replace(/(`+)[^`]*?\1/g, "")
    for (const match of [...content.matchAll(INLINE_LINK), ...content.matchAll(DEFINITION_LINK)]) {
      const target = match[1] ?? ""
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue
      if (!exists(path.join(path.dirname(file), target)))
        findings.push({
          file,
          line: index + 1,
          rule: "relative-link",
          severity: "error",
          message: `link target ${target} does not exist`,
          match: target,
        })
    }
  })
  return findings
}
