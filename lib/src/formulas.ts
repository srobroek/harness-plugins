/**
 * Copy a plugin's shipped Beads formulas into a workspace's `.beads/formulas/`, where
 * `bd formula list`, `bd mol pour` and `bd mol bond` find them.
 *
 * The installer never throws on filesystem state: every refusal, including a path it cannot
 * inspect, read or write, is a `FormulaFailure` with the paths and, for a system error, its code.
 * `formulas.differential.test.ts` pins its outcomes and messages to the installers it replaced.
 */

import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, type Stats, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"

export type FormulaInstall = {
  /** Beads workspace root (the directory holding `.beads/`), absolute or relative to `cwd`. */
  workspace: string
  cwd: string
  /**
   * Formula names, in the order they are checked and copied; each ships as
   * `<sourceDir>/<name>.formula.toml`. A function is called once the workspace is known to be
   * usable, so a caller that lists the shipped directory does not list it for a bad workspace.
   */
  names: readonly string[] | (() => readonly string[])
  sourceDir: string
  /** Replace destinations that differ from the shipped file. */
  force?: boolean
  /**
   * Refuse a workspace without `.beads/` (the default). With `false` the directory is created,
   * for a caller that has just run `bd init`.
   */
  requireWorkspace?: boolean
  /** Names whose shipped file is checked before `names` is resolved and before any destination file. */
  sourcePreflight?: readonly string[]
  /**
   * What stops the install at a destination it cannot write:
   * - `unsafe-first` (default): the first symlinked or non-file destination; divergent
   *   destinations are collected and refused after the scan.
   * - `first`: the first refusal of any kind, in formula order; a shipped file that cannot be
   *   inspected, then a symlinked source or destination, is reported before a missing source.
   * - `collect`: every symlinked or non-file destination, each with its own reason, ahead of
   *   divergent ones.
   */
  refusals?: "unsafe-first" | "first" | "collect"
}

type UnsafeDestination = "destination-symlink" | "destination-not-file"

/** Why an install wrote nothing (or, for `destination-unwritable`, not everything). */
export type FormulaFailure =
  | { kind: "symlinked-directory"; paths: [string] }
  | { kind: "no-workspace"; paths: [string] }
  | { kind: "destination-not-directory"; paths: [string] }
  | { kind: "source-symlink" | "source-missing"; paths: [string] }
  | { kind: UnsafeDestination | "divergent"; paths: string[] }
  /** Several unsafe destinations (`refusals: "collect"`); `reasons[i]` is why `paths[i]` is unsafe. */
  | { kind: "destinations-unsafe"; paths: string[]; reasons: UnsafeDestination[] }
  /** A shipped path the install could not inspect, list or read (`EACCES`, ...); `code` is the error code. */
  | { kind: "source-unreadable"; paths: [string]; code: string }
  /** A destination path the install could not inspect or read (`EACCES`, `ELOOP`, ...). */
  | { kind: "destination-unreadable"; paths: [string]; code: string }
  /** A destination the install could not write; `copied` are the formulas already copied before it failed. */
  | { kind: "destination-unwritable"; paths: [string]; code: string; copied: string[] }

export type FormulaInstallResult = {
  ok: boolean
  /** The failure, or where the formulas went. */
  text: string
  /** The formulas copied; on a `destination-unwritable` failure, those copied before it. */
  copied: string[]
  unchanged: string[]
  /** `<workspace>/.beads/formulas`, also on failure once the workspace resolved. */
  destination: string
  /** Set when `ok` is false. */
  failure?: FormulaFailure
}

/** The default wording of a refusal. */
export function describeFormulaFailure(failure: FormulaFailure): string {
  const paths = failure.paths.join(", ")
  switch (failure.kind) {
    case "symlinked-directory":
      return `refusing symlinked path: ${paths}`
    case "no-workspace":
      return `not a beads workspace: ${paths} has no .beads/ (run bd init there first)`
    case "destination-not-directory":
      return `formula destination is not a directory: ${paths}`
    case "source-symlink":
    case "source-missing":
      return `shipped formula missing or unsafe: ${paths}`
    case "source-unreadable":
      return `shipped formula unreadable (${failure.code}): ${paths}`
    case "destination-symlink":
    case "destination-not-file":
    case "destinations-unsafe":
      return `refusing non-file formula destination: ${paths}`
    case "divergent":
      return `refusing to overwrite divergent formulas (pass force=true to replace them): ${paths}`
    case "destination-unreadable":
      return `cannot read formula destination (${failure.code}): ${paths}`
    case "destination-unwritable":
      return `cannot write formula destination (${failure.code}): ${paths}${failure.copied.length > 0 ? `; already copied: ${failure.copied.join(", ")}` : ""}`
  }
}

