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

/**
 * `symlink` points at an empty directory, `symlink-valid` at a workspace holding identical
 * formulas. `readonly` is mode 0o555 with no formulas directory, so creating it fails.
 */
export type BeadsState = "absent" | "file" | "dir" | "symlink" | "symlink-valid" | "self" | "unsearchable" | "readonly"
/**
 * `symlink` points at an empty directory, `symlink-valid` at one holding identical formulas.
 * `readonly` is mode 0o555, so a destination file cannot be created in it.
 */
export type FormulasState = "absent" | "file" | "dir" | "symlink" | "symlink-valid" | "unsearchable" | "readonly"
export type SourceState = "present" | "missing" | "unreadable"
/**
 * `symlink` points at a file of other content, `symlink-identical` at one equal to the shipped
 * file. `readonly` is divergent content in mode 0o444, so replacing it fails.
 */
export type DestinationState = "absent" | "identical" | "divergent" | "symlink" | "symlink-identical" | "dir" | "unreadable" | "readonly"
/**
 * The shipped directory: `unlistable` is mode 0o311 (searchable), `unsearchable` is mode 0o000.
 * Only a caller that lists the directory can tell `unlistable` from `dir`.
 */
export type SourceDirState = "dir" | "absent" | "file" | "unlistable" | "unsearchable"

export type GridCase = {
  beads: BeadsState
  /** Only meaningful when `beads` is `dir`. */
  formulas: FormulasState
  /** The states of the first and the second formula's shipped source. */
  sources: [SourceState, SourceState]
  /** Only meaningful when `beads` is `dir` and `formulas` is `dir` or `readonly`. */
  destinations: [DestinationState, DestinationState]
  force: boolean
  sourceDir: SourceDirState
}

const BEADS: BeadsState[] = ["absent", "file", "dir", "symlink", "symlink-valid", "self", "unsearchable", "readonly"]
const FORMULAS: FormulasState[] = ["absent", "file", "dir", "symlink", "symlink-valid", "unsearchable", "readonly"]
const SOURCES: SourceState[] = ["present", "missing", "unreadable"]
const DESTINATIONS: DestinationState[] = ["absent", "identical", "divergent", "symlink", "symlink-identical", "dir", "unreadable", "readonly"]
/** The destinations a file can have in a read-only directory: only these differ from a writable one. */
const READONLY_DIRECTORY_DESTINATIONS: DestinationState[] = ["absent", "identical", "divergent"]
/** The shipped directory states that matter to a caller that does not list it. */
export const SOURCE_DIRS: SourceDirState[] = ["dir", "absent", "file", "unsearchable"]
/** All of them, for a caller that lists the shipped directory. */
export const LISTED_SOURCE_DIRS: SourceDirState[] = ["dir", "absent", "file", "unlistable", "unsearchable"]

/** Every case; the child states are only varied where they can matter. */
export function gridCases(options: { forces?: boolean[]; sourceDirs?: SourceDirState[] } = {}): GridCase[] {
  const { forces = [false, true], sourceDirs = SOURCE_DIRS } = options
  const cases: GridCase[] = []
  for (const sourceDir of sourceDirs)
    for (const beads of BEADS)
      for (const formulas of beads === "dir" ? FORMULAS : (["absent"] as FormulasState[]))
        for (const first of destinationsOf(formulas))
          for (const second of destinationsOf(formulas))
            // The shipped files only exist in a shipped directory, and only a searchable one shows their state.
            for (const one of sourceDir === "dir" || sourceDir === "unlistable" ? SOURCES : (["present"] as SourceState[]))
              for (const two of sourceDir === "dir" || sourceDir === "unlistable" ? SOURCES : (["present"] as SourceState[]))
                for (const force of forces) cases.push({ beads, formulas, sources: [one, two], destinations: [first, second], force, sourceDir })
  return cases
}

