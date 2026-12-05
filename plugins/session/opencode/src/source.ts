/**
 * Where sessions come from. Every source is read-only.
 *
 * - `opencode` (default): the plugin context's `session.list`, `get` and `context`.
 *   `context()` starts at the last completed compaction, so older turns are not loaded.
 * - `api`: `opencode api get …` against the background service, paging the full
 *   message history. Opt-in, because that service is not necessarily the server
 *   running this session.
 * - `omp`: Oh My Pi JSONL transcripts (see `omp.ts`).
 */

import type { Context } from "@opencode/plugin/promise/plugin"
import { supervise } from "@srobroek/opencode-lib/subprocess"
import { isRecord, type NormalizeOptions, type Transcript, toTranscript } from "./transcript.ts"

export type SourceKind = "opencode" | "api" | "omp"

export interface Summary {
  id: string
  title?: string
  directory: string
  projectID?: string
  parentID?: string
  created: number | null
  updated: number | null
  archived: boolean
  outcome?: string
}

export type RootQuery = {
  project?: string
  directory?: string
  search?: string
  archived?: boolean
}

export interface Source {
  readonly kind: SourceKind
  /** Whether `transcript` includes turns from before the last compaction. */
  readonly complete: boolean
  /** Top-level sessions, newest first. */
  roots(query: RootQuery, signal?: AbortSignal): AsyncIterable<Summary>
  info(id: string, signal?: AbortSignal): Promise<Summary | undefined>
  transcript(id: string, options: NormalizeOptions, signal?: AbortSignal): Promise<Transcript>
}

type Loose = Record<string, unknown>

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

/** A V2 `Session.Info` (plugin or HTTP shape) as a summary. */
export function toSummary(raw: unknown): Summary | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string") return undefined
  const time = isRecord(raw.time) ? raw.time : {}
  const location = isRecord(raw.location) ? raw.location : {}
  const summary: Summary = {
    id: raw.id,
    directory: typeof location.directory === "string" ? location.directory : "",
    created: num(time.created),
    updated: num(time.updated),
    archived: time.archived !== undefined && time.archived !== null,
  }
  if (typeof raw.title === "string" && raw.title) summary.title = raw.title
  if (typeof raw.projectID === "string") summary.projectID = raw.projectID
  if (typeof raw.parentID === "string") summary.parentID = raw.parentID
  if (typeof raw.outcome === "string") summary.outcome = raw.outcome
  return summary
}

/** The list filter every source call uses: top-level only, archived excluded unless asked. */
export function listQuery(query: RootQuery, limit: number): Loose {
  const out: Loose = { parentID: null, order: "desc", limit, archived: query.archived === true }
  if (query.project !== undefined) out.project = query.project
  if (query.directory !== undefined) out.directory = query.directory
  if (query.search) out.search = query.search
  return out
}

export type SessionClient = Pick<Context["session"], "list" | "get" | "context">

/** The default source: the plugin context. Touches only `list`, `get` and `context`. */
export function ctxSource(session: SessionClient, pageSize = 50): Source {
  return {
    kind: "opencode",
    complete: false,
    async *roots(query, signal) {
      // The host's default list includes children and archived sessions; always filter.
      const seen = new Set<string>()
      let page = await session.list(listQuery(query, pageSize) as Parameters<SessionClient["list"]>[0])
      for (;;) {
        signal?.throwIfAborted()
        for (const raw of page.data) {
          const summary = toSummary(raw)
          if (summary) yield summary
        }
        const next = page.cursor?.next
        if (!next) return
        if (seen.has(next)) throw new Error(`the host returned a repeated cursor (${next}); listing stopped`)
        seen.add(next)
        page = await session.list({ cursor: next } as Parameters<SessionClient["list"]>[0])
      }
    },
    async info(id) {
      try {
        return toSummary(await session.get({ sessionID: id }))
      } catch {
        return undefined
      }
    },
    async transcript(id, options) {
      return toTranscript((await session.context({ sessionID: id })) as readonly unknown[], options)
    },
  }
}

/** Deadline for one `opencode api get` call. */
export const API_REQUEST_TIMEOUT_MS = 30_000
/** Deadline for a whole `info` or `transcript` call, which may page. */
export const API_CALL_DEADLINE_MS = 120_000

/** One clearable deadline: aborts after `ms` or when `caller` aborts. Call `clear` when the work it bounds is done. */
function deadlineScope(ms: number, caller: AbortSignal | undefined): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`the api source did not answer within ${ms} ms`)), ms)
  ;(timer as { unref?: () => void }).unref?.()
  const onCaller = () => controller.abort(caller?.reason ?? new Error("aborted"))
  if (caller?.aborted) onCaller()
  else caller?.addEventListener("abort", onCaller, { once: true })
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer)
      caller?.removeEventListener("abort", onCaller)
    },
  }
}

/** Settle with `work`, or reject when `signal` aborts, also when the runner ignores its signal. */
async function raceAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let onAbort: (() => void) | undefined
  const expired = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("aborted"))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([work, expired])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

