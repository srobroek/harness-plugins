/**
 * Which `.beads` a directory resolves.
 *
 * Its own module because two extensions need it and one of them is the write lock:
 * importing it from `session-beads-lifecycle` while that module imports the lock's
 * classifier formed a cycle, and under Bun the cycle left the classifier undefined at
 * call time, so four session-boundary tests hung or returned nothing. Nothing here
 * imports a sibling extension, which is what keeps that from coming back.
 */

import { spawnSync } from "node:child_process"
import { lstatSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, resolve } from "node:path"

export function configuredStore(options: Readonly<Record<string, unknown>>, projectRoot: string): string | undefined {
  if (!("store" in options)) return undefined
  const value = options.store
  const message = "Invalid beads store option: expected a path to a directory containing metadata.json or embeddeddolt/; fix or remove options.store in the project OpenCode config"
  if (typeof value !== "string" || value.trim() === "") throw new Error(message)
  try {
    const store = realpathSync(resolve(projectRoot, value))
    if (!statSync(store).isDirectory()) throw new Error(message)
    let metadata = false
    try {
      metadata = statSync(resolve(store, "metadata.json")).isFile()
    } catch {}
    if (!metadata && !isDir(resolve(store, "embeddeddolt"))) throw new Error(message)
    return store
  } catch (cause) {
    throw new Error(`${message} (configured path: ${JSON.stringify(value)})`, { cause })
  }
}

/** The git common directory for `cwd`, or unknown when Git cannot answer. */
export function repoIdentity(cwd: string): string | undefined {
  if (cwd.includes("\0")) return undefined
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
    timeout: 2000,
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (result.error || result.signal !== null) return undefined
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "")
    // A successful no-repository diagnosis remains a definite non-repository
    // answer. Any repository metadata, missing binary, timeout, or other error
    // is unknown and must not fall back to `cwd`.
    if (/not a git repository/i.test(stderr) && repositoryState(cwd) === "absent") return cwd
    return undefined
  }
  const out = String(result.stdout ?? "").trim()
  try {
    return realpathSync(isAbsolute(out) ? out : resolve(cwd, out))
  } catch {
    return undefined
  }
}

function repositoryState(cwd: string): "present" | "absent" | "unknown" {
  let current: string
  try {
    current = realpathSync(cwd)
  } catch {
    return "unknown"
  }
  for (;;) {
    try {
      lstatSync(resolve(current, ".git"))
      return "present"
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return "unknown"
    }
    const parent = dirname(current)
    if (parent === current) return "absent"
    current = parent
  }
}

/**
 * The `.beads` paths `sessionPinFor` checks for `cwd`, in order. Linked worktrees always use the
 * primary checkout's store, even when ignored state copied a local `.beads`. Empty when Git
 * cannot place `cwd`. Computing them runs Git; checking them again is a `stat` each.
 */
export function sessionPinCandidates(cwd: string): string[] {
  const local = resolve(cwd, ".beads")
  const common = repoIdentity(cwd)
  if (common === undefined) return []
  if (common !== cwd && common.endsWith("/.git")) {
    const primaryRoot = resolve(common, "..")
    try {
      if (realpathSync(cwd) === primaryRoot) return [local]
    } catch {
      return []
    }
    return [resolve(primaryRoot, ".beads"), local]
  }
  return [local]
}

/** The first of `candidates` that is a directory now. */
export function existingStore(candidates: readonly string[]): string | undefined {
  return candidates.find(isDir)
}

/** The database a checkout provides: the first of its {@link sessionPinCandidates} that exists. */
export function sessionPinFor(cwd: string): string | undefined {
  return existingStore(sessionPinCandidates(cwd))
}

/**
 * The `.beads` directory a `BEADS_DB` value names: a `.beads` directory is the store itself; any
 * other value (a database file, `.beads/dolt`, `.beads/embeddeddolt`) selects the directory that holds it.
 */
export function storeFromBeadsDb(value: string, cwd: string): string {
  const path = resolve(cwd, value)
  return basename(path) === ".beads" ? path : dirname(path)
}

/**
 * The store a bd 1.3.1 store command (`bd create`, `bd update`, `bd list`) opens from `cwd` when it
 * names none with `--db` or `-C`: `BEADS_DIR`, then the `.beads` found from `cwd` (`walkUp`), then
 * `BEADS_DB` only when none is found (cmd/bd/main.go `FindBeadsDir`, then `FindDatabasePath`).
 */
export function ambientStore(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  walkUp: (cwd: string) => string | undefined = sessionPinFor,
): string | undefined {
  const dir = env.BEADS_DIR
  if (dir !== undefined && dir !== "") return resolve(cwd, dir)
  const found = walkUp(cwd)
  if (found !== undefined) return found
  const db = env.BEADS_DB
  return db !== undefined && db !== "" ? storeFromBeadsDb(db, cwd) : undefined
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
