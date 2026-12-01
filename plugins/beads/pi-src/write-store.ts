/**
 * Which Beads store a child file write lands beside, as one answer the write gate can trust:
 * `found` (the store), `absent` (Git answered and there is none) or `unknown` (discovery failed).
 *
 * It picks the store `sessionPinFor` in `lib/src/beads-store.ts` picks, which is what the shell gates
 * pin, but it keeps every failure apart from absence. A Git timeout, a missing Git, a non-zero exit
 * that is not a plain "not a git repository", an exit-zero answer that is not one real directory, an
 * answer the checkout's nearest `.git` metadata does not name (or a `.git` that is a link, special or
 * malformed), and an unreadable `.git` or `.beads` are all `unknown`. Only `absent` lets a write skip
 * the claim.
 */

import { type SpawnSyncReturns, spawnSync } from "node:child_process"
import { lstatSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"
import { POINTER_LIMIT, pointerPath, readBounded } from "./retired-stores.ts"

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

/** The nearest `.git` entry in `dir` or above it, "none" when there is none, or undefined when an entry cannot be read. */
function nearestGit(dir: string): string | "none" | undefined {
  let current = dir
  for (;;) {
    const entry = resolve(current, ".git")
    try {
      lstatSync(entry)
      return entry
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
    }
    const parent = dirname(current)
    if (parent === current) return "none"
    current = parent
  }
}

/**
 * The Git common directory the `.git` entry at `entry` names, read from the checkout's own metadata:
 * a `.git` directory is itself the common directory; a `.git` file names its admin directory in one
 * bounded `gitdir:` line, and that directory's `commondir` file, when present, names the common directory.
 * Both pointers are read as `readBounded` reads. A symbolic link, a special or malformed pointer, or an
 * unreadable entry gives undefined.
 */
function metadataCommonDir(entry: string): string | undefined {
  try {
    const stat = lstatSync(entry)
    if (stat.isDirectory()) return realpathSync(entry)
    if (!stat.isFile()) return undefined
  } catch {
    return undefined
  }
  const pointer = pointerPath(readBounded(entry, POINTER_LIMIT), "gitdir: ")
  if (pointer === undefined) return undefined
  try {
    const admin = realpathSync(resolve(dirname(entry), pointer))
    const commondirFile = resolve(admin, "commondir")
    let present = true
    try {
      lstatSync(commondirFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
      present = false
    }
    if (!present) return admin
    const common = pointerPath(readBounded(commondirFile, POINTER_LIMIT), "")
    return common === undefined ? undefined : realpathSync(resolve(admin, common))
  } catch {
    return undefined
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
    if (!/not a git repository/i.test(String(result.stderr ?? "")) || nearestGit(real) !== "none") return UNKNOWN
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
  // Git's answer counts only when the checkout's own `.git` metadata names the same common directory.
  const entry = nearestGit(real)
  if (entry === undefined || entry === "none" || metadataCommonDir(entry) !== common) return UNKNOWN
  if (common !== real && common.endsWith("/.git")) {
    const primaryRoot = resolve(common, "..")
    if (real !== primaryRoot) {
      const primary = storeAt(resolve(primaryRoot, ".beads"))
      if (primary !== undefined) return primary
    }
  }
  return storeAt(local) ?? ABSENT
}
