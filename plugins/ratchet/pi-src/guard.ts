/**
 * The write guard for run data (spec: Workspace and git). A run's durable data lives in
 * `<git-common-dir>/ratchet/<run>/`. The agent's write and edit tools must not touch it, and its bash
 * commands must not name it. Approval authority stays in memory; this guard is defence in depth.
 * It has no pi imports.
 */

import { realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

/** The real path of `path`, resolving the deepest ancestor that exists, so a new file below a symlink is caught. */
export function realPathDeep(path: string): string {
  let rest = ""
  let cur = resolve(path)
  for (;;) {
    try {
      return join(realpathSync(cur), rest)
    } catch {
      const up = dirname(cur)
      if (up === cur) return resolve(path)
      rest = join(cur.slice(up.length + 1), rest)
      cur = up
    }
  }
}

/** Whether `path` is `dir` or below it, both by real path. */
export function isUnder(dir: string, path: string): boolean {
  const rel = relative(realPathDeep(dir), realPathDeep(path))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** Whether a write to `path` (relative to `cwd`) lands in the ratchet directory `root`. */
export const writeBlocked = (root: string, cwd: string, path: string): boolean => isUnder(root, resolve(cwd, path))

/** Whether a shell command names the ratchet directory, by its path, its real path or as `.git/ratchet`. */
export function commandBlocked(root: string, command: string): boolean {
  return command.includes(root) || command.includes(realPathDeep(root)) || /\.git\/ratchet(\/|\b)/.test(command)
}