/** Run `work` under a deadline of `ms` combined with the caller's `signal`; the deadline is cleared when the call settles. */
async function withDeadline<T>(ms: number, caller: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const scope = deadlineScope(ms, caller)
  try {
    return await raceAbort(scope.signal, work(scope.signal))
  } finally {
    scope.clear()
  }
}

/** Runs `opencode api get <path>` and returns stdout. */
export type ApiRunner = (path: string, signal?: AbortSignal) => Promise<string>

/** `args` go after `api`, for example `["--server", "http://127.0.0.1:4096"]`. */
export function spawnApiRunner(command: readonly string[] = ["opencode"], args: readonly string[] = [], timeoutMs = API_REQUEST_TIMEOUT_MS): ApiRunner {
  return async (path, signal) => {
    signal?.throwIfAborted()
    const child = Bun.spawn([...command, "api", ...args, "get", path], { stdout: "pipe", stderr: "pipe", stdin: "ignore" })
    const run = await supervise(child, { timeoutMs, ...(signal ? { signal } : {}) })
    signal?.throwIfAborted()
    if (run.kind === "timeout") throw new Error(`opencode api get ${path} did not answer within ${timeoutMs} ms`)
    if (run.kind === "incomplete")
      throw new Error(`opencode api get ${path} exited ${run.exitCode}, but a process it started kept its output open; the output is incomplete`)
    if (run.kind !== "exited") throw new Error(`opencode api get ${path} ended without reporting an exit status`)
    const { exitCode: code, stdout, stderr } = run
    if (code !== 0) throw new Error(`opencode api get ${path} exited ${code}: ${stderr.trim().slice(0, 300)}`)
    return stdout
  }
}

function queryString(params: Loose): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value === null ? "null" : String(value))}`)
  }
  return parts.join("&")
}

function unwrap(raw: unknown): unknown {
  return isRecord(raw) && "data" in raw && !("id" in raw) && !Array.isArray(raw.data) ? raw.data : raw
}

/**
 * The `api` source. Query strings go in the path: `opencode api get` ignores
 * `--param` for raw paths. The message cursor is not combined with `order`.
 */
export function apiSource(run: ApiRunner, options: { pageSize?: number; maxMessages?: number; deadlineMs?: number } = {}): Source {
  const pageSize = options.pageSize ?? 50
  const maxMessages = options.maxMessages ?? 5000
  const deadlineMs = options.deadlineMs ?? API_CALL_DEADLINE_MS
  const get = async (path: string, signal?: AbortSignal): Promise<unknown> => JSON.parse(await run(path, signal))
  return {
    kind: "api",
    complete: true,
    async *roots(query, caller) {
      const seen = new Set<string>()
      const scope = deadlineScope(deadlineMs, caller)
      try {
        const fetchPage = (path: string) => raceAbort(scope.signal, get(path, scope.signal))
        let page = unwrap(await fetchPage(`/api/session?${queryString(listQuery(query, pageSize))}`))
        for (;;) {
          scope.signal.throwIfAborted()
          const data = isRecord(page) && Array.isArray(page.data) ? page.data : []
          for (const raw of data) {
            const summary = toSummary(raw)
            if (summary) yield summary
          }
          const cursor = isRecord(page) && isRecord(page.cursor) ? page.cursor.next : undefined
          if (typeof cursor !== "string" || !cursor) return
          if (seen.has(cursor)) throw new Error(`the api source returned a repeated cursor (${cursor}); listing stopped`)
          seen.add(cursor)
          // Let timers run: a runner that answers from memory would otherwise starve the deadline.
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          page = unwrap(await fetchPage(`/api/session?${queryString({ cursor })}`))
        }
      } finally {
        scope.clear()
      }
    },
    async info(id, caller) {
      try {
        return toSummary(unwrap(await withDeadline(deadlineMs, caller, (signal) => get(`/api/session/${encodeURIComponent(id)}`, signal))))
      } catch (error) {
        if (caller?.aborted) throw error
        return undefined
      }
    },
    transcript: (id, normalize, caller) => withDeadline(deadlineMs, caller, (signal) => readTranscript(id, normalize, signal)),
  }

  async function readTranscript(id: string, normalize: NormalizeOptions, signal: AbortSignal): Promise<Transcript> {
    {
      const newestFirst: unknown[] = []
      let path = `/api/session/${encodeURIComponent(id)}/message?${queryString({ order: "desc", limit: pageSize })}`
      while (newestFirst.length < maxMessages) {
        const page = await get(path, signal)
        const data = isRecord(page) && Array.isArray(page.data) ? page.data : Array.isArray(page) ? page : []
        newestFirst.push(...data)
        const cursor = isRecord(page) && isRecord(page.cursor) ? page.cursor.next : undefined
        if (typeof cursor !== "string" || !cursor || data.length === 0) break
        path = `/api/session/${encodeURIComponent(id)}/message?${queryString({ cursor, limit: pageSize })}`
      }
      return toTranscript(newestFirst.reverse(), normalize)
    }
  }
}
