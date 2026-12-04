/**
 * TEST-ONLY grid of filesystem states for the formula-install differential tests. Nothing in a
 * bundle imports it. Each case is built as real directories under a temp root, with `chmod` for
 * the unreadable states, so it needs a non-root user.
 */

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export type BeadsState = "absent" | "file" | "dir" | "symlink" | "self" | "unsearchable"
export type FormulasState = "absent" | "file" | "dir" | "symlink" | "unsearchable"
export type SourceState = "present" | "missing" | "unreadable"
export type DestinationState = "absent" | "identical" | "divergent" | "symlink" | "dir" | "unreadable"

export type GridCase = {
  beads: BeadsState
  /** Only meaningful when `beads` is `dir`. */
  formulas: FormulasState
  /** The states of the first and the second formula's shipped source. */
  sources: [SourceState, SourceState]
  /** Only meaningful when `beads` is `dir` and `formulas` is `dir`. */
  destinations: [DestinationState, DestinationState]
  force: boolean
  /** Whether the shipped directory can be listed. */
  sourceDirListable: boolean
}

const BEADS: BeadsState[] = ["absent", "file", "dir", "symlink", "self", "unsearchable"]
const FORMULAS: FormulasState[] = ["absent", "file", "dir", "symlink", "unsearchable"]
const SOURCES: SourceState[] = ["present", "missing", "unreadable"]
const DESTINATIONS: DestinationState[] = ["absent", "identical", "divergent", "symlink", "dir", "unreadable"]

/** Every case; the child states are only varied where they can matter. */
export function gridCases(options: { forces?: boolean[]; sourceDirs?: boolean[] } = {}): GridCase[] {
  const { forces = [false, true], sourceDirs = [true] } = options
  const cases: GridCase[] = []
  for (const beads of BEADS)
    for (const formulas of beads === "dir" ? FORMULAS : (["absent"] as FormulasState[]))
      for (const first of formulas === "dir" ? DESTINATIONS : (["absent"] as DestinationState[]))
        for (const second of formulas === "dir" ? DESTINATIONS : (["absent"] as DestinationState[]))
          for (const one of SOURCES)
            for (const two of SOURCES)
              for (const force of forces)
                for (const sourceDirListable of sourceDirs)
                  cases.push({ beads, formulas, sources: [one, two], destinations: [first, second], force, sourceDirListable })
  return cases
}

export function describeCase(c: GridCase): string {
  return `beads=${c.beads} formulas=${c.formulas} sources=${c.sources.join("/")} destinations=${c.destinations.join("/")} force=${c.force} sourceDirListable=${c.sourceDirListable}`
}

export const contentOf = (name: string): string => `formula = "${name}"\n`

export type Fixture = {
  /** The real path of the temp root; every path below is under it. */
  root: string
  repo: string
  sourceDir: string
  /** The formulas directory, whether or not it exists. */
  formulasDir: string
  dispose(): void
}

