/**
 * TEST-ONLY grid of filesystem states for the formula-install differential tests. Nothing in a
 * bundle imports it. Each case is built as real directories under a temp root, with `chmod` for
 * the unreadable states, so it needs a non-root user.
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** `symlink` points at an empty directory, `symlink-valid` at a workspace holding identical formulas. */
export type BeadsState = "absent" | "file" | "dir" | "symlink" | "symlink-valid" | "self" | "unsearchable"
/** `symlink` points at an empty directory, `symlink-valid` at one holding identical formulas. */
export type FormulasState = "absent" | "file" | "dir" | "symlink" | "symlink-valid" | "unsearchable"
export type SourceState = "present" | "missing" | "unreadable"
/** `symlink` points at a file of other content, `symlink-identical` at one equal to the shipped file. */
export type DestinationState = "absent" | "identical" | "divergent" | "symlink" | "symlink-identical" | "dir" | "unreadable"
/** The shipped directory: `unlistable` is mode 0o311 (searchable), `unsearchable` is mode 0o000. */
export type SourceDirState = "dir" | "absent" | "file" | "unlistable" | "unsearchable"

export type GridCase = {
  beads: BeadsState
  /** Only meaningful when `beads` is `dir`. */
  formulas: FormulasState
  /** The states of the first and the second formula's shipped source. */
  sources: [SourceState, SourceState]
  /** Only meaningful when `beads` is `dir` and `formulas` is `dir`. */
  destinations: [DestinationState, DestinationState]
  force: boolean
  sourceDir: SourceDirState
}

const BEADS: BeadsState[] = ["absent", "file", "dir", "symlink", "symlink-valid", "self", "unsearchable"]
const FORMULAS: FormulasState[] = ["absent", "file", "dir", "symlink", "symlink-valid", "unsearchable"]
const SOURCES: SourceState[] = ["present", "missing", "unreadable"]
const DESTINATIONS: DestinationState[] = ["absent", "identical", "divergent", "symlink", "symlink-identical", "dir", "unreadable"]
const SOURCE_DIRS: SourceDirState[] = ["dir", "absent", "file", "unlistable", "unsearchable"]

/** Every case; the child states are only varied where they can matter. */
export function gridCases(options: { forces?: boolean[]; sourceDirs?: SourceDirState[] } = {}): GridCase[] {
  const { forces = [false, true], sourceDirs = SOURCE_DIRS } = options
  const cases: GridCase[] = []
  for (const sourceDir of sourceDirs)
    for (const beads of BEADS)
      for (const formulas of beads === "dir" ? FORMULAS : (["absent"] as FormulasState[]))
        for (const first of formulas === "dir" ? DESTINATIONS : (["absent"] as DestinationState[]))
          for (const second of formulas === "dir" ? DESTINATIONS : (["absent"] as DestinationState[]))
            // The shipped files only exist in a shipped directory, and only a searchable one shows their state.
            for (const one of sourceDir === "dir" || sourceDir === "unlistable" ? SOURCES : (["present"] as SourceState[]))
              for (const two of sourceDir === "dir" || sourceDir === "unlistable" ? SOURCES : (["present"] as SourceState[]))
                for (const force of forces) cases.push({ beads, formulas, sources: [one, two], destinations: [first, second], force, sourceDir })
  return cases
}

