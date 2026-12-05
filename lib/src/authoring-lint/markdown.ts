/**
 * The finding type and the markdown helpers the authoring-lint rules share. Every rule is a pure
 * function over a file's path and text; the caller reads the file and prints the findings.
 */

import { parseDocument } from "yaml"

export type Severity = "error" | "warning"

export type Finding = {
  file: string
  /** 1-based. */
  line: number
  /** The rule id, for example `skill-description` or `relative-link`. */
  rule: string
  severity: Severity
  message: string
  /** The text the rule matched, for rules that match a span of a line. */
  match?: string
}

/** YAML frontmatter at the start of a file: `---`, the YAML, `---`. */
export const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

/** `parsed` when it is a mapping, `{}` for anything else. */
function mappingOf(parsed: unknown): Record<string, unknown> {
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
}

/**
 * Parse YAML text with the `yaml` package, which runs under Node. Duplicate keys are accepted, the
 * last wins. Throws a `SyntaxError` reading `YAML Parse error: <the package's first message line>`.
 */
export function parseYamlMappingWithPackage(text: string): Record<string, unknown> {
  const document = parseDocument(text, { uniqueKeys: false })
  const error = document.errors[0]
  if (error) throw new SyntaxError(`YAML Parse error: ${error.message.split("\n")[0]}`)
  return mappingOf(document.toJS())
}

/**
 * Parse YAML text to its top-level mapping, `{}` when the YAML is anything else. Bun parses with
 * `Bun.YAML.parse`, so a script run on Bun reports what it always reported; any other runtime
 * parses with the `yaml` package, whose error messages differ in wording. Throws a `SyntaxError`
 * when the text does not parse.
 */
export function parseYamlMapping(text: string): Record<string, unknown> {
  return typeof Bun === "undefined" ? parseYamlMappingWithPackage(text) : mappingOf(Bun.YAML.parse(text))
}

/** The parsed frontmatter mapping, `{}` when the YAML is not a mapping, `undefined` when there is no frontmatter. Throws when the YAML does not parse. */
export function frontmatterData(text: string): Record<string, unknown> | undefined {
  const match = FRONTMATTER.exec(text.replace(/^\uFEFF/, ""))
  if (!match) return undefined
  return parseYamlMapping(match[1] ?? "")
}

/**
 * A common file's two names: plain (`x.md`), which harness-kit copies into every harness tree, and
 * its OpenCode variant (`x.opencode.md`), which only the OpenCode tree gets, under the plain name.
 */
export function openCodeForms(file: string): [plain: string, openCode: string] {
  return [file, file.replace(/(\.[^./]+)$/, ".opencode$1")]
}

/** A harness-kit variant that only the OMP or the pi tree receives. */
export const HARNESS_VARIANT = /\.(omp|pi)\.md$/

/** A harness-kit variant that only the OpenCode tree receives. */
export const OPENCODE_VARIANT = /\.opencode\.md$/

const OPEN_FENCE = /^\s*(`{3,}|~{3,})(.*)$/
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})[ \t]*$/

/**
 * For each line, whether it is a fence line or inside fenced code. A fence closes only on a bare
 * line of the same character at least as long as the opening, so a three-backtick example inside
 * a four-backtick fence stays code. A backtick fence whose info string holds a backtick is no fence.
 */
export function fencedLines(lines: readonly string[]): boolean[] {
  let fence: { char: string; length: number } | undefined
  return lines.map((line) => {
    if (fence !== undefined) {
      const closes = CLOSE_FENCE.exec(line)?.[1]
      if (closes?.startsWith(fence.char) && closes.length >= fence.length) fence = undefined
      return true
    }
    const opens = OPEN_FENCE.exec(line)
    if (opens?.[1] === undefined || (opens[1].startsWith("`") && opens[2]?.includes("`"))) return false
    fence = { char: opens[1].charAt(0), length: opens[1].length }
    return true
  })
}

/** An inline code span: a complete backtick run, then the text up to the next complete run of the same length. */
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g

/** `text` with its inline code spans removed. */
export function withoutCodeSpans(text: string): string {
  return text.replace(CODE_SPAN, "")
}

export type ProseLine = {
  /** 1-based. */
  line: number
  /** The line with its inline code spans removed. */
  text: string
}

const HEADING = /^\s{0,3}#{1,6}\s/
const HTML_COMMENT = /^\s*<!--/

/**
 * The instruction lines of a markdown text: not frontmatter, fenced code, a heading, an HTML
 * comment or blank. Code spans are removed from each line.
 */
export function instructionLines(text: string): ProseLine[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/)
  const out: ProseLine[] = []
  let index = 0
  if (/^---[ \t]*$/.test(lines[0] ?? "")) {
    const end = lines.findIndex((line, at) => at > 0 && /^---[ \t]*$/.test(line))
    if (end > 0) index = end + 1
  }
  const fenced = fencedLines(lines)
  for (; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (fenced[index] || line.trim() === "" || HEADING.test(line) || HTML_COMMENT.test(line)) continue
    out.push({ line: index + 1, text: withoutCodeSpans(line) })
  }
  return out
}