/** Build `c` for formulas `names` under a fresh temp root. Names past the second are always fine. */
export function buildFixture(c: GridCase, names: readonly string[]): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "formulas-grid-")))
  const repo = join(root, "repo")
  const sourceDir = join(root, "shipped")
  const formulasDir = join(repo, ".beads", "formulas")
  const restore: { path: string; mode: number }[] = []
  const lock = (path: string, mode: number, back: number) => {
    chmodSync(path, mode)
    restore.push({ path, mode: back })
  }
  mkdirSync(repo)
  mkdirSync(sourceDir)
  writeFileSync(join(root, "target.toml"), "target\n")
  mkdirSync(join(root, "elsewhere"))
  const file = (name: string) => `${name}.formula.toml`
  names.forEach((name, index) => {
    const state = index < 2 ? (c.sources[index] as SourceState) : "present"
    if (state === "missing") return
    writeFileSync(join(sourceDir, file(name)), contentOf(name))
    if (state === "unreadable") lock(join(sourceDir, file(name)), 0o000, 0o644)
  })
  if (!c.sourceDirListable) lock(sourceDir, 0o311, 0o755)
  const beads = join(repo, ".beads")
  if (c.beads === "file") writeFileSync(beads, "not a directory\n")
  if (c.beads === "symlink") symlinkSync(join(root, "elsewhere"), beads)
  if (c.beads === "self") symlinkSync(".beads", beads)
  if (c.beads === "dir" || c.beads === "unsearchable") mkdirSync(beads)
  if (c.beads === "dir") {
    if (c.formulas === "file") writeFileSync(formulasDir, "not a directory\n")
    if (c.formulas === "symlink") symlinkSync(join(root, "elsewhere"), formulasDir)
    if (c.formulas === "dir" || c.formulas === "unsearchable") mkdirSync(formulasDir)
    if (c.formulas === "dir")
      names.slice(0, 2).forEach((name, index) => {
        const path = join(formulasDir, file(name))
        const state = c.destinations[index] as DestinationState
        if (state === "identical" || state === "unreadable") writeFileSync(path, contentOf(name))
        if (state === "divergent") writeFileSync(path, "edited\n")
        if (state === "symlink") symlinkSync(join(root, "target.toml"), path)
        if (state === "dir") mkdirSync(path)
        if (state === "unreadable") lock(path, 0o000, 0o644)
      })
    if (c.formulas === "unsearchable") lock(formulasDir, 0o000, 0o755)
  }
  if (c.beads === "unsearchable") lock(beads, 0o000, 0o755)
  return {
    root,
    repo,
    sourceDir,
    formulasDir,
    dispose() {
      for (const { path, mode } of restore.reverse()) chmodSync(path, mode)
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** What is under `<repo>/.beads`, with file contents, for comparing what an install left behind. */
export function snapshot(repo: string): string {
  const lines: string[] = []
  const walk = (path: string, label: string) => {
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(path)
    } catch {
      return
    }
    if (stat.isSymbolicLink()) return void lines.push(`${label} -> link`)
    if (stat.isDirectory()) {
      lines.push(`${label}/`)
      let entries: string[] = []
      try {
        entries = readdirSync(path).sort()
      } catch {
        lines.push(`${label}/ (unlistable)`)
      }
      for (const entry of entries) walk(join(path, entry), `${label}/${entry}`)
      return
    }
    try {
      lines.push(`${label}: ${readFileSync(path, "utf8")}`)
    } catch {
      lines.push(`${label}: (unreadable)`)
    }
  }
  walk(join(repo, ".beads"), ".beads")
  return lines.join("\n")
}

/** `text` with the temp root replaced, so two fixtures of one case compare equal. */
export function normalize(text: string, root: string): string {
  return text.split(root).join("<root>")
}

/** What a call did, in the terms the comparison needs. */
export type Observed =
  | { raw: false; ok: boolean; text: string; extra: string }
  /** A raw filesystem error (it has a `code`), the old code's way of saying "I could not look". */
  | { raw: true; code: string; path: string | undefined; text: string }

/** An Error that came from the filesystem rather than from the tool's own refusal. */
export function rawError(error: unknown): Observed | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string")
    return { raw: true, code: error.code, path: "path" in error && typeof error.path === "string" ? error.path : undefined, text: error.message }
  return undefined
}

/**
 * Why `now` does not satisfy `before`, or `undefined` when it does: the same outcome and message
 * where the old code refused on purpose or succeeded; a refusal naming the path and the error
 * code where the old code could only report a raw filesystem error.
 */
export function mismatch(before: Observed, now: Observed, roots: { before: string; now: string }): string | undefined {
  if (before.raw) {
    if (now.raw) return `the new code threw ${now.text}`
    if (now.ok) return `old failed with ${before.code} but the new code succeeded: ${normalize(now.text, roots.now)}`
    const text = normalize(now.text, roots.now)
    const path = before.path === undefined ? undefined : normalize(before.path, roots.before)
    // A path below a file (`.beads` is a file) is a refusal that names the workspace, not the code.
    if (before.code === "ENOTDIR") return path !== undefined && text.includes(dirname(dirname(path))) ? undefined : `refusal does not name the workspace of ${path}: ${text}`
    if (!text.includes(before.code)) return `refusal lacks the code ${before.code}: ${text}`
    if (path !== undefined && !text.includes(path)) return `refusal lacks the path ${path}: ${text}`
    return undefined
  }
  if (now.raw) return `the new code threw ${now.text}`
  if (before.ok !== now.ok) return `old ok=${before.ok} (${before.text}) but new ok=${now.ok} (${normalize(now.text, roots.now)})`
  const oldText = normalize(before.text, roots.before)
  const newText = normalize(now.text, roots.now)
  if (oldText !== newText) return `old said ${oldText} but new said ${newText}`
  if (before.extra !== now.extra) return `old result ${before.extra} but new ${now.extra}`
  return undefined
}