export function describeCase(c: GridCase): string {
  return `sourceDir=${c.sourceDir} beads=${c.beads} formulas=${c.formulas} sources=${c.sources.join("/")} destinations=${c.destinations.join("/")} force=${c.force}`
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
  const file = (name: string) => `${name}.formula.toml`
  mkdirSync(repo)
  const destinations: readonly DestinationState[] = c.beads === "dir" && c.formulas === "dir" ? c.destinations : []
  // Symlink targets, made only for the cases that link to them; the `valid` ones hold the shipped
  // content, so a link to them is the only thing wrong.
  const elsewhere = join(root, "elsewhere")
  const validFormulas = join(root, "valid-formulas")
  const validBeads = join(root, "valid-beads")
  if (c.beads === "symlink" || (c.beads === "dir" && c.formulas === "symlink")) mkdirSync(elsewhere)
  if (destinations.includes("symlink")) writeFileSync(join(root, "target.toml"), "target\n")
  if ((c.beads === "dir" && c.formulas === "symlink-valid") || destinations.includes("symlink-identical")) {
    mkdirSync(validFormulas)
    for (const name of names) writeFileSync(join(validFormulas, file(name)), contentOf(name))
  }
  if (c.beads === "symlink-valid") {
    mkdirSync(join(validBeads, "formulas"), { recursive: true })
    for (const name of names) writeFileSync(join(validBeads, "formulas", file(name)), contentOf(name))
  }
  if (c.sourceDir === "file") writeFileSync(sourceDir, "not a directory\n")
  if (c.sourceDir === "dir" || c.sourceDir === "unlistable" || c.sourceDir === "unsearchable") {
    mkdirSync(sourceDir)
    names.forEach((name, index) => {
      const state = index < 2 ? (c.sources[index] as SourceState) : "present"
      if (state === "missing") return
      writeFileSync(join(sourceDir, file(name)), contentOf(name))
      if (state === "unreadable") lock(join(sourceDir, file(name)), 0o000, 0o644)
    })
    if (c.sourceDir === "unlistable") lock(sourceDir, 0o311, 0o755)
    if (c.sourceDir === "unsearchable") lock(sourceDir, 0o000, 0o755)
  }
  const beads = join(repo, ".beads")
  if (c.beads === "file") writeFileSync(beads, "not a directory\n")
  if (c.beads === "symlink") symlinkSync(elsewhere, beads)
  if (c.beads === "symlink-valid") symlinkSync(validBeads, beads)
  if (c.beads === "self") symlinkSync(".beads", beads)
  if (c.beads === "dir" || c.beads === "unsearchable") mkdirSync(beads)
  if (c.beads === "dir") {
    if (c.formulas === "file") writeFileSync(formulasDir, "not a directory\n")
    if (c.formulas === "symlink") symlinkSync(elsewhere, formulasDir)
    if (c.formulas === "symlink-valid") symlinkSync(validFormulas, formulasDir)
    if (c.formulas === "dir" || c.formulas === "unsearchable") mkdirSync(formulasDir)
    if (c.formulas === "dir")
      names.slice(0, 2).forEach((name, index) => {
        const path = join(formulasDir, file(name))
        const state = c.destinations[index] as DestinationState
        if (state === "identical" || state === "unreadable") writeFileSync(path, contentOf(name))
        if (state === "divergent") writeFileSync(path, "edited\n")
        if (state === "symlink") symlinkSync(join(root, "target.toml"), path)
        if (state === "symlink-identical") symlinkSync(join(validFormulas, file(name)), path)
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

/**
 * Everything under the fixture root with file contents and link targets, temp root replaced: the
 * workspace, the shipped directory and every symlink target, so a write through a link shows.
 */
export function snapshot(root: string): string {
  const lines: string[] = []
  const walk = (path: string, label: string) => {
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(path)
    } catch {
      return
    }
    if (stat.isSymbolicLink()) return void lines.push(`${label} -> ${readlinkSync(path)}`)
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
  walk(root, "<root>")
  return normalize(lines.join("\n"), root)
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

/** The path the old installers hit with ENOTDIR when `.beads` is a regular file. */
const FORMULAS_BELOW_FILE = "<root>/repo/.beads/formulas"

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
    // `.beads` is a regular file: the refusal names the workspace (not a Beads workspace), not the code.
    if (before.code === "ENOTDIR" && path === FORMULAS_BELOW_FILE)
      return text.includes("<root>/repo") ? undefined : `refusal does not name the workspace of ${path}: ${text}`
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

/**
 * Run `install` on two fixtures of every case, the old installer on one and the new on the
 * other, and list each case where the outcome or the files left behind differ. Where the old
 * installer threw, the new one may instead leave the fixture untouched: it refuses before the
 * first write where the old one could stop half way. `excuse` lets a caller accept one named
 * deviation for a case: it returns true when `reason` is exactly that.
 */
export function runGrid(
  cases: GridCase[],
  names: readonly string[],
  install: { before: (fixture: Fixture, c: GridCase) => Observed; now: (fixture: Fixture, c: GridCase) => Observed },
  excuse?: (c: GridCase, before: Observed, now: Observed, roots: { before: string; now: string }) => boolean,
): string[] {
  const mismatches: string[] = []
  for (const c of cases) {
    const before = buildFixture(c, names)
    const now = buildFixture(c, names)
    try {
      const untouched = snapshot(now.root)
      const old = install.before(before, c)
      const current = install.now(now, c)
      const roots = { before: before.root, now: now.root }
      const reason = mismatch(old, current, roots)
      const left = snapshot(now.root)
      if (reason !== undefined && !excuse?.(c, old, current, roots)) mismatches.push(`${describeCase(c)}: ${reason}`)
      else if (left !== snapshot(before.root) && !(old.raw && left === untouched))
        mismatches.push(`${describeCase(c)}: the install left different files behind`)
    } finally {
      before.dispose()
      now.dispose()
    }
  }
  return mismatches
}