function destinationsOf(formulas: FormulasState): DestinationState[] {
  if (formulas === "dir") return DESTINATIONS
  return formulas === "readonly" ? READONLY_DIRECTORY_DESTINATIONS : ["absent"]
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
  const hasDestinations = c.beads === "dir" && (c.formulas === "dir" || c.formulas === "readonly")
  const destinations: readonly DestinationState[] = hasDestinations ? c.destinations : []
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
  if (c.beads === "dir" || c.beads === "unsearchable" || c.beads === "readonly") mkdirSync(beads)
  if (c.beads === "dir") {
    if (c.formulas === "file") writeFileSync(formulasDir, "not a directory\n")
    if (c.formulas === "symlink") symlinkSync(elsewhere, formulasDir)
    if (c.formulas === "symlink-valid") symlinkSync(validFormulas, formulasDir)
    if (c.formulas === "dir" || c.formulas === "readonly" || c.formulas === "unsearchable") mkdirSync(formulasDir)
    if (c.formulas === "dir" || c.formulas === "readonly")
      names.slice(0, 2).forEach((name, index) => {
        const path = join(formulasDir, file(name))
        const state = c.destinations[index] as DestinationState
        if (state === "identical" || state === "unreadable") writeFileSync(path, contentOf(name))
        if (state === "divergent" || state === "readonly") writeFileSync(path, "edited\n")
        if (state === "symlink") symlinkSync(join(root, "target.toml"), path)
        if (state === "symlink-identical") symlinkSync(join(validFormulas, file(name)), path)
        if (state === "dir") mkdirSync(path)
        if (state === "unreadable") lock(path, 0o000, 0o644)
        if (state === "readonly") lock(path, 0o444, 0o644)
      })
    if (c.formulas === "unsearchable") lock(formulasDir, 0o000, 0o755)
    if (c.formulas === "readonly") lock(formulasDir, 0o555, 0o755)
  }
  if (c.beads === "unsearchable") lock(beads, 0o000, 0o755)
  if (c.beads === "readonly") lock(beads, 0o555, 0o755)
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
  | { raw: true; code: string; path: string | undefined; text: string; syscall?: string; dest?: string }

/** An Error that came from the filesystem rather than from the tool's own refusal. */
export function rawError(error: unknown): Observed | undefined {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return undefined
  const field = (name: "path" | "syscall" | "dest"): string | undefined => {
    const value: unknown = Reflect.get(error, name)
    return typeof value === "string" ? value : undefined
  }
  return { raw: true, code: error.code, path: field("path"), text: error.message, syscall: field("syscall"), dest: field("dest") }
}

/** The path the old installers hit with ENOTDIR when `.beads` is a regular file. */
const FORMULAS_BELOW_FILE = "<root>/repo/.beads/formulas"

/** How a caller words the refusals the old code could only report as a raw filesystem error. */
export type Wording = {
  /** The refusal when `.beads` is a regular file, temp root replaced. */
  beadsFile: string
  /** The refusal when a directory or file cannot be written; `copied` are the formulas written before it. */
  unwritable: (path: string, code: string, copied: string[]) => string
  /** The refusal when a shipped file cannot be read: the new code checks every shipped file before writing. */
  unreadable: (path: string, code: string) => string
}

/** What a case did that the wording of a refusal depends on. */
type Context = { c: GridCase; names: readonly string[]; copied: string[] }

/** Why the new refusal `text` does not fit the raw filesystem error `before` that the old code threw. */
function rawRefusalMismatch(before: Observed & { raw: true }, text: string, beforeRoot: string, wording: Wording, context: Context): string | undefined {
  const path = before.path === undefined ? undefined : normalize(before.path, beforeRoot)
  // `.beads` is a regular file: the caller's own refusal, which names the workspace, not the code.
  if (before.code === "ENOTDIR" && path === FORMULAS_BELOW_FILE)
    return text === wording.beadsFile ? undefined : `old failed with ENOTDIR below a .beads file; expected ${wording.beadsFile} but new said ${text}`
  // A destination the old code could not write: the caller's own wording, with what was copied.
  const written = unwritableTarget(before, context, beforeRoot)
  // With a shipped file unreadable too, the new code refuses that file before writing anything.
  const [unreadable] = unreadableSources(context)
  if (written !== undefined && unreadable !== undefined) {
    const expected = wording.unreadable(unreadable, "EACCES")
    return text === expected ? undefined : `old failed writing ${written}; expected ${expected} but new said ${text}`
  }
  if (written !== undefined) {
    const expected = wording.unwritable(written, before.code, context.copied)
    return text === expected ? undefined : `old failed writing ${written} (${before.code}); expected ${expected} but new said ${text}`
  }
  if (!text.includes(before.code)) return `refusal lacks the code ${before.code}: ${text}`
  if (path !== undefined && !text.includes(path)) return `refusal lacks the path ${path}: ${text}`
  return undefined
}

/**
 * Why `now` does not satisfy `before`, or `undefined` when it does: the same outcome and message
 * where the old code refused on purpose or succeeded; a refusal naming the path and the error
 * code where the old code could only report a raw filesystem error.
 */
export function mismatch(before: Observed, now: Observed, roots: { before: string; now: string }, wording: Wording, context: Context): string | undefined {
  if (before.raw) {
    if (now.raw) return `the new code threw ${now.text}`
    if (now.ok) return `old failed with ${before.code} but the new code succeeded: ${normalize(now.text, roots.now)}`
    return rawRefusalMismatch(before, normalize(now.text, roots.now), roots.before, wording, context)
  }
  if (now.raw) return `the new code threw ${now.text}`
  if (before.ok !== now.ok) return `old ok=${before.ok} (${before.text}) but new ok=${now.ok} (${normalize(now.text, roots.now)})`
  const oldText = normalize(before.text, roots.before)
  const newText = normalize(now.text, roots.now)
  if (oldText !== newText) return `old said ${oldText} but new said ${newText}`
  if (before.extra !== now.extra) return `old result ${before.extra} but new ${now.extra}`
  return undefined
}

/** The shipped files, temp root replaced, of the formulas the case makes unreadable, in formula order. */
function unreadableSources({ c, names }: Context): string[] {
  return names.slice(0, 2).flatMap((name, index) => (c.sources[index] === "unreadable" ? [`<root>/shipped/${name}.formula.toml`] : []))
}

/** Whether `path` (temp root replaced) is the shipped file of a formula that the case makes unreadable. */
function isUnreadableSource(path: string, context: Context): boolean {
  return unreadableSources(context).includes(path)
}

/**
 * The path the old code failed to write, temp root replaced, or `undefined` when it failed
 * otherwise. A failed copy names the shipped file in `path` and the destination in `dest`; it is
 * a read failure when the shipped file is the one the case made unreadable.
 */
function unwritableTarget(old: Observed, context: Context, beforeRoot: string): string | undefined {
  if (!old.raw || old.path === undefined) return undefined
  if (old.syscall === "mkdir") return normalize(old.path, beforeRoot)
  if (old.syscall === "copyfile" && old.dest !== undefined && !isUnreadableSource(normalize(old.path, beforeRoot), context))
    return normalize(old.dest, beforeRoot)
  return undefined
}

/**
 * Whether the old code failed on a shipped file that the case makes unreadable, or failed writing
 * while one is unreadable. The old installers copied the formulas one by one; the shared one
 * checks every shipped file before the first copy, so it may leave the tree untouched where the
 * old one left it half installed.
 */
function sourceReadRefused(old: Observed, context: Context, beforeRoot: string): boolean {
  if (!old.raw || old.code !== "EACCES" || old.path === undefined) return false
  if (isUnreadableSource(normalize(old.path, beforeRoot), context)) return true
  return unwritableTarget(old, context, beforeRoot) !== undefined && unreadableSources(context).length > 0
}

/**
 * Run `install` on two fixtures of every case, the old installer on one and the new on the
 * other, and list each case where the outcome or the files left behind differ. The files must
 * match, except where the old installer failed reading an unreadable shipped file: the new one
 * may leave the fixture untouched there (see `sourceReadRefused`). `excuse` lets a caller accept one named
 * deviation for a case: it returns true when `reason` is exactly that.
 */
export function runGrid(
  cases: GridCase[],
  names: readonly string[],
  install: { before: (fixture: Fixture, c: GridCase) => Observed; now: (fixture: Fixture, c: GridCase) => Observed },
  wording: Wording,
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
      const left = snapshot(now.root)
      // What the new run wrote that was not there before: the formulas an unwritable refusal lists as copied.
      const copied = names.filter((name) => {
        const line = `<root>/repo/.beads/formulas/${name}.formula.toml: ${contentOf(name)}`
        return left.includes(line) && !untouched.includes(line)
      })
      const context = { c, names, copied }
      const reason = mismatch(old, current, roots, wording, context)
      if (reason !== undefined && !excuse?.(c, old, current, roots)) mismatches.push(`${describeCase(c)}: ${reason}`)
      else if (left !== snapshot(before.root) && !(sourceReadRefused(old, context, roots.before) && left === untouched))
        mismatches.push(`${describeCase(c)}: the install left different files behind`)
    } finally {
      before.dispose()
      now.dispose()
    }
  }
  return mismatches
}
