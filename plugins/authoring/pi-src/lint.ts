// The decisions of the authoring extension, as functions over paths, text and settings: which files a
// lint covers, how findings read, and when auto-lint reports. `authoring.ts` wires them to pi.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type AuthoringProfile,
  agenticFileKind,
  type Finding,
  type LintIo,
  lintAgenticFile,
} from "@srobroek/opencode-lib/authoring-lint"
import { loadPiPluginSettings } from "@srobroek/opencode-lib/pi-settings"
import { writeTargets } from "@srobroek/opencode-lib/tool-targets"

/** The marker of a repository root: the nearest ancestor holding it bounds the profile lookup and the symlink check. */
const REPOSITORY_MARKER = ".git"

/** Directories a directory walk never enters: version control and installed dependencies hold no authored assets. */
export const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([".git", "node_modules"])

/** The tools whose successful calls auto-lint follows. */
export const AUTO_LINT_TOOLS: ReadonlySet<string> = new Set(["write", "edit"])

/** The settings key under which pi's user settings carry this plugin's options. */
export const SETTINGS_KEY = "authoring"

/** The Unicode spaces pi's file tools read as a plain space (`UNICODE_SPACES` in pi's `utils/paths.js`). */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/**
 * The absolute path a tool call names, as pi's file tools resolve it (`resolveToCwd`): Unicode
 * spaces read as plain spaces, a leading `@` dropped, `~` expanded to `home`, a `file://` URL
 * converted, and a relative path resolved against `cwd`.
 */
export function resolveToolPath(path: string, cwd: string, home: string = homedir()): string {
  const spaced = path.replace(UNICODE_SPACES, " ")
  const bare = spaced.startsWith("@") ? spaced.slice(1) : spaced
  if (bare === "~") return home
  if (bare.startsWith("~/")) return join(home, bare.slice(2))
  if (bare.startsWith("file://")) return fileURLToPath(bare)
  return isAbsolute(bare) ? resolve(bare) : resolve(cwd, bare)
}

export type LintTargets = {
  /** Absolute paths of the agentic files to lint, sorted, without duplicates. */
  files: string[]
  /** Paths that do not exist or cannot be read, as given. */
  missing: string[]
  /** Files named directly that `agenticFileKind` does not recognise, as given. */
  skipped: string[]
  /** Paths named directly that are neither a regular file nor a directory the walk may enter, as given. */
  refused: string[]
}

/** Whether `target` has a `SKIPPED_DIRECTORIES` name as any of its path components. */
function inSkippedDirectory(target: string): boolean {
  return target.split(/[\\/]/).some((segment) => SKIPPED_DIRECTORIES.has(segment))
}

