/**
 * Prose rules for instruction text: emphasis markers, hedge words and concrete model names.
 * Each skips frontmatter, fenced code and code spans, and reports warnings.
 */

import { type Finding, instructionLines } from "./markdown.ts"

export const EMPHASIS_MESSAGE = "Current models overtrigger on emphasis; use a plain instruction, with the reason in one clause."

const EMPHASIS = /\b(?:CRITICAL|IMPORTANT|MUST|NEVER|ALWAYS)\b/g
/** The legacy line-start keyword format (`MUST <text>`, `- **NEVER** <text>`), common in OMP-style files. */
const LINE_START_KEYWORD = /^\s*(?:>\s*)?(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*)?(MUST|NEVER|ALWAYS)(?:\*\*)?(?=[\s:]|$)/

/**
 * CRITICAL or IMPORTANT as a marker, and all-caps MUST, NEVER or ALWAYS, one warning per line.
 * Lines in the line-start keyword format give one warning per file, at the first such line.
 */
export function lintEmphasis(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  let keywordFormat: Finding | undefined
  for (const { line, text: content } of instructionLines(text)) {
    const keyword = LINE_START_KEYWORD.exec(content)?.[1]
    if (keyword !== undefined) {
      keywordFormat ??= { file, line, rule: "emphasis", severity: "warning", message: EMPHASIS_MESSAGE, match: keyword }
      continue
    }
    const matches = [...content.matchAll(EMPHASIS)].map((match) => match[0])
    if (matches.length > 0) findings.push({ file, line, rule: "emphasis", severity: "warning", message: EMPHASIS_MESSAGE, match: matches.join(", ") })
  }
  return keywordFormat === undefined ? findings : [...findings, keywordFormat].sort((a, b) => a.line - b.line)
}

const HEDGE = /\b(?:should|might|try to|consider|if possible|as appropriate|where relevant)\b/gi
/** Double, curly and single-quoted text. A single quote opens or closes only at a word boundary, so an apostrophe (`don't`) is no quote, and a quoted span may hold one. A quote never opens before a digit (`'90s`). Other elisions that open a quote (`'em`) are accepted gaps: they only hide a warning. */
const QUOTED = /"[^"]*"|“[^”]*”|‘[^’]*’|(?<!\w)'(?!\d)(?:[^'\n]|(?<=\w)'(?=\w))*'(?!\w)/g
const BLOCKQUOTE = /^\s*>/

/** Hedge words in an instruction line, one warning per line. The rule skips blockquotes and quoted text. */
export function lintHedge(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  for (const { line, text: content } of instructionLines(text)) {
    if (BLOCKQUOTE.test(content)) continue
    const words = [...content.replace(QUOTED, "").matchAll(HEDGE)].map((match) => match[0])
    if (words.length > 0)
      findings.push({
        file,
        line,
        rule: "hedge",
        severity: "warning",
        message: `hedge ${words.map((word) => `"${word}"`).join(", ")}: state the instruction, or the condition that decides it`,
        match: words.join(", "),
      })
  }
  return findings
}

const PROVIDERS = ["anthropic", "openai", "google", "bedrock", "amazon-bedrock", "vertex", "azure", "openrouter", "mistral", "xai", "deepseek", "groq", "ollama"]
const MODEL_NAME = new RegExp(
  [
    String.raw`\bclaude-(?:\d|opus|sonnet|haiku|instant|v\d)(?:[\w.-]*\w)?`,
    String.raw`\bgpt-(?:\d|o\d|oss)(?:[\w.-]*\w)?`,
    String.raw`\b(?:opus|sonnet|haiku|gemini)\b(?:-[\w.]*\w)*`,
  ].join("|"),
  "gi",
)
/** A lower-case `provider/model` id whose model part carries a version digit; not an npm scope (`@google/x`) or a prose pair (`OpenAI/provider`). */
const PROVIDER_MODEL_ID = new RegExp(String.raw`(?<![@\w/.-])(?:${PROVIDERS.join("|")})\/(?=[\w.:-]*\d)[\w.:-]*\w`, "g")
/** Link targets and bare URLs, which name models in paths rather than in prose. */
const URLS = /\]\([^)]*\)|https?:\/\/\S+/g
/** A scoped npm package (`@google/gemini-cli`), whose name is a package, not a model. */
const NPM_SCOPED_PACKAGE = /@[\w.-]+\/[\w.-]*\w/g

/** Whether `file` lies under a `docs/` or `lib/` directory and not under a shipped `skills/`, `agents/`, `agents.src/`, `rules/` or `common/` directory below it. */
export function isUnshippedDocFile(file: string): boolean {
  const segments = file.split(/[\\/]/)
  const at = Math.max(segments.lastIndexOf("docs"), segments.lastIndexOf("lib"))
  return at >= 0 && !segments.slice(at + 1).some((segment) => ["skills", "agents", "agents.src", "rules", "common"].includes(segment))
}

/** Concrete model names in prose (claude-*, gpt-*, opus, sonnet, haiku, gemini, provider/model ids), one warning per line. The rule skips unshipped `docs/` and `lib/` files. */
export function lintModelName(file: string, text: string): Finding[] {
  if (isUnshippedDocFile(file)) return []
  const findings: Finding[] = []
  for (const { line, text: content } of instructionLines(text)) {
    const blank = (span: string) => " ".repeat(span.length)
    const prose = content.replace(URLS, blank).replace(NPM_SCOPED_PACKAGE, blank)
    const ids = [...prose.matchAll(PROVIDER_MODEL_ID)]
    const rest = prose.replace(PROVIDER_MODEL_ID, blank)
    const names = [...ids, ...rest.matchAll(MODEL_NAME)].sort((a, b) => a.index - b.index).map((match) => match[0])
    if (names.length > 0)
      findings.push({
        file,
        line,
        rule: "model-name",
        severity: "warning",
        message: `model name ${names.join(", ")} in prose: name a model-roles tier or the capability instead`,
        match: names.join(", "),
      })
  }
  return findings
}
