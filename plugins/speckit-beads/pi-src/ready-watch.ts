import { execFile } from "node:child_process"
import { isAbsolute } from "node:path"
import { promisify } from "node:util"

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

const bdEnv = () => ({ ...process.env, BD_NON_INTERACTIVE: "1", BD_NO_PAGER: "1", PAGER: "cat" })

export async function watchLedger(cwd: string, signal: AbortSignal | undefined): Promise<string> {
  const { stdout } = await exec("bd", ["where", "--json"], { ...LIMITS, cwd, signal, env: bdEnv() })
  const path = object(JSON.parse(stdout))?.path
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Beads did not report an absolute ledger path")
  return path
}

export async function scanReady(scope: WatchScope, signal: AbortSignal): Promise<string[]> {
  const { stdout } = await exec("bd", ["ready", "--parent", scope.parent, "--limit", "0", "--json"], {
    ...LIMITS,
    cwd: scope.cwd,
    env: { ...bdEnv(), BEADS_DIR: scope.ledger },
    signal,
  })
  return readyIds(JSON.parse(stdout), scope.only)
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