/** The error code of a thrown filesystem error. */
function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN"
}

/**
 * What `lstat` says about `path`: its stat, `undefined` when nothing is there, or the error code
 * of any other failure such as `EACCES`, `ELOOP` or `ENOTDIR` (a parent is not a directory).
 */
type Probe = { stat: Stats | undefined } | { code: string }

function probe(path: string): Probe {
  try {
    return { stat: lstatSync(path, { throwIfNoEntry: false }) }
  } catch (error) {
    return { code: errorCode(error) }
  }
}

/** Whether `path` exists (a symlink is followed) and is not a directory. */
function isNonDirectory(path: string): boolean {
  try {
    return !statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Identical copies stay; a divergent destination is refused unless `force`; a symlinked
 * `.beads`, formulas directory, shipped file or destination file is refused. The workspace must
 * already be a Beads workspace unless `requireWorkspace` is false. Nothing is written unless
 * every formula can be; a write that fails midway reports the formulas already copied.
 */
export function installFormulas(options: FormulaInstall): FormulaInstallResult {
  const { workspace, cwd, sourceDir, force = false, requireWorkspace = true, sourcePreflight = [], refusals = "unsafe-first" } = options
  const repo = isAbsolute(workspace) ? workspace : resolve(cwd, workspace)
  const beads = join(repo, ".beads")
  const destination = join(beads, "formulas")
  const fail = (failure: FormulaFailure): FormulaInstallResult => ({
    ok: false,
    text: describeFormulaFailure(failure),
    copied: failure.kind === "destination-unwritable" ? failure.copied : [],
    unchanged: [],
    destination,
    failure,
  })
  const beadsProbe = probe(beads)
  // A workspace root that is a regular file has no `.beads` below it; it is refused below.
  const rootIsFile = "code" in beadsProbe && beadsProbe.code === "ENOTDIR" && isNonDirectory(repo)
  if ("code" in beadsProbe && !rootIsFile) return fail({ kind: "destination-unreadable", paths: [beads], code: beadsProbe.code })
  const beadsStat = "stat" in beadsProbe ? beadsProbe.stat : undefined
  if (beadsStat?.isSymbolicLink()) return fail({ kind: "symlinked-directory", paths: [beads] })
  // Only a `.beads` directory can hold a formulas directory; a `.beads` file is refused below.
  const formulasProbe: Probe = beadsStat?.isDirectory() ? probe(destination) : { stat: undefined }
  if ("code" in formulasProbe) return fail({ kind: "destination-unreadable", paths: [destination], code: formulasProbe.code })
  const destStat = formulasProbe.stat
  if (destStat?.isSymbolicLink()) return fail({ kind: "symlinked-directory", paths: [destination] })
  if (requireWorkspace && !beadsStat?.isDirectory()) return fail({ kind: "no-workspace", paths: [repo] })
  if (rootIsFile) return fail({ kind: "destination-not-directory", paths: [destination] })
  // A `.beads` that is a file has no formulas directory below it, and none can be made.
  if (beadsStat && !beadsStat.isDirectory()) return fail({ kind: "destination-not-directory", paths: [destination] })
  // In `first` mode a formulas path that is a file is found per formula, after that formula's
  // source checks, as the ENOTDIR of the destination file below it.
  if (destStat && !destStat.isDirectory() && refusals !== "first") return fail({ kind: "destination-not-directory", paths: [destination] })

  const sourceOf = (name: string) => join(sourceDir, `${name}.formula.toml`)
  /** Why the shipped formula cannot be used, or `undefined` when it is a regular file. */
  const sourceRefusal = (name: string): FormulaFailure | undefined => {
    const src = sourceOf(name)
    const found = probe(src)
    if ("code" in found) return { kind: "source-unreadable", paths: [src], code: found.code }
    if (!found.stat) return { kind: "source-missing", paths: [src] }
    if (found.stat.isSymbolicLink()) return { kind: "source-symlink", paths: [src] }
    return found.stat.isFile() ? undefined : { kind: "source-missing", paths: [src] }
  }
  for (const name of sourcePreflight) {
    const refusal = sourceRefusal(name)
    if (refusal) return fail(refusal)
  }
  let names: readonly string[]
  try {
    names = typeof options.names === "function" ? options.names() : options.names
  } catch (error) {
    return fail({ kind: "source-unreadable", paths: [sourceDir], code: errorCode(error) })
  }

  const copies: { src: string; dest: string; name: string }[] = []
  const unchanged: string[] = []
  const divergent: string[] = []
  const unsafe: { reason: UnsafeDestination; path: string }[] = []
  for (const name of names) {
    const src = sourceOf(name)
    const dest = join(destination, `${name}.formula.toml`)
    // `first` is the old speckit order: a source that cannot be inspected, then a symlinked source
    // or destination, before a missing source. The other modes check the whole source first, as
    // the old installers did.
    if (refusals === "first") {
      const sourceProbe = probe(src)
      if ("code" in sourceProbe) return fail({ kind: "source-unreadable", paths: [src], code: sourceProbe.code })
      if (sourceProbe.stat?.isSymbolicLink()) return fail({ kind: "source-symlink", paths: [src] })
      const destProbe = probe(dest)
      if ("code" in destProbe) return fail({ kind: "destination-unreadable", paths: [dest], code: destProbe.code })
      if (destProbe.stat?.isSymbolicLink()) return fail({ kind: "destination-symlink", paths: [dest] })
    }
    const refusal = sourceRefusal(name)
    if (refusal) return fail(refusal)
    const found = probe(dest)
    if ("code" in found) return fail({ kind: "destination-unreadable", paths: [dest], code: found.code })
    const st = found.stat
    const reason: UnsafeDestination | undefined = st?.isSymbolicLink()
      ? "destination-symlink"
      : st && !st.isFile()
        ? "destination-not-file"
        : undefined
    if (reason !== undefined) {
      if (refusals !== "collect") return fail({ kind: reason, paths: [dest] })
      unsafe.push({ reason, path: dest })
      continue
    }
    if (st) {
      let shipped: Buffer
      try {
        shipped = readFileSync(src)
      } catch (error) {
        return fail({ kind: "source-unreadable", paths: [src], code: errorCode(error) })
      }
      let installed: Buffer
      try {
        installed = readFileSync(dest)
      } catch (error) {
        return fail({ kind: "destination-unreadable", paths: [dest], code: errorCode(error) })
      }
      if (shipped.equals(installed)) {
        unchanged.push(name)
        continue
      }
      if (refusals === "first" && !force) return fail({ kind: "divergent", paths: [dest] })
      divergent.push(dest)
    }
    copies.push({ src, dest, name })
  }
  if (unsafe.length > 0)
    return fail({ kind: "destinations-unsafe", paths: unsafe.map(({ path }) => path), reasons: unsafe.map(({ reason }) => reason) })
  if (divergent.length > 0 && !force) return fail({ kind: "divergent", paths: divergent })
  // A shipped file that cannot be read is found before the first copy, so nothing is half installed.
  for (const { src } of copies) {
    try {
      accessSync(src, constants.R_OK)
    } catch (error) {
      return fail({ kind: "source-unreadable", paths: [src], code: errorCode(error) })
    }
  }
  const copied: string[] = []
  let writing = destination
  try {
    mkdirSync(destination, { recursive: true })
    for (const { src, dest, name } of copies) {
      writing = dest
      copyFileSync(src, dest)
      copied.push(name)
    }
  } catch (error) {
    return fail({ kind: "destination-unwritable", paths: [writing], code: errorCode(error), copied })
  }
  const text = copied.length > 0 ? `copied ${copied.join(", ")} into ${destination}` : `every formula already in ${destination}`
  return { ok: true, text, copied, unchanged, destination }
}
