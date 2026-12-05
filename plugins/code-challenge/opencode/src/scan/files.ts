import { type Dirent, globSync, lstatSync, opendirSync, readdirSync, realpathSync, type Stats, statSync } from "node:fs"
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { readText } from "./read.ts"
import { LANGUAGES, type Language } from "./types.ts"

export const SKIP_DIRS = new Set([".git", "node_modules", "dist", "target", ".venv", "venv", "__pycache__"])

const EXTENSION_LANGUAGE: Record<string, Language> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".js": "ts",
  ".jsx": "ts",
  ".mjs": "ts",
  ".cjs": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
}

const MARKER_LANGUAGE: ReadonlyArray<readonly [string, Language]> = [
  ["package.json", "ts"],
  ["tsconfig.json", "ts"],
  ["pyproject.toml", "python"],
  ["setup.py", "python"],
  ["requirements.txt", "python"],
  ["go.mod", "go"],
  ["Cargo.toml", "rust"],
]

/**
 * Languages of a file list; with no list, of the marker files at the root plus the source files in
 * `present` (the repository's files), so a TypeScript root with Python under a subdirectory finds both.
 */
export function detectLanguages(root: string, files: readonly string[], present: readonly string[] = []): Language[] {
  const found = new Set<Language>()
  const addExtensions = (list: readonly string[]): void => {
    for (const file of list) {
      const language = EXTENSION_LANGUAGE[extname(file)]
      if (language) found.add(language)
    }
  }
  if (files.length > 0) addExtensions(files)
  else {
    for (const [marker, language] of MARKER_LANGUAGE) if (lstatOrNull(join(root, marker)) !== null) found.add(language)
    addExtensions(present)
  }
  return LANGUAGES.filter((l) => found.has(l))
}

/** Whether `abs` is the root or below it. Both must already be real paths. */
function inside(root: string, abs: string): boolean {
  const rel = relative(root, abs)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

const outside = (pattern: string): Error => new Error(`challenge_scan: path is outside the root: ${pattern}`)

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** Collect regular files below `dir`; symlinks are skipped, never followed. */
function walk(dir: string, root: string, out: Set<string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), root, out)
    } else out.add(relative(root, join(dir, entry.name)))
  }
}

/** Language detection outside git reads at most this many files and directory entries, and descends at most this many directory levels. */
export const MAX_SAMPLE_FILES = 5000
export const MAX_SAMPLE_ENTRIES = 20000
export const MAX_SAMPLE_DEPTH = 6

/** The files a sample found, and why it stopped short of the whole tree (null when it saw all of it). */
export type Sample = { files: string[]; partial: string | null }

/** Up to `limit` entries of `dir` in name order, and whether the directory holds more. Never reads the rest of a large directory. */
function readDirectory(dir: string, limit: number): { entries: Dirent[]; more: boolean } {
  const handle = opendirSync(dir)
  try {
    const entries: Dirent[] = []
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      if (entries.length >= limit) return { entries: sortByName(entries), more: true }
      entries.push(entry)
    }
    return { entries: sortByName(entries), more: false }
  } finally {
    handle.closeSync()
  }
}

const sortByName = (entries: Dirent[]): Dirent[] => entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

/**
 * Root-relative files for language detection where git cannot list them: a breadth-first walk that
 * skips `SKIP_DIRS` and symlinks and reads directories in name order. It stops after `maxFiles`
 * files, after `maxEntries` directory entries (files, directories and skipped ones alike, so empty
 * or huge directories cost work too), or below `maxDepth` directory levels, and says which in
 * `partial`. A directory that cannot be read is skipped, and counted in `partial`.
 */
export function sampleFiles(root: string, maxFiles = MAX_SAMPLE_FILES, maxDepth = MAX_SAMPLE_DEPTH, maxEntries = MAX_SAMPLE_ENTRIES): Sample {
  const files: string[] = []
  let budget = maxEntries
  let unreadable = 0
  let level = [root]
  for (let depth = 0; level.length > 0 && depth <= maxDepth; depth++) {
    const next: string[] = []
    for (const dir of level) {
      if (budget <= 0) return { files, partial: `it read ${maxEntries} directory entries and stopped` }
      let read: { entries: Dirent[]; more: boolean }
      try {
        read = readDirectory(dir, budget)
      } catch {
        unreadable += 1
        continue
      }
      budget -= read.entries.length
      for (const entry of read.entries) {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) next.push(join(dir, entry.name))
        } else {
          files.push(relative(root, join(dir, entry.name)))
          if (files.length >= maxFiles) return { files, partial: `it read ${maxFiles} files and stopped` }
        }
      }
      if (read.more) return { files, partial: `it read ${maxEntries} directory entries and stopped` }
    }
    level = next
  }
  const reasons = [
    ...(level.length > 0 ? [`it did not descend below ${maxDepth} directory levels`] : []),
    ...(unreadable > 0 ? [`${unreadable} ${unreadable === 1 ? "directory" : "directories"} could not be read`] : []),
  ]
  return { files, partial: reasons.length > 0 ? reasons.join(" and ") : null }
}

/**
 * Expand files, directories and globs into existing root-relative files. `root` is a real
 * path. A named path or a glob that leaves the root is an error; a symlink met while walking
 * or globbing that leaves it is skipped.
 */
export function expandFiles(root: string, patterns: readonly string[]): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    const isGlob = /[*?[{]/.test(pattern)
    if (isGlob && (isAbsolute(pattern) || pattern.split("/").includes(".."))) throw outside(pattern)
    const abs = resolve(root, pattern)
    if (!isGlob) {
      if (!inside(root, abs)) throw outside(pattern)
      const real = realOrNull(abs)
      if (real === null) continue
      if (!inside(root, real)) throw outside(pattern)
      if (statSync(real).isDirectory()) walk(real, root, found)
      else found.add(relative(root, real))
      continue
    }
    for (const match of globSync(pattern, { cwd: root })) {
      if (match.split(sep).some((part) => SKIP_DIRS.has(part))) continue
      const real = realOrNull(join(root, match))
      // A glob lists directories too; only files are scanned.
      if (real !== null && inside(root, real) && statSync(real).isFile()) found.add(relative(root, real))
    }
  }
  return [...found].sort()
}

/** Why a recipe's repo marker is missing, or null. A marker is `file` or `file:needle` (the file must contain it). */
export function missingMarker(root: string, markers: readonly string[] | undefined): string | null {
  if (!markers) return null
  for (const spec of markers) {
    const [name = "", needle] = spec.split(":")
    const read = readText(join(root, name), MAX_MARKER_BYTES)
    // Absent, a symlink, a FIFO or an oversized file all count as no marker.
    if (read.kind !== "text") continue
    if (needle === undefined || read.text.includes(needle)) return null
  }
  return `no ${markers.map((m) => m.replace(":", " containing ")).join(" or ")} in the repository`
}

export const MAX_MARKER_BYTES = 1024 * 1024

/** `lstat` that follows no symlink and returns null when nothing is there. */
export function lstatOrNull(path: string): Stats | null {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null
}

/** Files git lists as tracked or untracked-but-not-ignored (NUL separated), as root-relative paths. */
export function parseListing(stdout: string): string[] {
  return stdout.split("\0").filter((f) => f !== "")
}

/** Keep the listed root-relative paths that are regular files, not symlinks, and really inside the root. */
export function contained(root: string, files: readonly string[]): string[] {
  return files.filter((f) => {
    const abs = join(root, f)
    if (!lstatOrNull(abs)?.isFile()) return false
    const real = realOrNull(abs)
    return real !== null && inside(root, real)
  })
}
