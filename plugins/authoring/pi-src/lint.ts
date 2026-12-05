// The decisions of the authoring extension, as functions over paths, text and settings: which files a
// lint covers, how findings read, and when auto-lint reports. `authoring.ts` wires them to pi.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import { agenticFileKind, type Finding, type LintIo, lintAgenticFile } from "@srobroek/opencode-lib/authoring-lint"
import { loadPiPluginSettings } from "@srobroek/opencode-lib/pi-settings"
import { writeTargets } from "@srobroek/opencode-lib/tool-targets"

/** Directories a directory walk never enters: version control and installed dependencies hold no authored assets. */
export const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([".git", "node_modules"])

/** The tools whose successful calls auto-lint follows. */
export const AUTO_LINT_TOOLS: ReadonlySet<string> = new Set(["write", "edit"])

/** The settings key under which pi's user settings carry this plugin's options. */
export const SETTINGS_KEY = "authoring"

/**
 * The absolute path a tool call names, as pi's file tools resolve it: a leading `@` dropped, `~`
 * expanded to `home`, and a relative path resolved against `cwd`.
 */
export function resolveToolPath(path: string, cwd: string, home: string = homedir()): string {
  const bare = path.startsWith("@") ? path.slice(1) : path
  if (bare === "~") return home
  if (bare.startsWith("~/")) return join(home, bare.slice(2))
  return isAbsolute(bare) ? resolve(bare) : resolve(cwd, bare)
}

export type LintTargets = {
  /** Absolute paths of the agentic files to lint, sorted, without duplicates. */
  files: string[]
  /** Paths that do not exist or cannot be read, as given. */
  missing: string[]
  /** Files named directly that `agenticFileKind` does not recognise, as given. */
  skipped: string[]
}

/**
 * The agentic files under `paths`. A file counts when `agenticFileKind` recognises it. A directory
 * is walked without following symbolic links and without entering `SKIPPED_DIRECTORIES`.
 */
export function lintTargets(paths: readonly string[], cwd: string): LintTargets {
  const files = new Set<string>()
  const missing: string[] = []
  const skipped: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name)
      if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name)) walk(entryPath)
      else if (entry.isFile() && agenticFileKind(entryPath) !== undefined) files.add(entryPath)
    }
  }
  for (const given of paths) {
    const target = resolveToolPath(given, cwd)
    try {
      if (statSync(target).isDirectory()) walk(target)
      else if (agenticFileKind(target) !== undefined) files.add(target)
      else skipped.push(given)
    } catch {
      missing.push(given)
    }
  }
  return { files: [...files].sort(), missing, skipped }
}

/** The findings for each file in `files`; a file that cannot be read goes to `unreadable`. */
export function lintFiles(
  files: readonly string[],
  read: (file: string) => string = (file) => readFileSync(file, "utf8"),
  io: LintIo = { exists: existsSync },
): { findings: Finding[]; unreadable: string[] } {
  const findings: Finding[] = []
  const unreadable: string[] = []
  for (const file of files) {
    let text: string
    try {
      text = read(file)
    } catch {
      unreadable.push(file)
      continue
    }
    findings.push(...lintAgenticFile(file, text, io))
  }
  return { findings, unreadable }
}

/** `file` relative to `cwd` when it lies below it, else as given. */
function shown(file: string, cwd: string): string {
  const rel = relative(cwd, file)
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? file : rel
}

/** One finding as one line: `path:line severity rule: message`. */
export function formatFinding(finding: Finding, cwd: string): string {
  return `${shown(finding.file, cwd)}:${finding.line} ${finding.severity} ${finding.rule}: ${finding.message}`
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`

export type LintReport = { text: string; failed: boolean; errors: number; warnings: number; files: number }

/**
 * The `authoring_lint` result: a summary line, then one line per finding, errors first. The run
 * fails on any error, on a path that does not exist and on a file that cannot be read; warnings
 * and skipped files are reported without failing it.
 */
export function formatReport(targets: LintTargets, findings: readonly Finding[], unreadable: readonly string[], cwd: string): LintReport {
  const errors = findings.filter((finding) => finding.severity === "error")
  const warnings = findings.filter((finding) => finding.severity === "warning")
  const failed = errors.length > 0 || targets.missing.length > 0 || unreadable.length > 0
  const summary = `authoring_lint: ${count(targets.files.length, "file")}, ${count(errors.length, "error")}, ${count(warnings.length, "warning")}`
  const lines = [
    summary,
    ...targets.missing.map((path) => `${path}: no such file or directory`),
    ...unreadable.map((file) => `${shown(file, cwd)}: could not be read`),
    ...[...errors, ...warnings].map((finding) => formatFinding(finding, cwd)),
    ...targets.skipped.map((path) => `${path}: not a skill, agent, rule or AGENTS.md/CLAUDE.md file; not linted`),
  ]
  if (targets.files.length === 0 && targets.missing.length === 0) lines.push("No skill, agent, rule or AGENTS.md/CLAUDE.md file found under the given paths.")
  return { text: lines.join("\n"), failed, errors: errors.length, warnings: warnings.length, files: targets.files.length }
}

/** Lint every agentic file under `paths`, resolved against `cwd`. */
export function runLint(paths: readonly string[], cwd: string): LintReport {
  const targets = lintTargets(paths, cwd)
  const { findings, unreadable } = lintFiles(targets.files)
  return formatReport(targets, findings, unreadable, cwd)
}

/**
 * The files auto-lint covers after a tool call: the absolute targets of a successful `write` or
 * `edit` that `agenticFileKind` recognises. Any other call gives none.
 */
export function autoLintFiles(toolName: string, input: unknown, isError: boolean, cwd: string): string[] {
  if (isError || !AUTO_LINT_TOOLS.has(toolName)) return []
  const files = writeTargets(toolName, input).map((path) => resolveToolPath(path, cwd))
  return [...new Set(files)].filter((file) => agenticFileKind(file) !== undefined)
}

/** Whether auto-lint runs: on unless the plugin's options set `autoLint` to `false`. */
export function autoLintEnabled(options: Readonly<Record<string, unknown>>): boolean {
  return options.autoLint !== false
}

/** The `authoring` options in pi's user settings file at `path`, with the warning when they could not be used. */
export function authoringSettings(path: string): { autoLint: boolean; warning?: string } {
  const loaded = loadPiPluginSettings(path, SETTINGS_KEY, "auto-lint stays on")
  return { autoLint: autoLintEnabled(loaded.options), warning: loaded.warning }
}

/** The text auto-lint appends to a tool result: the error findings only, or `undefined` when there are none. */
export function autoLintText(findings: readonly Finding[], cwd: string): string | undefined {
  const errors = findings.filter((finding) => finding.severity === "error")
  if (errors.length === 0) return undefined
  return [`authoring_lint found ${count(errors.length, "error")} in the file just written:`, ...errors.map((finding) => formatFinding(finding, cwd))].join("\n")
}
