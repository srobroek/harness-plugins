/**
 * Copy a plugin's shipped Beads formulas into a workspace's `.beads/formulas/`, where
 * `bd formula list`, `bd mol pour` and `bd mol bond` find them.
 */

import { copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs"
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
}

/** Why an install wrote nothing, for a caller that words its own refusal. */
export type FormulaFailure =
  | { kind: "symlinked-directory"; paths: [string] }
  | { kind: "no-workspace"; paths: [string] }
  | { kind: "destination-not-directory"; paths: [string] }
  | { kind: "source-symlink" | "source-missing"; paths: [string] }
  | { kind: "destination-symlink" | "destination-not-file" | "divergent"; paths: string[] }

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
      return `refusing non-file formula destination: ${paths}`
    case "divergent":
      return `refusing to overwrite divergent formulas (pass force=true to replace them): ${paths}`
  }
}

/** The first symlink among `.beads` and `.beads/formulas`, the paths the copy writes through. */
function symlinkBelow(repo: string): string | null {
  for (const path of [join(repo, ".beads"), join(repo, ".beads", "formulas")])
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path
  return null
}

/**
 * Identical copies stay; a divergent destination is refused unless `force`; a symlinked
 * `.beads`, formulas directory, shipped file or destination file is refused. The workspace must
 * already be a Beads workspace unless `requireWorkspace` is false. Nothing is written unless
 * every formula can be.
 */
export function installFormulas(options: FormulaInstall): FormulaInstallResult {
  const { workspace, cwd, names, sourceDir, force = false, requireWorkspace = true } = options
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
  const link = symlinkBelow(repo)
  if (link) return fail({ kind: "symlinked-directory", paths: [link] })
  if (requireWorkspace && !lstatSync(beads, { throwIfNoEntry: false })?.isDirectory())
    return fail({ kind: "no-workspace", paths: [repo] })
  const destStat = lstatSync(destination, { throwIfNoEntry: false })
  if (destStat && !destStat.isDirectory()) return fail({ kind: "destination-not-directory", paths: [destination] })
  const copies: { src: string; dest: string; name: string }[] = []
  const unchanged: string[] = []
  const divergent: string[] = []
  const unsafe: { kind: "destination-symlink" | "destination-not-file"; path: string }[] = []
  for (const name of names) {
    const src = join(sourceDir, `${name}.formula.toml`)
    const dest = join(destination, `${name}.formula.toml`)
    const srcStat = lstatSync(src, { throwIfNoEntry: false })
    if (srcStat?.isSymbolicLink()) return fail({ kind: "source-symlink", paths: [src] })
    if (!srcStat?.isFile()) return fail({ kind: "source-missing", paths: [src] })
    const st = lstatSync(dest, { throwIfNoEntry: false })
    if (st?.isSymbolicLink()) {
      unsafe.push({ kind: "destination-symlink", path: dest })
      continue
    }
    if (st && !st.isFile()) {
      unsafe.push({ kind: "destination-not-file", path: dest })
      continue
    }
    if (st && readFileSync(src).equals(readFileSync(dest))) {
      unchanged.push(name)
      continue
    }
    if (st) divergent.push(dest)
    copies.push({ src, dest, name })
  }
  const [firstUnsafe] = unsafe
  if (firstUnsafe)
    return fail({ kind: firstUnsafe.kind, paths: unsafe.map(({ path }) => path) })
  if (divergent.length > 0 && !force) return fail({ kind: "divergent", paths: divergent })
  mkdirSync(destination, { recursive: true })
  for (const { src, dest } of copies) copyFileSync(src, dest)
  const copied = copies.map(({ name }) => name)
  const text = copied.length > 0 ? `copied ${copied.join(", ")} into ${destination}` : `every formula already in ${destination}`
  return { ok: true, text, copied, unchanged, destination }
}
