/**
 * Copy a plugin's shipped Beads formulas into a workspace's `.beads/formulas/`, where
 * `bd formula list`, `bd mol pour` and `bd mol bond` find them.
 */

import { copyFileSync, lstatSync, mkdirSync, readFileSync, type Stats, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"

export type FormulaInstall = {
  /** Beads workspace root (the directory holding `.beads/`), absolute or relative to `cwd`. */
  workspace: string
  cwd: string
  /** Formula names; each ships as `<sourceDir>/<name>.formula.toml`. */
  names: readonly string[]
  sourceDir: string
  /** Replace destinations that differ from the shipped file. */
  force?: boolean
  /**
   * Refuse a workspace without `.beads/` (the default). With `false` the directory is created,
   * for a caller that has just run `bd init`.
   */
  requireWorkspace?: boolean
  /**
   * What stops the install at a destination it cannot write:
   * - `unsafe-first` (default): the first symlinked or non-file destination; divergent
   *   destinations are collected and refused after the scan.
   * - `first`: the first refusal of any kind, in formula order.
   * - `collect`: every symlinked or non-file destination, each with its own reason, ahead of
   *   divergent ones.
   *
   * `first` looks at each formula's source and destination together, in formula order. The other
   * two check every shipped source before they look at any destination, so a destination that
   * cannot be searched never hides a missing source.
   */
  refusals?: "unsafe-first" | "first" | "collect"
}

type UnsafeDestination = "destination-symlink" | "destination-not-file"

/** Why an install wrote nothing, for a caller that words its own refusal. */
export type FormulaFailure =
  | { kind: "symlinked-directory"; paths: [string] }
  | { kind: "no-workspace"; paths: [string] }
  | { kind: "destination-not-directory"; paths: [string] }
  | { kind: "source-symlink" | "source-missing"; paths: [string] }
  | { kind: UnsafeDestination | "divergent"; paths: string[] }
  /** Several unsafe destinations (`refusals: "collect"`); `reasons[i]` is why `paths[i]` is unsafe. */
  | { kind: "destinations-unsafe"; paths: string[]; reasons: UnsafeDestination[] }
  /** A path the install could not inspect, read or write (`EACCES`, `ELOOP`, ...); `code` is the error code. */
  | { kind: "destination-unreadable" | "destination-unwritable"; paths: [string]; code: string }

export type FormulaInstallResult = {
  ok: boolean
  /** The failure, or where the formulas went. */
  text: string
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
    case "destination-symlink":
    case "destination-not-file":
    case "destinations-unsafe":
      return `refusing non-file formula destination: ${paths}`
    case "divergent":
      return `refusing to overwrite divergent formulas (pass force=true to replace them): ${paths}`
    case "destination-unreadable":
      return `cannot read formula destination (${failure.code}): ${paths}`
    case "destination-unwritable":
      return `cannot write formula destination (${failure.code}): ${paths}`
  }
}

/** The error code of a thrown filesystem error. */
function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN"
}

/**
 * What `lstat` says about `path`: its stat, `undefined` when nothing is there (a missing path, or
 * one below a non-directory), or the error code of any other failure such as `EACCES` or `ELOOP`.
 */
type Probe = { stat: Stats | undefined } | { code: string }

function probe(path: string): Probe {
  try {
    return { stat: lstatSync(path, { throwIfNoEntry: false }) }
  } catch (error) {
    const code = errorCode(error)
    return code === "ENOTDIR" ? { stat: undefined } : { code }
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
 * every formula can be.
 */
export function installFormulas(options: FormulaInstall): FormulaInstallResult {
  const { workspace, cwd, names, sourceDir, force = false, requireWorkspace = true, refusals = "unsafe-first" } = options
  const repo = isAbsolute(workspace) ? workspace : resolve(cwd, workspace)
  const beads = join(repo, ".beads")
  const destination = join(beads, "formulas")
  const fail = (failure: FormulaFailure): FormulaInstallResult => ({
    ok: false,
    text: describeFormulaFailure(failure),
    copied: [],
    unchanged: [],
    destination,
    failure,
  })
  const beadsProbe = probe(beads)
  if ("code" in beadsProbe) return fail({ kind: "destination-unreadable", paths: [beads], code: beadsProbe.code })
  const formulasProbe = probe(destination)
  if ("code" in formulasProbe) return fail({ kind: "destination-unreadable", paths: [destination], code: formulasProbe.code })
  const beadsStat = beadsProbe.stat
  const destStat = formulasProbe.stat
  if (beadsStat?.isSymbolicLink()) return fail({ kind: "symlinked-directory", paths: [beads] })
  if (destStat?.isSymbolicLink()) return fail({ kind: "symlinked-directory", paths: [destination] })
  if (requireWorkspace && !beadsStat?.isDirectory()) return fail({ kind: "no-workspace", paths: [repo] })
  // A workspace root that is a file has no `.beads` below it, and none can be made.
  if (!beadsStat && isNonDirectory(repo)) return fail({ kind: "destination-not-directory", paths: [destination] })
  // A `.beads` that is a file has no formulas directory below it, and none can be made.
  if (beadsStat && !beadsStat.isDirectory()) return fail({ kind: "destination-not-directory", paths: [destination] })
  if (destStat && !destStat.isDirectory()) return fail({ kind: "destination-not-directory", paths: [destination] })
  const sourceOf = (name: string) => join(sourceDir, `${name}.formula.toml`)
  /** Why the shipped formula cannot be used, or `undefined` when it is a regular file. */
  const sourceRefusal = (name: string): FormulaFailure | undefined => {
    const src = sourceOf(name)
    const found = probe(src)
    if ("code" in found || !found.stat) return { kind: "source-missing", paths: [src] }
    if (found.stat.isSymbolicLink()) return { kind: "source-symlink", paths: [src] }
    return found.stat.isFile() ? undefined : { kind: "source-missing", paths: [src] }
  }
  if (refusals !== "first")
    for (const name of names) {
      const refusal = sourceRefusal(name)
      if (refusal) return fail(refusal)
    }
  const copies: { src: string; dest: string; name: string }[] = []
  const unchanged: string[] = []
  const divergent: string[] = []
  const unsafe: { reason: UnsafeDestination; path: string }[] = []
  for (const name of names) {
    const src = sourceOf(name)
    const dest = join(destination, `${name}.formula.toml`)
    // The first-refusal order is the old speckit one: a symlinked source or destination before a
    // missing source.
    if (refusals === "first") {
      const sourceProbe = probe(src)
      if ("stat" in sourceProbe && sourceProbe.stat?.isSymbolicLink()) return fail({ kind: "source-symlink", paths: [src] })
      const destProbe = probe(dest)
      if ("code" in destProbe) return fail({ kind: "destination-unreadable", paths: [dest], code: destProbe.code })
      if (destProbe.stat?.isSymbolicLink()) return fail({ kind: "destination-symlink", paths: [dest] })
      const refusal = sourceRefusal(name)
      if (refusal) return fail(refusal)
    }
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
      } catch {
        return fail({ kind: "source-missing", paths: [src] })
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
  let writing = destination
  try {
    mkdirSync(destination, { recursive: true })
    for (const { src, dest } of copies) {
      writing = dest
      copyFileSync(src, dest)
    }
  } catch (error) {
    return fail({ kind: "destination-unwritable", paths: [writing], code: errorCode(error) })
  }
  const copied = copies.map(({ name }) => name)
  const text = copied.length > 0 ? `copied ${copied.join(", ")} into ${destination}` : `every formula already in ${destination}`
  return { ok: true, text, copied, unchanged, destination }
}
