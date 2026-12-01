/**
 * The operator's opt-out from the pi child write-claim gate for a retired Beads store, and the guard
 * that keeps a child's file tools from granting that opt-out to itself.
 *
 * A retired store takes no claims, so a child asked to edit a file beside it can never pass the
 * write-claim gate. The operator lists the store in pi's user settings,
 * `{ "beads": { "retiredStores": [{ "repository": "<repo>/.git", "store": "<repo>/.beads" }] } }`.
 * A child write skips the claim lookup only when the listed pair matches the write's own Git
 * binding and the store still holds a regular `RETIRED` marker. Only that settings entry authorizes
 * the opt-out. A committed or newly created marker without it, a
 * project `.pi/settings.json`, an ambient Git selector, or a Git binding the checkout does not own
 * all leave the claim gate in place.
 *
 * This is a guardrail for pi's file tools, not a boundary against the user's own account. A child
 * runs as the same user. Its `bash` can write files without a claim and can edit settings, and
 * Pi does not sandbox it.
 */

import { spawnSync } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { hardenedGitEnv, SAFE_GIT_ARGS } from "@srobroek/opencode-lib/safe-git"
import { type WorkRefusal, WRITE_CLAIM_GATE } from "../shared/claim-gate.ts"

/** One retired store: the Git common directory it belongs to and the `.beads` beside it. */
export type RetiredStore = { repository: string; store: string }

/** The largest `RETIRED` marker accepted; a larger one is malformed. */
export const MARKER_LIMIT = 4096

/** How long the one Git lookup of a retired write's binding may take. */
const GIT_TIMEOUT_MS = 2_000

/** Ambient variables that pick a repository other than the one a directory sits in. */
const GIT_SELECTORS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
] as const

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** `fn()`, or undefined when it throws: every caller treats a file-system error as "no answer". */
function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** `path` when it is absolute and already its own real path; undefined when it is not, or does not exist. */
function canonical(path: unknown): string | undefined {
  if (typeof path !== "string" || !isAbsolute(path)) return undefined
  try {
    return realpathSync(path) === path ? path : undefined
  } catch {
    return undefined
  }
}

/**
 * The `retiredStores` option's usable entries and a warning for each one it drops. An entry needs an
 * absolute, canonical `repository` that is a primary checkout's `.git` and a `store` that is exactly the
 * `.beads` beside it. A malformed entry is dropped, which keeps the claim gate on for that store.
 */
export function readRetiredStores(options: Readonly<Record<string, unknown>> | undefined): { stores: RetiredStore[]; warnings: string[] } {
  const raw = options?.retiredStores
  if (raw === undefined) return { stores: [], warnings: [] }
  if (!Array.isArray(raw)) return { stores: [], warnings: ["beads: retiredStores is not a list; every store still needs a claim"] }
  const stores: RetiredStore[] = []
  const warnings: string[] = []
  raw.forEach((entry, index) => {
    const repository = isObject(entry) ? canonical(entry.repository) : undefined
    const store = isObject(entry) ? canonical(entry.store) : undefined
    if (repository === undefined || store === undefined || basename(repository) !== ".git" || store !== join(dirname(repository), ".beads")) {
      warnings.push(
        `beads: retiredStores[${index}] needs an absolute real "repository" (<repo>/.git) and "store" (<repo>/.beads); that store still needs a claim`,
      )
      return
    }
    stores.push({ repository, store })
  })
  return { stores, warnings }
}

/** A small regular file read whole from one descriptor, with the identity of the file it read. */
export type BoundedFile = { bytes: Buffer; dev: number; ino: number }

/**
 * `path` read from one descriptor opened without following a symbolic link and without blocking: at
 * most `limit` bytes, no NUL byte, and only from a regular file. A missing, symlinked, special (FIFO,
 * device, socket or directory), oversized, binary or unreadable file gives undefined, without waiting
 * for a writer.
 */