/** Whether a `relative()` result leaves its base: it is `..`, starts with `..` and a separator, or is absolute. A child named `..skills` stays inside. */
function leavesBase(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

/** The nearest ancestor of `target` that holds a `.git`, or `undefined` when there is none. */
function repositoryRootOf(target: string, exists: (path: string) => boolean): string | undefined {
  for (let directory = dirname(target); ; directory = dirname(directory)) {
    if (exists(join(directory, REPOSITORY_MARKER))) return directory
    if (dirname(directory) === directory) return undefined
  }
}

/**
 * Whether `target` or one of its ancestors below the boundary is a symbolic link. The boundary is
 * `cwd` when the target lies below it, else the repository root above the target. Ancestors at or
 * above the boundary are trusted, and a target under neither has only its last component checked.
 */
function followsSymlink(target: string, cwd: string): boolean {
  const below = (base: string): boolean => !leavesBase(relative(base, target))
  const base = below(cwd) ? cwd : (repositoryRootOf(target, existsSync) ?? dirname(target))
  const segments = relative(base, target).split(sep).filter(Boolean)
  let current = base
  for (const segment of segments) {
    current = join(current, segment)
    if (lstatSync(current).isSymbolicLink()) return true
  }
  return false
}

/**
 * The agentic files under `paths`. A file counts when it is a regular file that `agenticFileKind`
 * recognises. A named path is refused when it, or an ancestor below `cwd` or its repository root, is
 * a symbolic link, or when `SKIPPED_DIRECTORIES` names one of its components. A directory walk neither
 * follows a symbolic link nor enters `SKIPPED_DIRECTORIES`, and a FIFO, socket or device is never read.
 */
export function lintTargets(paths: readonly string[], cwd: string): LintTargets {
  const files = new Set<string>()
  const missing: string[] = []
  const skipped: string[] = []
  const refused: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name)
      if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name)) walk(entryPath)
      else if (entry.isFile() && agenticFileKind(entryPath) !== undefined) files.add(entryPath)
    }
  }
  for (const given of paths) {
    let target: string
    let stats: ReturnType<typeof lstatSync>
    try {
      // A path pi cannot resolve (a malformed file:// URL) is reported, not allowed to abort the other paths.
      target = resolveToolPath(given, cwd)
      stats = lstatSync(target)
    } catch {
      missing.push(given)
      continue
    }
    try {
      if (inSkippedDirectory(target) || followsSymlink(target, cwd)) refused.push(given)
      else if (stats.isDirectory()) walk(target)
      else if (!stats.isFile()) refused.push(given)
      else if (agenticFileKind(target) !== undefined) files.add(target)
      else skipped.push(given)
    } catch {
      missing.push(given)
    }
  }
  return { files: [...files].sort(), missing, skipped, refused }
}

/** The file whose presence at a repository root marks a harness-plugins-style repository. */
export const HARNESS_KIT_CONFIG = "harness-kit.json"

/**
 * Whether `file`, relative to its repository root, lies in an authored source tree of a
 * harness-plugins-style repository: `plugins/<name>/common/`, `plugins/<name>/agents.src/` or
 * `shared/agents/`. The harness trees (`claude/`, `omp/`, `pi/`, `opencode/`) hold build output.
 */
export function isAuthoredSource(relativeFile: string): boolean {
  const segments = relativeFile.split(/[\\/]/)
  if (segments[0] === "shared") return segments[1] === "agents" && segments.length > 2
  return segments[0] === "plugins" && segments.length > 3 && (segments[2] === "common" || segments[2] === "agents.src")
}

/**
 * The lint profile for each file: `harness-plugins` when the nearest repository root above the
 * file (the nearest ancestor holding `.git`) has a `harness-kit.json` and the file is an authored
 * source, else `generic`. Roots are cached per directory, so one lint walks each ancestor once.
 */
export function authoringProfiles(exists: (path: string) => boolean = existsSync): (file: string) => AuthoringProfile {
  const roots = new Map<string, string | undefined>()
  const rootOf = (directory: string): string | undefined => {
    if (roots.has(directory)) return roots.get(directory)
    const parent = dirname(directory)
    const root = exists(join(directory, REPOSITORY_MARKER)) ? directory : parent === directory ? undefined : rootOf(parent)
    roots.set(directory, root)
    return root
  }
  return (file) => {
    const root = rootOf(dirname(file))
    if (root === undefined || !exists(join(root, HARNESS_KIT_CONFIG))) return "generic"
    return isAuthoredSource(relative(root, file)) ? "harness-plugins" : "generic"
  }
}

/** The findings for each file in `files`, under the profile `profileOf` gives it; a file that cannot be read goes to `unreadable`. */
export function lintFiles(
  files: readonly string[],
  read: (file: string) => string = (file) => readFileSync(file, "utf8"),
  io: LintIo = { exists: existsSync },
  profileOf: (file: string) => AuthoringProfile = authoringProfiles(),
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
    findings.push(...lintAgenticFile(file, text, io, profileOf(file)))
  }
  return { findings, unreadable }
}

/** `file` relative to `cwd` when it lies below it, else as given. */
function shown(file: string, cwd: string): string {
  const rel = relative(cwd, file)
  return rel === "" || leavesBase(rel) ? file : rel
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
    ...targets.refused.map((path) => `${path}: not a regular file or a directory the lint enters; not linted`),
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
