/**
 * TEST-ONLY ORACLE. Pins the behaviour of plugins/speckit-beads/opencode/src/setup.ts (installFormulas) from before the shared-installer refactor
 * (commit 4090667b^), copied verbatim apart from the renames noted below. The differential tests
 * run it beside the current code over a grid of filesystem states. Nothing in a bundle imports
 * this file; do not edit it to follow the current code, since its job is to stay the old behaviour.
 */

import { copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { FORMULAS } from "./setup.ts"

/**
 * Refuse a symlink below `base`. Only the components under `base` are checked: they are repo
 * content (or a shipped formula file) that could redirect a read or write. `base` itself and
 * everything above it is the user's filesystem (macOS `/var`, `~/dev` -> a volume), so a
 * symlinked repo root is accepted: the user chose that path and repo content cannot swap it.
 */
function safePath(path: string, base: string): void {
  const root = resolve(base)
  const rel = relative(root, resolve(path))
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path escapes ${root}: ${path}`)
  let current = root
  for (const part of rel.split(sep === "\\" ? /[\\/]/ : "/").filter(Boolean)) {
    current = join(current, part)
    const st = lstatSync(current, { throwIfNoEntry: false })
    if (st?.isSymbolicLink()) throw new Error(`unsafe symlink: ${current}`)
  }
}

export function installFormulasBefore(repo: string, srcDir: string): string[] {
  const destDir = join(repo, ".beads", "formulas")
  safePath(destDir, repo)
  const copies: { src: string; dest: string; name: string }[] = []
  for (const name of FORMULAS) {
    const src = join(srcDir, `${name}.formula.toml`)
    const dest = join(destDir, `${name}.formula.toml`)
    safePath(src, srcDir)
    safePath(dest, repo)
    if (!lstatSync(src, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`required formula missing or unsafe: ${src}`)
    }
    const st = lstatSync(dest, { throwIfNoEntry: false })
    if (st && (!st.isFile() || !readFileSync(src).equals(readFileSync(dest)))) {
      throw new Error(`refusing divergent formula destination: ${dest}`)
    }
    if (!st) copies.push({ src, dest, name })
  }
  mkdirSync(destDir, { recursive: true })
  for (const { src, dest } of copies) copyFileSync(src, dest)
  return copies.map(({ name }) => `copied ${name}`)
}