export function readBounded(path: string, limit: number): BoundedFile | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit) return undefined
    const bytes = Buffer.alloc(limit + 1)
    let length = 0
    for (;;) {
      const read = readSync(fd, bytes, length, bytes.length - length, null)
      if (read === 0) break
      length += read
      if (length > limit) return undefined
    }
    const content = bytes.subarray(0, length)
    return content.includes(0) ? undefined : { bytes: content, dev: stat.dev, ino: stat.ino }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Whether `<store>/RETIRED` is a regular file of at most {@link MARKER_LIMIT} bytes with no NUL byte,
 * read as {@link readBounded} reads. An empty or executable marker counts.
 */
export function retiredMarkerPresent(store: string): boolean {
  return readBounded(join(store, "RETIRED"), MARKER_LIMIT) !== undefined
}

/** The largest `.git` file or worktree `gitdir` back-pointer accepted. */
export const POINTER_LIMIT = 4096

/** The Git common directory and work tree root `dir` belongs to, from one hardened `git rev-parse`. */
export type GitBinding = { common: string; toplevel: string }

/**
 * `dir`'s Git binding with the hardening `safe-git` applies and no inherited repository selector.
 * Undefined when Git cannot answer within its timeout or prints something other than two absolute paths.
 */
export function gitBinding(dir: string, env: Readonly<Record<string, string | undefined>>): GitBinding | undefined {
  if (dir.includes("\0")) return undefined
  const result = spawnSync("git", [...SAFE_GIT_ARGS, "-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], {
    encoding: "utf8",
    env: hardenedGitEnv(env),
    stdio: ["ignore", "pipe", "ignore"],
    timeout: GIT_TIMEOUT_MS,
  })
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return undefined
  const lines = result.stdout.split("\n").filter((line) => line !== "")
  if (lines.length !== 2 || !lines.every((line) => isAbsolute(line))) return undefined
  try {
    return { common: realpathSync(lines[0] as string), toplevel: realpathSync(lines[1] as string) }
  } catch {
    return undefined
  }
}

/** The one path a pointer file holds, `<prefix><path>` and an optional newline; undefined for any other shape. */
export function pointerPath(file: BoundedFile | undefined, prefix: string): string | undefined {
  if (file === undefined) return undefined
  const text = file.bytes.toString("utf8")
  const match = /^([^\n\r]*)\n?$/.exec(text)
  const line = match?.[1]
  if (line === undefined || !line.startsWith(prefix) || line.length === prefix.length) return undefined
  return line.slice(prefix.length)
}

/**
 * Whether `toplevel` is a work tree Git itself registered for `common`: the primary checkout beside it,
 * or a linked worktree whose `.git` file names `<common>/worktrees/<id>` and whose `gitdir` there names
 * that same `.git` file back (by device and inode). Both pointers are read as {@link readBounded} reads,
 * so a `.git` symlink, a symlinked, special, oversized or malformed pointer, or a gitfile planted in
 * another checkout owns no binding.
 */
export function ownsBinding({ common, toplevel }: GitBinding): boolean {
  if (basename(common) === ".git" && dirname(common) === toplevel) return true
  const dotGit = readBounded(join(toplevel, ".git"), POINTER_LIMIT)
  const pointer = pointerPath(dotGit, "gitdir: ")
  if (dotGit === undefined || pointer === undefined) return false
  const admin = attempt(() => realpathSync(resolve(toplevel, pointer)))
  if (admin === undefined || dirname(admin) !== join(common, "worktrees")) return false
  const back = pointerPath(readBounded(join(admin, "gitdir"), POINTER_LIMIT), "")
  if (back === undefined) return false
  const named = attempt(() => lstatSync(resolve(admin, back)))
  return named?.isFile() === true && named.dev === dotGit.dev && named.ino === dotGit.ino
}

/** Whether `env` names a repository, work tree or index of its own, which makes any binding ambiguous. */
export function hasGitSelector(env: Readonly<Record<string, string | undefined>>): boolean {
  return GIT_SELECTORS.some((name) => env[name] !== undefined && env[name] !== "")
}

