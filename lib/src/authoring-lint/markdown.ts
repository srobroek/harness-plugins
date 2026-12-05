/**
 * The finding type and the markdown helpers the authoring-lint rules share. Every rule is a pure
 * function over a file's path and text; the caller reads the file and prints the findings.
 */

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

/** The parsed frontmatter mapping, `{}` when the YAML is not a mapping, `undefined` when there is no frontmatter. Throws when the YAML does not parse. */
export function frontmatterData(text: string): Record<string, unknown> | undefined {
  const match = FRONTMATTER.exec(text.replace(/^\uFEFF/, ""))
  if (!match) return undefined
  const parsed = Bun.YAML.parse(match[1] ?? "")
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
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

/** A markdown code fence opening or closing line. */
export const FENCE = /^\s*(?:```|~~~)/

/** `text` with its inline code spans removed. */
export function withoutCodeSpans(text: string): string {
  return text.replace(/(`+)[^`]*?\1/g, "")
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
  let fenced = false
  for (; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced || line.trim() === "" || HEADING.test(line) || HTML_COMMENT.test(line)) continue
    out.push({ line: index + 1, text: withoutCodeSpans(line) })
  }
  return out
}
