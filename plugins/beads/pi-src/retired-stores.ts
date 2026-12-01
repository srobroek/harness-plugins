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
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs"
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

/**
 * Whether `<store>/RETIRED` is a regular file, read from one descriptor opened without following a
 * symbolic link: at most {@link MARKER_LIMIT} bytes and no NUL byte. An empty or executable marker
 * counts. A missing, symlinked, special, oversized, binary or unreadable marker does not.
 */
export function retiredMarkerPresent(store: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(join(store, "RETIRED"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MARKER_LIMIT) return false
    const buffer = Buffer.alloc(MARKER_LIMIT + 1)
    let length = 0
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
      if (length > MARKER_LIMIT) return false
    }
    return !buffer.subarray(0, length).includes(0)
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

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

/**
 * Whether `toplevel` is a work tree Git itself registered for `common`: the primary checkout beside it,
 * or a linked worktree whose `.git` file names `<common>/worktrees/<id>` and whose entry there names that
 * `.git` file back. A `.git` symlink, or a gitfile planted in another checkout, owns no binding.
 */
export function ownsBinding({ common, toplevel }: GitBinding): boolean {
  if (basename(common) === ".git" && dirname(common) === toplevel) return true
  try {
    const dotGit = join(toplevel, ".git")
    if (!lstatSync(dotGit).isFile()) return false
    const pointer = /^gitdir: (.+)\n?$/.exec(readFileSync(dotGit, "utf8"))?.[1]
    if (pointer === undefined) return false
    const admin = realpathSync(resolve(toplevel, pointer))
    if (dirname(admin) !== join(common, "worktrees")) return false
    const back = readFileSync(join(admin, "gitdir"), "utf8").trim()
    return realpathSync(resolve(admin, back)) === realpathSync(dotGit)
  } catch {
    return false
  }
}

/** Whether `env` names a repository, work tree or index of its own, which makes any binding ambiguous. */
export function hasGitSelector(env: Readonly<Record<string, string | undefined>>): boolean {
  return GIT_SELECTORS.some((name) => env[name] !== undefined && env[name] !== "")
}

/**
 * The listed entry for `store` when it is free of claims for a write in `dir`: the store is a real,
 * unredirected directory that is the entry's `store`, `dir`'s own hardened Git binding is the entry's
 * `repository` in a work tree Git registered for it, no ambient selector is set, and the marker is present.
 * `binding` runs the Git lookup only after the cheap checks pass.
 */
export function retiredEntry(
  stores: readonly RetiredStore[],
  store: string,
  env: Readonly<Record<string, string | undefined>>,
  binding: () => GitBinding | undefined,
): RetiredStore | undefined {
  if (stores.length === 0 || hasGitSelector(env)) return undefined
  let real: string
  try {
    if (!lstatSync(store).isDirectory()) return undefined
    real = realpathSync(store)
  } catch {
    return undefined
  }
  const entry = stores.find((candidate) => candidate.store === real)
  if (entry === undefined) return undefined
  // A `redirect` file sends bd to another store, so this one's retirement says nothing about it.
  if (attempt(() => lstatSync(join(real, "redirect"))) !== undefined) return undefined
  if (!retiredMarkerPresent(real)) return undefined
  const found = binding()
  if (found === undefined || found.common !== entry.repository || !ownsBinding(found)) return undefined
  return entry
}

/**
 * `path` with every symbolic link resolved, as far as the file system allows: an existing file by its
 * real path, a dangling link by its target, and a missing file by its deepest existing ancestor's real
 * path plus the rest. `pi`'s `write` creates missing parent directories, so a missing path still names
 * the file a write would create.
 */
function resolvedTarget(path: string): string {
  let current = resolve(path)
  for (let hop = 0; hop < 40; hop += 1) {
    const real = attempt(() => realpathSync(current))
    if (real !== undefined) return real
    const link = attempt(() => readlinkSync(current))
    if (link === undefined) break
    current = resolve(dirname(current), link)
  }
  const rest: string[] = []
  let ancestor = current
  for (;;) {
    const parent = dirname(ancestor)
    rest.unshift(basename(ancestor))
    if (parent === ancestor) return current
    ancestor = parent
    const real = attempt(() => realpathSync(ancestor))
    if (real !== undefined) return join(real, ...rest)
  }
}

/**
 * Whether a file-tool write to `target` would change the settings file at `settings`: the same file by
 * device and inode (a hard or symbolic link to it), or the same resolved path, with the file name
 * compared without case because pi's default file systems on macOS and Windows ignore it.
 */
export function targetsSettings(target: string, settings: string): boolean {
  const a = resolvedTarget(target)
  const b = resolvedTarget(settings)
  const sa = attempt(() => statSync(a))
  const sb = attempt(() => statSync(b))
  if (sa !== undefined && sb !== undefined && sa.dev === sb.dev && sa.ino === sb.ino) return true
  return dirname(a) === dirname(b) && basename(a).toLowerCase() === basename(b).toLowerCase()
}

/** The refusal for a child's file write to the user settings file. */
export function settingsWriteRefusal(path: string, settings: string): WorkRefusal {
  return {
    gate: WRITE_CLAIM_GATE,
    cause: `a subagent may not change ${path}: it is pi's user settings file (${settings}), which holds the beads retiredStores opt-out`,
    resolution: "ask the user to edit pi's user settings; the beads plugin refuses this edit from a subagent's file tools",
  }
}
