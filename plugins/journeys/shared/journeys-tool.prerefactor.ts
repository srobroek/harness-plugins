/**
 * TEST-ONLY ORACLE. Pins the behaviour of plugins/journeys/shared/journeys-tool.ts (installFormulas) from before the shared-installer refactor
 * (commit 4090667b^), copied verbatim apart from the renames noted below. The differential tests
 * run it beside the current code over a grid of filesystem states. Nothing in a bundle imports
 * this file; do not edit it to follow the current code, since its job is to stay the old behaviour.
 */

import { copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs"
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path"
import { FORMULAS_DIR, formulaSources, managedRoot, REQUIRED_FORMULAS } from "./journeys-tool.ts"

/** Refuse symlinks below a resolved managed root and reject paths outside it. */
function safePath(path: string, base: string): void {
  const absolute = resolve(isAbsolute(path) ? path : join(base, path))
  const inside = relative(base, absolute)
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    throw new Error(`outside the managed root: ${absolute}`)
  let current = base
  if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`unsafe symlink: ${current}`)
  for (const part of inside.split(sep === "\\" ? /[\\/]/ : "/").filter(Boolean)) {
    current = join(current, part)
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`unsafe symlink: ${current}`)
  }
}

type InstallResultBefore = { ok: boolean; text: string; copied?: number; unchanged?: number }

export function installFormulasBefore(
  rawRepoRoot: string,
  force: boolean,
  base: string,
  rawSourcesDir = FORMULAS_DIR,
): InstallResultBefore {
  const repoRoot = managedRoot(rawRepoRoot, base)
  const sourcesDir = managedRoot(rawSourcesDir, base)
  if (repoRoot === null) return { ok: false, text: `ERROR not a Beads workspace: ${rawRepoRoot}` }
  if (sourcesDir === null) return { ok: false, text: `ERROR no formula sources: ${rawSourcesDir}` }
  try {
    safePath(repoRoot, repoRoot)
    safePath(sourcesDir, sourcesDir)
    safePath(join(repoRoot, ".beads", "formulas"), repoRoot)
  } catch (error) {
    return { ok: false, text: `ERROR ${error instanceof Error ? error.message : String(error)}` }
  }
  const beadsDir = join(repoRoot, ".beads")
  if (!lstatSync(beadsDir, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, text: `ERROR not a Beads workspace: ${repoRoot}` }
  const destinationDir = join(beadsDir, "formulas")
  const destinationStat = lstatSync(destinationDir, { throwIfNoEntry: false })
  if (destinationStat && (destinationStat.isSymbolicLink() || !destinationStat.isDirectory()))
    return { ok: false, text: `ERROR unsafe formula destination: ${destinationDir}` }
  for (const name of REQUIRED_FORMULAS) {
    const source = join(sourcesDir, `${name}.formula.toml`)
    const st = lstatSync(source, { throwIfNoEntry: false })
    if (!st?.isFile() || st.isSymbolicLink()) return { ok: false, text: `ERROR required formula missing or unsafe: ${source}` }
  }
  const sources = formulaSources(sourcesDir)
  const unchanged = new Set<string>()
  const unsafe: string[] = []
  const conflicts: string[] = []
  for (const source of sources) {
    const sourceStat = lstatSync(source)
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) return { ok: false, text: `ERROR unsafe formula source: ${source}` }
    const destination = join(destinationDir, basename(source))
    const st = lstatSync(destination, { throwIfNoEntry: false })
    if (!st) continue
    if (st.isSymbolicLink() || !st.isFile()) unsafe.push(destination)
    else if (readFileSync(destination).equals(readFileSync(source))) unchanged.add(source)
    else conflicts.push(destination)
  }
  if (unsafe.length) return { ok: false, text: `ERROR unsafe formula destinations: ${unsafe.join(", ")}` }
  if (conflicts.length && !force) return { ok: false, text: `ERROR refusing to overwrite divergent formula files: ${conflicts.join(", ")}` }
  mkdirSync(destinationDir, { recursive: true })
  let copied = 0
  for (const source of sources) {
    if (unchanged.has(source)) continue
    copyFileSync(source, join(destinationDir, basename(source)))
    copied += 1
  }
  return { ok: true, text: `formulas: ${copied} copied, ${unchanged.size} unchanged`, copied, unchanged: unchanged.size }
}
