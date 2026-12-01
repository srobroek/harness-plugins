/**
 * Which Beads store a child file write lands beside, as one answer the write gate can trust:
 * `found` (the store), `absent` (Git answered and there is none) or `unknown` (discovery failed).
 *
 * It picks the store `sessionPinFor` in `lib/src/beads-store.ts` picks, which is what the shell gates
 * pin, but it keeps every failure apart from absence. A Git timeout, a missing Git, a non-zero exit
 * that is not a plain "not a git repository", an exit-zero answer that is not one real directory, and
 * an unreadable `.git` or `.beads` are all `unknown`. Only `absent` lets a write skip the claim.
 */

import { type SpawnSyncReturns, spawnSync } from "node:child_process"
import { lstatSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"

export type WriteStore = { kind: "found"; store: string } | { kind: "absent" } | { kind: "unknown" }

const ABSENT: WriteStore = { kind: "absent" }
const UNKNOWN: WriteStore = { kind: "unknown" }

/** How long the one `git rev-parse` may take, as `repoIdentity` allows. */
const GIT_TIMEOUT_MS = 2_000

/** The `git rev-parse --git-common-dir` call `repoIdentity` makes, as a seam for tests. */
export type GitCommonDir = (dir: string) => Pick<SpawnSyncReturns<string>, "error" | "signal" | "status" | "stdout" | "stderr">

export const gitCommonDir: GitCommonDir = (dir) =>
  spawnSync("git", ["-C", dir, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  })

/** Whether `path` is a directory: yes, no (missing or another kind), or undefined when it cannot be read. */
function directory(path: string): boolean | undefined {
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? false : undefined
  }
}

/** Whether a `.git` entry sits in `dir` or above it: yes, no, or undefined when an entry cannot be read. */
function gitAbove(dir: string): boolean | undefined {
  let current = dir
  for (;;) {
    try {
      lstatSync(resolve(current, ".git"))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
    }
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

/** `found` for `path` when it is a directory, `absent` when it is not, `unknown` when that cannot be read. */
function storeAt(path: string): WriteStore | undefined {
  const isDir = directory(path)
  if (isDir === undefined) return UNKNOWN
  return isDir ? { kind: "found", store: path } : undefined
}

/**
 * The store beside the existing directory `dir`, chosen as `sessionPinFor` chooses it: a linked
 * worktree's primary checkout's `.beads`, else `dir`'s own `.beads`. `git` runs the one Git lookup.
 */
export function discoverWriteStore(dir: string, git: GitCommonDir = gitCommonDir): WriteStore {
  if (dir.includes("\0")) return UNKNOWN
  let real: string
  try {
    real = realpathSync(dir)
  } catch {
    return UNKNOWN
  }
  const local = resolve(dir, ".beads")
  const result = git(dir)
  if (result.error || result.signal) return UNKNOWN
  if (result.status !== 0) {
    // Only a plain "not a git repository", with no `.git` anywhere above, means no repository.
    if (!/not a git repository/i.test(String(result.stderr ?? "")) || gitAbove(real) !== false) return UNKNOWN
    return storeAt(local) ?? ABSENT
  }
  const lines = String(result.stdout ?? "").split("\n").filter((line) => line !== "")
  const out = lines[0]?.trim()
  if (lines.length !== 1 || out === undefined || out === "") return UNKNOWN
  let common: string
  try {
    common = realpathSync(isAbsolute(out) ? out : resolve(dir, out))
    if (!statSync(common).isDirectory()) return UNKNOWN
  } catch {
    return UNKNOWN
  }
  if (common !== real && common.endsWith("/.git")) {
    const primaryRoot = resolve(common, "..")
    if (real !== primaryRoot) {
      const primary = storeAt(resolve(primaryRoot, ".beads"))
      if (primary !== undefined) return primary
    }
  }
  return storeAt(local) ?? ABSENT
}
