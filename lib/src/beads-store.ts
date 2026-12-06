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
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, resolve } from "node:path"

/**
 * `bd where` could not say which store applies (timeout, failure, unparseable output or no bd binary).
 * The store is unknown, so a write must be refused rather than guessed at.
 */
export class StoreUnresolvedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "StoreUnresolvedError"
  }
}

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
 * bd 1.3.1 `hasBeadsProjectFiles` (internal/beads/beads.go:683): metadata.json, config.yaml, dolt/,
 * embeddeddolt/ or a `*.db` file whose name does not contain `.backup` and is not `vc.db`.
 * Only a local check: the lock uses it to decide whether a store it already has needs locking.
 */
export function hasProjectFiles(store: string): boolean {
  if (isFile(resolve(store, "metadata.json")) || isFile(resolve(store, "config.yaml"))) return true
  if (isDir(resolve(store, "dolt")) || isDir(resolve(store, "embeddeddolt"))) return true
  try {
    return readdirSync(store).some((name) => name.endsWith(".db") && !name.includes(".backup") && name !== "vc.db")
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Asks which `.beads` applies in `cwd` under `env`: its path, or undefined when there is none. Throws {@link StoreUnresolvedError} when it cannot tell. */
export type StoreResolver = (cwd: string, env: Readonly<Record<string, string | undefined>>, selectors?: readonly string[]) => string | undefined

/** Bound on one `bd where` call (measured about 240 ms). */
const BD_WHERE_TIMEOUT_MS = 5000

/**
 * The store bd itself selects from `cwd`: `bd where --json`, which walks parent directories and follows
 * `.beads/.env` BEADS_DIR and `redirect` files. `BEADS_DIR` and `BEADS_DB` are removed from the env,
 * because the callers handle those explicit sources first and a pin would otherwise answer with itself.
 * `{"error": "no_beads_directory"}` is no store. A timeout, a non-zero exit, output that is not the
 * expected JSON, or a missing bd binary throws {@link StoreUnresolvedError}: the store is not established.
 */
export const bdWhere: StoreResolver = (cwd, env, selectors = []) => {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key !== "BEADS_DIR" && key !== "BEADS_DB") clean[key] = value
  }
  // A caller's env without PATH (a pared-down test or hook env) still finds bd the way the shell would.
  if (clean.PATH === undefined && process.env.PATH !== undefined) clean.PATH = process.env.PATH
  const result = spawnSync("bd", [...selectors, "where", "--json"], {
    cwd,
    env: clean,
    encoding: "utf8",
    timeout: BD_WHERE_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (result.error) throw new StoreUnresolvedError(`bd where could not run in ${cwd}: ${result.error.message}`)
  if (result.signal !== null) throw new StoreUnresolvedError(`bd where failed in ${cwd} (${result.signal})`)
  let parsed: unknown
  try {
    parsed = JSON.parse(String(result.stdout ?? ""))
  } catch {
    throw new StoreUnresolvedError(`bd where ${result.status === 0 ? "printed output that is not JSON" : `exited ${result.status}`} in ${cwd}`)
  }
  if (typeof parsed !== "object" || parsed === null) throw new StoreUnresolvedError(`bd where printed unexpected JSON in ${cwd}`)
  // bd 1.3.4 exits 1 with this JSON on stdout when there is no ledger; a documented answer, not a failure.
  if ((parsed as { error?: unknown }).error === "no_beads_directory") return undefined
  if (result.status !== 0) throw new StoreUnresolvedError(`bd where failed in ${cwd} (exit ${result.status})`)
  const answer = parsed as { path?: unknown; error?: unknown }
  if (typeof answer.path !== "string" || answer.path === "") {
    throw new StoreUnresolvedError(`bd where gave no store path in ${cwd}`)
  }
  return answer.path
}

let defaultResolver: StoreResolver = bdWhere
let storeResolver: StoreResolver = bdWhere

/** Test seam: replace the resolver every default-resolver lookup uses; pass nothing to restore the default. */
export function setStoreResolverForTests(resolver?: StoreResolver): void {
  storeResolver = resolver ?? defaultResolver
}

/**
 * Test seam for the test preload: the resolver a test gets when it sets none, so no test runs the real `bd`
 * (absent in CI). Tests of {@link bdWhere} itself call it directly.
 */
export function setDefaultStoreResolverForTests(resolver: StoreResolver): void {
  defaultResolver = resolver
  storeResolver = resolver
}

/**
 * The `.beads` paths the session pin checks for `cwd`, in order (the pi beads extension caches them).
 * Linked worktrees use the primary checkout's store first. Empty when Git cannot place `cwd`.
 * This is the pin policy only; which store a bd write opens is {@link strictSessionPinFor} (bd where).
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

/**
 * The database a checkout provides: the store `bd where` reports, else (bd found none) the checkout's
 * own `.beads` or the primary checkout's.
 */
export function sessionPinFor(cwd: string, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  try {
    return strictSessionPinFor(cwd, env)
  } catch (error) {
    if (error instanceof StoreUnresolvedError) return undefined
    throw error
  }
}

/** {@link sessionPinFor}, but a store bd cannot settle throws {@link StoreUnresolvedError} instead of reading as no store. */
export function strictSessionPinFor(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  resolver: StoreResolver = storeResolver,
  selectors: readonly string[] = [],
): string | undefined {
  const local = resolve(cwd, ".beads")
  const common = repoIdentity(cwd)
  if (common === undefined) return undefined
  const found = selectors.length === 0 ? resolver(cwd, env) : resolver(cwd, env, selectors)
  // bd's answer is the store a write lands in, so it is returned as given, even inside a linked
  // worktree: bd 1.3.4 picks the worktree's own `.beads` when that holds a real database.
  if (found !== undefined) return found
  // bd found nothing (`no_beads_directory`): only then fall back to the checkout's own or the primary's.
  if (common !== cwd && common.endsWith("/.git")) {
    const primaryRoot = resolve(common, "..")
    try {
      if (realpathSync(cwd) === primaryRoot && isDir(local)) return local
    } catch {
      return undefined
    }
    const primary = resolve(primaryRoot, ".beads")
    if (isDir(primary)) return primary
  }
  if (isDir(local)) return local
  return undefined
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
  walkUp: (cwd: string) => string | undefined = (dir) => sessionPinFor(dir, env),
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