/**
 * Whether the file pi would open at `target` is the file at that path and nowhere else: it is missing
 * (a write creates it in place) or a regular file with one link. A symbolic link (dangling or not), a
 * hard link shared with another path, or anything else may land in another checkout, so it is not.
 */
export function unredirectedTarget(target: string): boolean {
  try {
    const stat = lstatSync(target)
    return stat.isFile() && stat.nlink === 1
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

/** Where a write lands: the directory it resolves to, and the stores the literal and the real directory pin. */
export type RetiredWrite = {
  /** The absolute file pi opens. */
  target: string
  /** The store the literal directory pins, which the claim gate would ask about. */
  store: string
  /** The real path of the target's deepest existing directory, undefined when it cannot be read. */
  realDir: string | undefined
  /** The store the real directory pins. */
  realStore: string | undefined
}

/**
 * The listed entry that frees a write from the claim lookup, or undefined. Every one of these must hold:
 * the literal and the real directory pin the same real, unredirected store, which is the entry's `store`;
 * the target is not a link (see {@link unredirectedTarget}); the real directory's hardened Git binding is
 * the entry's `repository` in a work tree Git registered for it; no ambient selector is set; and the
 * marker is present. `binding` runs the Git lookup only after the cheap checks pass.
 */
export function retiredEntry(
  stores: readonly RetiredStore[],
  write: RetiredWrite,
  env: Readonly<Record<string, string | undefined>>,
  binding: (realDir: string) => GitBinding | undefined,
): RetiredStore | undefined {
  if (stores.length === 0 || hasGitSelector(env)) return undefined
  const { store, realDir, realStore, target } = write
  if (realDir === undefined || realStore === undefined) return undefined
  let real: string
  try {
    if (!lstatSync(store).isDirectory()) return undefined
    real = realpathSync(store)
    if (realpathSync(realStore) !== real) return undefined
  } catch {
    return undefined
  }
  const entry = stores.find((candidate) => candidate.store === real)
  if (entry === undefined || !unredirectedTarget(target)) return undefined
  // A `redirect` file sends bd to another store, so this one's retirement says nothing about it.
  if (attempt(() => lstatSync(join(real, "redirect"))) !== undefined) return undefined
  if (!retiredMarkerPresent(real)) return undefined
  const found = binding(realDir)
  if (found === undefined || found.common !== entry.repository || !ownsBinding(found)) return undefined
  return entry
}

/** `path` split at its deepest existing ancestor: that ancestor's real path and the missing names below it. */
function splitMissing(path: string): { ancestor: string; rest: string[] } {
  const rest: string[] = []
  let current = resolve(path)
  for (;;) {
    const real = attempt(() => realpathSync(current))
    if (real !== undefined) return { ancestor: real, rest }
    const parent = dirname(current)
    if (parent === current) return { ancestor: current, rest }
    rest.unshift(basename(current))
    current = parent
  }
}

/** `path` with a dangling final symbolic link followed to the path a write through it creates. */
function followDangling(path: string): string {
  let current = resolve(path)
  for (let hop = 0; hop < 40; hop += 1) {
    const link = attempt(() => readlinkSync(current))
    if (link === undefined) return current
    current = resolve(dirname(current), link)
  }
  return current
}

/**
 * A missing name as the guard compares it: Unicode-normalized and case-folded on every platform. The
 * file system that will hold the name is not probed, so the guard treats it as one that ignores case
 * and normalization, which refuses more spellings rather than fewer.
 */
function nameKey(name: string): string {
  return name.normalize("NFD").toLowerCase()
}

/**
 * Whether a file-tool write to `target` would change the settings file at `settings`. When both exist, they
 * are the same file by device and inode (a symbolic or hard link, or another spelling the file system maps
 * to it), so a distinct file with another spelling is allowed. When the settings file is missing, the
 * target would create it: after a dangling final link is followed, both split at the same existing
 * directory and their missing names match without case or Unicode normalization (see {@link nameKey}).
 */
export function targetsSettings(target: string, settings: string): boolean {
  const settingsStat = attempt(() => statSync(settings))
  let targetStat: ReturnType<typeof statSync> | undefined
  try {
    targetStat = statSync(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // A target the guard cannot look up could be the settings file; only a missing one is known not to be.
    if (code !== "ENOENT" && code !== "ENOTDIR") return true
  }
  if (settingsStat !== undefined) return targetStat !== undefined && targetStat.dev === settingsStat.dev && targetStat.ino === settingsStat.ino
  if (targetStat !== undefined) return false
  const a = splitMissing(followDangling(target))
  const b = splitMissing(followDangling(settings))
  if (a.rest.length !== b.rest.length) return false
  const ancestorA = attempt(() => statSync(a.ancestor))
  const ancestorB = attempt(() => statSync(b.ancestor))
  if (ancestorA === undefined || ancestorB === undefined || ancestorA.dev !== ancestorB.dev || ancestorA.ino !== ancestorB.ino) return false
  return a.rest.every((name, index) => nameKey(name) === nameKey(b.rest[index] as string))
}

/**
 * The file a write to `target` really changes, or undefined when that is uncertain.
 *
 * An existing file is named by the operating system's `realpath`, which resolves every link, relative
 * ones against their physical directory. A missing file is named by its deepest existing ancestor's real
 * path plus the missing names. A dangling link (on the file or on an ancestor), a link loop, an ancestor
 * that is not a directory, or a lookup error other than not found gives undefined, so the caller
 * refuses the write rather than guess where it lands.
 */
export function writeDestination(target: string): string | undefined {
  const path = resolve(target)
  try {
    return realpathSync.native(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
  }
  const rest: string[] = []
  let current = path
  for (;;) {
    let exists = true
    try {
      lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
      exists = false
    }
    if (exists) {
      // It exists, yet the path through it did not resolve: a dangling link, here or above.
      if (rest.length === 0) return undefined
      const real = attempt(() => realpathSync.native(current))
      return real !== undefined && attempt(() => statSync(real).isDirectory()) === true ? join(real, ...rest) : undefined
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    rest.unshift(basename(current))
    current = parent
  }
}

/** The refusal for a child's file write in a directory whose Git repository, and so its store, cannot be read. */
export function unknownStoreRefusal(path: string, dir: string): WorkRefusal {
  return {
    gate: WRITE_CLAIM_GATE,
    cause: `whether ${path} sits beside a Beads store could not be told: Git cannot read the repository at ${dir}`,
    resolution: "repair the checkout's .git, or write somewhere Git can read",
  }
}

/** The refusal for a child's file write whose destination cannot be told for certain. */
export function unresolvedDestinationRefusal(path: string): WorkRefusal {
  return {
    gate: WRITE_CLAIM_GATE,
    cause: `where a write to ${path} lands could not be resolved (a link loop, a dangling link or an unreadable directory on the way)`,
    resolution: "write to the file's real path",
  }
}

/** The refusal for a child's file write whose path pi's resolver cannot place. */
export function unplacedPathRefusal(path: string): WorkRefusal {
  return {
    gate: WRITE_CLAIM_GATE,
    cause: `pi cannot resolve ${JSON.stringify(path)} to a local file, so the write was refused`,
    resolution: "give a local path, or a file:// URL without a host",
  }
}

/** The refusal for a child's file write to the user settings file. */
export function settingsWriteRefusal(path: string, settings: string): WorkRefusal {
  return {
    gate: WRITE_CLAIM_GATE,
    cause: `a subagent may not change ${path}: it is pi's user settings file (${settings}), which holds the beads retiredStores opt-out`,
    resolution: "ask the user to edit pi's user settings; the beads plugin refuses this edit from a subagent's file tools",
  }
}
