import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"
import { pinnedEnvironment, pinVariables, withoutInheritedPin } from "@srobroek/opencode-lib/beads-pin"

const exec = promisify(execFile)
const POLL_MS = 3_000
const LIMITS = { timeout: 8_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
const BEAD_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/
const WORK_TYPES = new Set(["task", "bug", "chore"])

export type WatchScope = { cwd: string; ledger: string; parent: string; only: string[] }

export const validBeadId = (id: unknown): id is string => typeof id === "string" && BEAD_ID.test(id)

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

export function readyIds(value: unknown, only: readonly string[]): string[] {
  if (!Array.isArray(value)) throw new Error("Expected a Beads readiness list")
  const selected = new Set(only)
  const ids = new Set<string>()
  for (const item of value) {
    const row = object(item)
    if (row === undefined || !validBeadId(row.id) || typeof row.status !== "string" || typeof row.issue_type !== "string") {
      throw new Error("Invalid Beads readiness row")
    }
    const { id, status, issue_type, assignee } = row
    if (status !== "open" || !WORK_TYPES.has(issue_type) || (assignee !== undefined && assignee !== null && assignee !== "")) continue
    if (selected.size === 0 || selected.has(id)) ids.add(id)
  }
  return [...ids].sort()
}

/**
 * The store a watch reads: the checkout's own, by the same rule as the Pi Beads tool gate
 * (`pinnedEnvironment`): an inherited pin from another store is dropped first, then
 * `BEADS_DIR` the user set, else the checkout's `.beads` (the primary checkout's from a linked
 * worktree), else `BEADS_DB`. Never asks `bd where`, which follows ambient state.
 */
export async function watchLedger(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const store = pinnedEnvironment(cwd, env).BEADS_DIR
  if (store === undefined || store === "") throw new Error("No Beads ledger resolves for this checkout")
  // A relative `BEADS_DIR` means relative to `cwd`, as the resolver reads it.
  return resolve(cwd, store)
}

/** The environment of every watch read: pinned to `ledger`, with no inherited pin or `BEADS_DB` to move it. */
export function watchEnv(ledger: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...withoutInheritedPin(base),
    ...pinVariables(ledger),
    BD_NON_INTERACTIVE: "1",
    BD_NO_PAGER: "1",
    PAGER: "cat",
  }
  delete env.BEADS_DB
  return env
}

export async function scanReady(scope: WatchScope, signal: AbortSignal): Promise<string[]> {
  const { stdout } = await exec("bd", ["ready", "--parent", scope.parent, "--limit", "0", "--json"], {
    ...LIMITS,
    cwd: scope.cwd,
    env: watchEnv(scope.ledger),
    signal,
  })
  return readyIds(JSON.parse(stdout), scope.only)
}

/** Why the implement step is not ready to be watched, or `undefined` when its prerequisites and gates are closed. */
export function unmetPrerequisite(value: unknown, parent: string): string | undefined {
  const issue = Array.isArray(value) ? object(value[0]) : object(value)
  if (issue === undefined || issue.id !== parent) return `${parent} is not an implement step in this ledger`
  if (issue.status === "closed") return `${parent} is already closed`
  const dependencies = issue.dependencies
  if (dependencies !== undefined && !Array.isArray(dependencies)) return "Beads reported unreadable prerequisites"
  for (const item of dependencies ?? []) {
    const dependency = object(item)
    if (dependency === undefined || !validBeadId(dependency.id)) return "Beads reported unreadable prerequisites"
    if (dependency.dependency_type === "parent-child") continue
    if (dependency.status !== "closed") return `Prerequisite ${dependency.id} (${String(dependency.issue_type)}) is not closed`
  }
  return undefined
}

/** Read the implement step once, in the watch's ledger, and report an unmet prerequisite or gate. */
export async function verifyImplementStep(scope: WatchScope, signal: AbortSignal): Promise<string | undefined> {
  const { stdout } = await exec("bd", ["show", scope.parent, "--json"], { ...LIMITS, cwd: scope.cwd, env: watchEnv(scope.ledger), signal })
  return unmetPrerequisite(JSON.parse(stdout), scope.parent)
}

type Defer = (callback: () => Promise<void>) => () => void
const defer: Defer = (callback) => {
  const timer = setTimeout(callback, POLL_MS)
  timer.unref()
  return () => clearTimeout(timer)
}

export type ReadyWatchOptions = {
  scan?: typeof scanReady
  defer?: Defer
  onReady(ids: string[]): void
  /** After every successful scan, with all ready IDs: the only time readiness is known. */
  onScan?(ids: string[]): void
  onUnavailable(): void
}

export function createReadyWatch(scope: WatchScope, options: ReadyWatchOptions) {
  const abort = new AbortController()
  const scan = options.scan ?? scanReady
  const later = options.defer ?? defer
  let previous = new Set<string>()
  let available = false
  let warned = false
  let inFlight: Promise<void> | undefined
  let cancelTimer: (() => void) | undefined
  let initial: Promise<void> | undefined

  function poll(announce: boolean): Promise<void> {
    if (abort.signal.aborted) return Promise.resolve()
    if (inFlight !== undefined) return inFlight
    inFlight = Promise.resolve().then(async () => {
      try {
        const ids = await scan(scope, abort.signal)
        if (abort.signal.aborted) return
        const added = ids.filter((id) => !previous.has(id))
        previous = new Set(ids)
        available = true
        warned = false
        if (announce && added.length > 0) options.onReady(added)
        options.onScan?.(ids)
      } catch {
        if (abort.signal.aborted) return
        available = false
        if (!warned) options.onUnavailable()
        warned = true
      } finally {
        inFlight = undefined
        if (!abort.signal.aborted) cancelTimer = later(() => poll(true))
      }
    })
    return inFlight
  }

  return {
    start: () => (initial ??= poll(false)),
    snapshot: () => ({ ready: available ? [...previous] : [], available }),
    stop() {
      abort.abort()
      cancelTimer?.()
    },
  }
}
