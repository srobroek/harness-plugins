/**
 * Cleanup that did not finish inside `delivery_land` is retried by delivery itself, for
 * worktrees nothing else owns.
 *
 * With an active Beads ledger the beads close only after the land, so inline cleanup is
 * always skipped there; relying on the agent to call `delivery_cleanup` afterwards is the
 * original leak. A receipt whose worktree is still there is pending. Delivery retries it
 * when a session finishes a turn (`session.execution.*`, `session.idle`, and the
 * `experimental.idle` hook), with the same proofs `delivery_cleanup` applies, and nudges the
 * session that landed it once while its beads are still open.
 *
 * One remover per worktree. A lane's worktree is owned by `subagent-worktree`, which writes a
 * claim file under the git common directory. While a claim exists (or cannot be read) delivery
 * never removes the worktree: it records the landing, and any denial, in a landing record on
 * disk next to the claim, and the owner reads that record before it acts. For a worktree no one
 * claims, ownership (the claim file and every page of the sessions in the directory) is checked
 * again immediately before the removal, after all proofs.
 *
 * A landing in another repository (`delivery_land` with `repo` and a clone) is coordinated in that
 * repository: its landing record, claims, holds, denials and removal lock are the ones under its own
 * git common directory, its sessions are listed for every project, and its worktree is removed
 * through OpenCode's registry only once the sessions there name exactly one project. The session's
 * repository remembers the clone (`clone-registry.ts`), so the retry finds the receipt there.
 *
 * `pendingCleanupAction` is the pure decision; `createPendingCleanup` gathers the facts and
 * carries it out.
 */

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync } from "node:fs"
import { hostname } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"
import { type EventWatchDeps, watchEvents } from "@srobroek/opencode-lib/event-watch"
import { type LeaseOptions, withLease } from "@srobroek/opencode-lib/lease-lock"
import {
  clearReport,
  type JobLookup,
  type ReportClock,
  type ReportJob,
  readStored,
  removeReport,
  reportBlock,
  reportFile,
  reportsBlockRemoval,
  reportsWritable,
  runningLeaseFile,
  type StoredReport,
  writeReport,
} from "@srobroek/opencode-lib/running-reports"
import { canonicalCheckout } from "@srobroek/opencode-lib/session-eviction"
import { isSessionNotFound } from "@srobroek/opencode-lib/session-lanes"
import { processAlive } from "@srobroek/opencode-lib/subprocess"
import { isShellTool } from "@srobroek/opencode-lib/tool-targets"
import {
  canonicalDirectory,
  type LandingRecord,
  landingsFor,
  listLandings,
  type Ownership,
  ownershipOf,
  readClaim,
  readLanding,
  readRemoval,
  removeLanding,
  removeRemoval,
  writeLanding,
  writeRemoval,
} from "@srobroek/opencode-lib/worktree-claims"
import { holdsState, type LockOptions, lockedRemoval, lockedWorktreeRead, lockedWorktreeRemoval, lockedWrite } from "@srobroek/opencode-lib/worktree-locks"
import { ownershipDeferral, PARTLY_REMOVED_NOTE } from "./auto-cleanup.ts"
import {
  CLEANUP_BOUNDS,
  type CleanupDeps,
  type CleanupFailure,
  type CleanupResult,
  type Coordination,
  cleanupDelivery,
  type HostWorktrees,
  ledgerState,
  type RemovalFacts,
  type RepositoryIdentity,
  worktreeAbsence,
} from "./cleanup.ts"
import { CleanupDeferred, explicitDeferral } from "./cleanup-tool.ts"
import { addClone, type CloneEntry, mergeClone, readClones, registrationNeeded, settleReceipts, withoutReceipts } from "./clone-registry.ts"
import { inClone } from "./land.ts"
import {
  closeoutCommands,
  type GitRunner,
  type LandingReceipt,
  listReceipts,
  markedRepository,
  readReceipt,
  receiptDirectory,
  repoKey,
  repoKeyOf,
  repositoryContext,
} from "./landing-receipt.ts"
import { type GoneLaneMove, goneLaneMove, type LaneClient, laneSessionsIn, moveLaneHome, removalTargets, unprovenRemoval } from "./lane-move.ts"

/** A receipt file's name: `<epoch>-<merge oid prefix>.json` (see `receiptId`). */
const RECEIPT_FILE = /^\d+-(?:[0-9a-f]{12}|nomerge)\.json$/

/** The same receipt is not retried within this window: an event and the idle hook fire for one turn end. */
export const RETRY_WINDOW_MS = 5_000
export const DEBOUNCE_MS = 2_000

/** The refusal of a lock that has no coordination store to live in. */
const UNRESOLVED_COMMON = "worktree.held: observed the git common directory could not be resolved, expected a coordination store; nothing was removed"
const MAX_PER_PASS = 20
const MAX_SESSION_PAGES = 20

export type PendingAction = "retry" | "nudge" | "done" | "hold" | "skip"

export type PendingFacts = {
  /** The receipt's worktree is already gone. */
  worktreeGone: boolean
  /** Cleanup already succeeded for this receipt in this process. */
  done: boolean
  /** Why an owner or a running session keeps the worktree; undefined when nothing does. */
  hold: string | undefined
  /** `open`: a bead is not closed yet. `closed`: all are, or the ledger is inactive. */
  beads: "open" | "closed" | "unknown"
  /** Retried within {@link RETRY_WINDOW_MS}. */
  recentlyTried: boolean
  /** This turn end belongs to the session that ran `delivery_land`. */
  landingSession: boolean
  /** The trigger is an idle: the session has stopped. Nudges are sent only then. */
  idle: boolean
  /** The nudge for this receipt was already sent. */
  nudged: boolean
  /** The cleanup was denied; only an authorized explicit `delivery_cleanup` call re-arms it. */
  denied: boolean
}

export function pendingCleanupAction(
  receipt: Pick<LandingReceipt, "worktree">,
  facts: PendingFacts,
): { action: PendingAction; reason: string } {
  if (facts.done) return { action: "skip", reason: "already cleaned" }
  if (facts.denied) return { action: "skip", reason: "cleanup was denied; call delivery_cleanup to re-arm it" }
  if (receipt.worktree.path === null || receipt.worktree.removed) return { action: "skip", reason: "nothing to remove" }
  if (facts.worktreeGone) return { action: "done", reason: "the worktree is already gone" }
  if (facts.hold !== undefined) return { action: "hold", reason: facts.hold }
  if (facts.recentlyTried) return { action: "skip", reason: "tried a moment ago" }
  if (facts.beads === "open") {
    if (facts.nudged) return { action: "skip", reason: "beads open; nudge already sent" }
    if (!facts.landingSession || !facts.idle) return { action: "skip", reason: "beads open; waiting for the landing session to go idle" }
    return { action: "nudge", reason: "beads still open when the landing session went idle" }
  }
  return { action: "retry", reason: facts.beads === "closed" ? "beads closed" : "ledger state unknown; the proofs decide" }
}

/**
 * The nudge text: which beads to close, with the commands. For another repository's landing,
 * `clone` is its checkout, and each command runs there without the session's ledger pin.
 */
export function nudgeText(receipt: LandingReceipt, receiptPath: string, clone?: string): string {
  const sha = receipt.pr.mergeCommitOid ?? "missing"
  const commands = receipt.beads.ids.flatMap((id) => {
    const { update, close } = closeoutCommands(id, receipt.pr.number, sha, receiptPath)
    return clone === undefined ? [update, close] : [inClone(clone, update), inClone(clone, close)]
  })
  return `<system-reminder>Landed PR #${receipt.pr.number}: close beads ${receipt.beads.ids.join(", ")} (commands: ${commands.join("; ")}) so its worktree can be cleaned up.</system-reminder>`
}

/** What the session is told when delivery's own retry stopped part-way through a removal. Pure. */
export function partlyRemovedText(receipt: Pick<LandingReceipt, "pr" | "worktree">, notes: readonly string[]): string {
  return `<system-reminder>delivery cleanup of PR #${receipt.pr.number}: removal attempted, partly removed, unverified: ${receipt.worktree.path ?? ""}. ${notes.join("; ")}. ${PARTLY_REMOVED_NOTE}</system-reminder>`
}

/** Pending receipts: not cleaned, not superseded by a later receipt. Pure. */
export function pendingReceipts(receipts: readonly LandingReceipt[]): LandingReceipt[] {
  const superseded = new Set(receipts.flatMap((receipt) => (receipt.supersedes === null ? [] : [receipt.supersedes])))
  return receipts.filter(
    (receipt) =>
      receipt.outcome === "landed" &&
      receipt.worktree.path !== null &&
      !receipt.worktree.removed &&
      !superseded.has(receipt.receiptId),
  )
}

/**
 * Which receipts one pass looks at. Receipts that need no attempt (denied, or owned by a lane)
 * do not take a slot, and the rest are ordered by when they were last looked at, so a few that
 * stay held cannot starve the others. Pure.
 */
export function selectWindow<T extends { receiptId: string }>(
  candidates: readonly T[],
  options: { skip: (candidate: T) => boolean; lastAttempt: (candidate: T) => number | undefined; limit: number },
): T[] {
  return candidates
    .filter((candidate) => !options.skip(candidate))
    .map((candidate, index) => ({ candidate, index, at: options.lastAttempt(candidate) ?? Number.NEGATIVE_INFINITY }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1))
    .slice(0, options.limit)
    .map((entry) => entry.candidate)
}

/**
 * Positive evidence that a receipt needs no more cleanup: it is readable and cleaned, or a readable
 * later receipt supersedes it. A missing directory or an unreadable receipt is never evidence.
 */
export function receiptSettled(directory: string, receiptId: string, onListError?: (error: unknown) => void): boolean {
  try {
    const own = readReceipt(resolve(directory, `${receiptId}.json`))
    if (!own.ok) return false
    if (own.receipt.outcome === "cleaned" || own.receipt.worktree.removed) return true
    try {
      return listReceipts(directory).some((receipt) => receipt.supersedes === receiptId)
    } catch (error) {
      // Still no evidence (fail closed), but a listing that cannot be read is said, not swallowed.
      onListError?.(error)
      return false
    }
  } catch {
    return false
  }
}

/**
 * One pass's listings, for scans only (which receipts are pending, so which repository to visit or keep
 * registered). Never an authority to delete: {@link receiptSettled} reads fresh and is what a removal or a
 * landing-record drop relies on. A listing that failed is remembered too, so the pass reports it once.
 * `forget` drops a directory's entry once the pass may have written there (a cleanup adds a continuation
 * receipt), so the next scan of it reads again.
 */
export function createPassListing(list: (directory: string) => LandingReceipt[] = listReceipts) {
  const seen = new Map<string, { listing: LandingReceipt[] } | { error: unknown }>()
  return {
    /** The listing of `directory`; `fresh` reads it again and replaces the remembered one. A failure is thrown. */
    read: (directory: string, fresh = false): LandingReceipt[] => {
      const known = fresh ? undefined : seen.get(directory)
      if (known !== undefined) {
        if ("error" in known) throw known.error
        return known.listing
      }
      try {
        const listing = list(directory)
        seen.set(directory, { listing })
        return listing
      } catch (error) {
        seen.set(directory, { error })
        throw error
      }
    },
    forget: (directory: string) => {
      seen.delete(directory)
    },
  }
}
export type PassListing = ReturnType<typeof createPassListing>

/**
 * `authorize` for an explicit `delivery_cleanup` call. A refused call is a new denial, whatever
 * came before. Once authorized, an earlier denial is cleared (so the owner may proceed) and, if a
 * lane owns the worktree, delivery stops there with {@link CleanupDeferred}: one remover per worktree.
 */
/** What `cleanupDelivery` hands `authorize`. */
export type ExplicitRequest = { worktree: string; branch?: string; pr?: number }

export async function authorizeExplicit(
  pending:
    | {
        deny: (worktree: string, sessionID: string) => Promise<void>
        arm: (worktree: string) => Promise<void>
        ownership: (worktree: string) => Promise<Ownership>
      }
    | undefined,
  ask: (request: ExplicitRequest) => Promise<void>,
  sessionID: string,
  request: ExplicitRequest,
  warn: (message: string, fields: Record<string, unknown>) => void = (message, fields) => console.warn(`delivery: ${message}`, fields),
): Promise<void> {
  const failed = (what: string) => (error: unknown) =>
    warn(`${what} could not be recorded; the cleanup goes on`, { worktree: request.worktree, error: error instanceof Error ? error.message : String(error) })
  try {
    await ask(request)
  } catch (error) {
    await pending?.deny(request.worktree, sessionID).catch(failed("a cleanup denial"))
    throw error
  }
  await pending?.arm(request.worktree).catch(failed("the cleanup re-arm"))
  const deferred = pending === undefined ? undefined : explicitDeferral(await pending.ownership(request.worktree))
  if (deferred !== undefined) throw new CleanupDeferred(deferred)
}

/**
 * How long a job that left the session's job list stays in its report, marked ended. The host marks a job
 * cancelled before its shell exits: it stops a shell with SIGTERM, then SIGKILL 3 s later
 * (opencode v2.3.2 packages/core/src/shell.ts: `STOP_GRACE` at :52, `stop` at :372-388). The window is that 3 s
 * kill timeout plus a margin, and never under 10 s.
 */
export const STOP_GRACE_MS = 3_000
export const GRACE_MS = Math.max(10_000, STOP_GRACE_MS + 7_000)

/** One entry of the idle hook's `background` list. */
export type BackgroundJob = ReportJob

/** The shell a `shell` call's result names: present only while its command runs in the background. Pure. */
export function startedShellID(result: unknown): string | undefined {
  if (result === null || typeof result !== "object") return undefined
  const { output, metadata } = result as { output?: { shellID?: unknown }; metadata?: { shellID?: unknown } }
  const id = (typeof output === "object" && output !== null ? output.shellID : undefined) ?? metadata?.shellID
  return typeof id === "string" && id !== "" ? id : undefined
}

/**
 * Failed writes in a row after which a session's unsettled report holds only the worktrees its own jobs could touch,
 * not every one: a write that keeps failing (a report past the size limit) would otherwise hold all cleanup until the
 * process exits.
 */
export const UNWRITABLE_AFTER = 3

export type PendingDeps = {
  /** The receipt listing a pass scans with (default: `listReceipts`); a seam for counting scans. */
  listReceipts?: (directory: string) => LandingReceipt[]
  ctx: Context
  cwd: string
  env: NodeJS.ProcessEnv
  /** Where running reports go; default the receipts root of env. */
  reportsRoot?: string
  /** The root the environment names, where the registry of receipts roots lives (see `reportsRootFor`); default the receipts root of `env`. */
  discoveryRoot?: string
  host: () => HostWorktrees | undefined
  /**
   * OpenCode's worktree registry for a given project, when the host has one. Another repository's
   * worktree is removed through it once that repository's project is known; absent, it is removed
   * with git, as when the host has no registry at all.
   */
  hostFor?: () => ((projectID: string) => HostWorktrees) | undefined
  now?: () => number
  debounceMs?: number
  /** Receipts looked at per pass, in each repository. */
  maxPerPass?: number
  /** Test seam: the runner, bounds and clock the cleanup proofs use. */
  cleanup?: Pick<CleanupDeps, "run" | "bounds" | "now">
  /** The operator's GitLab hosts (`gitlabHosts`) for the remote reads; absent, only the built-in hosts are recognized. */
  gitlabHosts?: readonly string[]
  /** Test seam: the git runner the repository observations use. */
  observe?: GitRunner
  /** Test seam: the on-disk lock (attempts, ttl, clock, liveness). */
  lock?: Partial<LockOptions>
  /** How long the idle hook waits for one session's location; a lookup that takes longer may match any worktree. */
  sessionLookupMs?: number
  /** Test seam: this activation's monotonic clock in ms (default `performance.now`), which decides its own grace windows. */
  monotonic?: () => number
  /** Test seam: replaces the one-shot, unref'd timer that clears ended jobs when their grace window is over. Returns its cancel. */
  graceTimer?: (run: () => void | Promise<void>, ms: number) => () => void
  /** How long the idle hook waits for the pass it starts (default {@link IDLE_PASS_MS}); the pass goes on without it. */
  idlePassMs?: number
  /** How long disposal waits for the passes still running (default {@link DISPOSE_WAIT_MS}). */
  disposeWaitMs?: number
  /** Test seam: a bound that ends when the test says, in place of a timer of `ms` (default: a real timer). */
  bound?: (ms: number) => Promise<void>
  /** How long a pass runs before its warnings so far are flushed (default `WARN_FLUSH_MS`). */
  warnFlushMs?: number
  /** Test seam: which triggers write failed reports and deletions again (default all three). */
  retryAt?: ReadonlyArray<RetryTrigger>
  /** Test seam: the clock reports expire on, against the files' mtime (default: the real clock). */
  fileNow?: () => number
  /** Test seam: the backoff clock of the event watch. */
  watch?: Pick<EventWatchDeps, "delaysMs" | "sleep">
  /** Where a failure that a pass would otherwise swallow is reported (default: `console.warn`). */
  warn?: (message: string, fields: Record<string, unknown>) => void
}

/**
 * This server process. A report it wrote is its own, and what its host says about the reporting
 * session (not found) can say the report is dead; another server's report is judged by its pid alone.
 */
const SERVER_INSTANCE = `${hostname()}:${process.pid}:${Date.now().toString(36)}`

/** One removal's hold on the running-reports lease: taken at its last read of the reports, released when its removal section ends. */
type StoreHold = { active: boolean; lease: { release: () => Promise<void> } | undefined }

/**
 * A report not yet on disk: its generation and stamp, why it is not (`failed` once a write was
 * refused, `failures` counting the refusals in a row), and the job list the session reported, so any later pass can
 * write it again.
 */
type UnsettledReport = { gen: number; at: number; reason: string; failed: boolean; failures: number; jobs: ReportJob[]; deleting?: number }

/** A job's identity across snapshots: where it runs is not part of it (the writer adds that). */
const jobKey = (job: ReportJob): string => [job.kind, job.sessionID, job.childSessionID, job.shellID, job.command].join("\0")

/** What writes a failed report again: the start of a pass, a removal's final check, any session's idle hook. */
export type RetryTrigger = "pass" | "check" | "idle"

/** The default bound on one session lookup in the idle hook. */
export const SESSION_LOOKUP_MS = 5_000

/** How long an idle hook waits for its pass, which queues behind every other pass and may wait on a removal that never answers. */
export const IDLE_PASS_MS = 60_000

/**
 * How long disposal waits for a running pass. A host removal that never answers keeps the pass, and so
 * the chain, from ending; disposal then returns without letting go of the removal's lease, which the
 * pid and stale rules of `lease-lock` reclaim once this process is gone.
 */
export const DISPOSE_WAIT_MS = 10_000

/** The most entries the warning table keeps; past it the oldest go. Expired ones stay until then: they rank a key by how long it has been quiet. */
const MAX_WARNED = 4096

/** How long a warning stays quiet after it was given. */
const WARN_COOLDOWN_MS = 60 * 60_000

/** How long a pass may run before its warnings so far are flushed, in case a removal in it never answers. */
export const WARN_FLUSH_MS = 15_000

/** How many suppressed keys the batch remembers to serve first in a later flush; past it the oldest are forgotten. */
const MAX_OWED = 256

/**
 * The warnings of one turn-end pass, over every repository it visits. `note` collects a candidate by key. A key
 * is eligible when it never warned or warned over `cooldownMs` ago. An eligible key is served in this order: keys
 * suppressed by an earlier flush (`owed`, bounded by `MAX_OWED`), then the longest-quiet (never-warned first).
 * Three kinds of flush share one budget of `cap` details per pass:
 * - `"timed"` (a running pass, in case a removal never answers) spends at most `cap - reserve` details in all, so
 *   keys noted after it (the pass sees receipts one at a time) can still be served by the final flush;
 * - `"dispose"` spends what is left of `cap`, reserve included, as the pass may never finish;
 * - `"final"` (default, end of pass) spends what is left, then resets the budget.
 * Every flush keeps the eligible keys it could not afford for the next one. The first flush to leave a key
 * unserved counts it in one "suppressed" summary (a key is counted once per pass), so the final flush adds a
 * summary only for keys no earlier summary counted. A suppressed key stays `owed` across passes until served: with
 * the reserve, a key noted late in every pass still gets a slot within a few passes, and the cost is that a pass
 * that hangs shows at most `cap - reserve` details until it ends or is disposed.
 * One of the reserved slots is also kept for a key first noted after the pass's first timed flush (`late`), whatever
 * the history holds: when the last flush has such an eligible key, early keys cannot take every slot. This is a
 * per-pass rule, so a recurring late key is served each pass even when the history has evicted it or the early keys
 * are always fresh; only one late key per pass is guaranteed, the others compete as any key does.
 * An entry outlives its cooldown (a pass sees only a window of the failing receipts, so an unseen key is not a
 * fixed one, and passes may be further apart than the cooldown); past `MAX_WARNED` entries the oldest go.
 * A throwing sink is ignored: a warning never changes what the pass does.
 */
export type WarnFlush = "timed" | "dispose" | "final"

export function createWarnBatch(options: {
  emit: (message: string, fields: Record<string, unknown>) => void
  now: () => number
  cooldownMs: number
  cap: number
  /** Details a timed flush leaves for the final flush (default 2, at most `cap - 1`). */
  reserve?: number
}) {
  const lastWarned = new Map<string, number>()
  const owed = new Set<string>()
  const counted = new Set<string>()
  /** This pass's keys noted so far, and those first noted after its first timed flush. Both end with the pass. */
  const noted = new Set<string>()
  const late = new Set<string>()
  let timedDone = false
  let candidates = new Map<string, { message: string; fields: Record<string, unknown> }>()
  let spent = 0
  const reserve = Math.max(0, Math.min(options.reserve ?? 2, options.cap - 1))
  const emitSafely = (message: string, fields: Record<string, unknown>) => {
    try {
      options.emit(message, fields)
    } catch {
      // A warning sink that throws must not change what the pass does.
    }
  }
  return {
    note: (key: string, message: string, fields: Record<string, unknown>) => {
      if (!noted.has(key)) {
        noted.add(key)
        if (timedDone) late.add(key)
      }
      if (!candidates.has(key)) candidates.set(key, { message, fields })
    },
    flush: (kind: WarnFlush = "final") => {
      const at = options.now()
      const seen = candidates
      candidates = new Map()
      const eligible = [...seen].filter(([key]) => {
        const last = lastWarned.get(key)
        return last === undefined || at - last > options.cooldownMs
      })
      const quiet = (key: string) => lastWarned.get(key) ?? Number.NEGATIVE_INFINITY
      eligible.sort(([a], [b]) => Number(owed.has(b)) - Number(owed.has(a)) || quiet(a) - quiet(b))
      const budget = kind === "timed" ? options.cap - reserve : options.cap
      const room = Math.max(0, budget - spent)
      // One slot goes to the best late key when it would otherwise be left out (never in a timed flush: it spends no reserve).
      const lateAt = kind === "timed" ? -1 : eligible.findIndex(([key]) => late.has(key))
      const taken = lateAt >= room && room > 0 ? [...eligible.slice(0, room - 1), eligible[lateAt] as (typeof eligible)[number]] : eligible.slice(0, room)
      const takenKeys = new Set(taken.map(([key]) => key))
      if (kind === "timed") timedDone = true
      spent = kind === "final" ? 0 : spent + taken.length
      for (const [key, { message, fields }] of taken) {
        lastWarned.delete(key)
        lastWarned.set(key, at)
        owed.delete(key)
        counted.delete(key)
        emitSafely(message, fields)
      }
      while (lastWarned.size > MAX_WARNED) lastWarned.delete(lastWarned.keys().next().value as string)
      let fresh = 0
      for (const [key, entry] of eligible.filter(([key]) => !takenKeys.has(key))) {
        owed.delete(key)
        owed.add(key)
        if (!counted.has(key)) {
          counted.add(key)
          fresh++
        }
        if (kind !== "final") candidates.set(key, entry)
      }
      while (owed.size > MAX_OWED) owed.delete(owed.values().next().value as string)
      if (fresh > 0) emitSafely(`${fresh} more cleanup warnings suppressed`, {})
      if (kind === "final") {
        counted.clear()
        noted.clear()
        late.clear()
        timedDone = false
      }
    },
  }
}

export function createPendingCleanup(deps: PendingDeps) {
  const { ctx, cwd, env } = deps
  /** Where running reports go: a root other plugins can find, which is not always the receipts root (see publishedOptions). */
  const reportsRoot = (): string => deps.reportsRoot ?? receiptDirectory(env)
  const now = deps.now ?? Date.now
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS
  const limit = deps.maxPerPass ?? MAX_PER_PASS
  const emit = deps.warn ?? ((message, fields) => console.warn(`delivery: ${message}`, fields))
  const warnBatch = createWarnBatch({ emit, now, cooldownMs: WARN_COOLDOWN_MS, cap: 8 })
  /**
   * The timer that flushes a running pass's warnings early, in case a removal in it never answers. Armed by a
   * warning noted while a pass runs and none is armed; cleared when it fires, when the pass ends and on disposal.
   * Every flush it makes spends from the pass's one cap.
   */
  let warnTimer: ReturnType<typeof setTimeout> | undefined
  let passRunning = false
  const clearWarnTimer = () => {
    if (warnTimer !== undefined) clearTimeout(warnTimer)
    warnTimer = undefined
  }
  const warnOnce = (key: string, message: string, fields: Record<string, unknown>) => {
    warnBatch.note(key, message, fields)
    if (!passRunning || disposed || warnTimer !== undefined) return
    warnTimer = setTimeout(() => {
      warnTimer = undefined
      warnBatch.flush("timed")
    }, deps.warnFlushMs ?? WARN_FLUSH_MS)
    warnTimer.unref?.()
  }
  /** A receipt directory that could not be listed (for example, past the listing cap), once per repository and reason. */
  const warnListFailed = (key: string, error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    warnOnce(`list:${key}:${reason}`, "the pending receipts could not be listed; no receipt of this repository is cleaned", { repo: key, error: reason })
  }
  // The same ref-read bound `delivery_cleanup` uses (injectable through `cleanup.bounds`), not a fixed 5 s.
  const observationMs = deps.cleanup?.bounds?.refReadMs ?? CLEANUP_BOUNDS.refReadMs
  const sessionLookupMs = deps.sessionLookupMs ?? SESSION_LOOKUP_MS
  /**
   * Sessions whose last report is not on disk yet, or could not be put there: their running work is
   * unknown, so nothing is removed meanwhile. One record per session, set synchronously when the idle hook
   * fires (reason `waiting`, with a new generation) and deleted only by a success or clear of that same
   * generation, or by the session's deletion. A failure sets the reason and keeps the entry.
   */
  const unsettled = new Map<string, UnsettledReport>()
  /**
   * Sessions deleted whose report could not be removed (no lease, a refused unlink), with the session's generation
   * at the deletion. Retried by the triggers of `unsettled`, under the lease, and only while no newer incarnation of
   * the session has begun and the file on disk is not of a newer generation. Not a hold: the report file itself holds while its pid lives, which fails closed.
   */
  /**
   * This activation's identity in report files: the server instance plus a nonce made here. A reload in the same
   * process is a new activation with its own generations, so its files never collide with an earlier one's.
   */
  const activation = `${SERVER_INSTANCE}:${randomUUID().slice(0, 8)}`
  const pendingDeletes = new Map<string, number>()
  /**
   * Each session's jobs as this activation last reported them, ended ones included (they stay for {@link GRACE_MS}).
   * Only this activation's own snapshots feed it.
   */
  const reported = new Map<string, ReportJob[]>()
  /** One timer per session, for the earliest end of an ended job's grace window; cancelled when it is replaced and at disposal. */
  const graceTimers = new Map<string, () => void>()
  /** The wait before the n-th retry of an expiry that failed: 1 s, doubling, at most 30 s. */
  const backoffMs = (failures: number): number => Math.min(30_000, 1_000 * 2 ** (failures - 1))
  const mono = deps.monotonic ?? (() => performance.now())
  /**
   * When this activation saw each job end, on the monotonic clock: `endedAt` is the wall clock for readers, but a step of
   * the wall clock must not end this activation's own window early or late. A job without a mark (one read back from
   * disk after a restart of this map) falls back to its `endedAt`.
   */
  const endedMono = new Map<string, number>()
  const endKey = (sessionID: string, job: ReportJob): string => `${sessionID}\0${jobKey(job)}`
  const endedFor = (sessionID: string, job: ReportJob): number => {
    const marked = endedMono.get(endKey(sessionID, job))
    return marked === undefined ? now() - (job.endedAt ?? now()) : mono() - marked
  }
  const forgetEnds = (sessionID: string): void => {
    for (const key of [...endedMono.keys()]) if (key.startsWith(`${sessionID}\0`)) endedMono.delete(key)
  }
  /** The latest generation each live session's report has had here: a deletion's token is compared with it. */
  const lastGen = new Map<string, number>()
  /**
   * Where each shell the host created ran, by shell id, from its `shell.created` event: `info.cwd` is the directory the host
   * created the shell in, after any `shell.create.before` hook, so it is the only authoritative place. The event names no
   * session, so a shell is placed for a session only once that session's own `execute.after` result names its shell id.
   * Bounded: a shell whose entry is evicted is unknown, which holds every worktree.
   */
  const createdDirectories = new Map<string, string>()
  const CREATED_LIMIT = 256
  /** The shells whose result named them before their event came, by shell id: the `<session id>\0<shell id>` key to bind. */
  const awaitingCreated = new Map<string, string>()
  /** The canonical directory each shell still in the background was created in, by `<session id>\0<shell id>`. */
  const shellDirectories = new Map<string, string>()
  const shellKey = (sessionID: string, id: string): string => `${sessionID}\0${id}`
  const placeShell = (key: string, directory: string): void => {
    shellDirectories.set(key, canonicalDirectory(directory))
  }
  const noteShellCreated = (event: { location?: { workspaceID?: unknown }; data?: { info?: { id?: unknown; cwd?: unknown } } }): void => {
    const info = event.data?.info
    if (typeof info?.id !== "string" || info.id === "" || event.location?.workspaceID !== undefined || ctx.location.workspaceID !== undefined) return
    if (typeof info.cwd !== "string" || !isAbsolute(info.cwd)) return
    const waiting = awaitingCreated.get(info.id)
    if (waiting !== undefined) {
      awaitingCreated.delete(info.id)
      placeShell(waiting, info.cwd)
      return
    }
    createdDirectories.set(info.id, resolve(info.cwd))
    if (createdDirectories.size > CREATED_LIMIT) createdDirectories.delete(createdDirectories.keys().next().value as string)
  }
  const bindShell = (event: { tool: string; sessionID: string; status: string; result?: unknown }): void => {
    if (!isShellTool(event.tool) || event.status !== "completed") return
    const shellID = startedShellID(event.result)
    if (shellID === undefined) return
    const key = shellKey(event.sessionID, shellID)
    const created = createdDirectories.get(shellID)
    if (created === undefined) {
      awaitingCreated.set(shellID, key)
      return
    }
    createdDirectories.delete(shellID)
    placeShell(key, created)
  }
  /** At the session's idle nothing of it is in flight: a recorded start of its own that is not in `background` is over. */
  const forgetShells = (sessionID: string, background: ReadonlyArray<BackgroundJob> | undefined): void => {
    const running = new Set((background ?? []).flatMap((job) => (job.sessionID === sessionID && job.shellID !== undefined ? [shellKey(sessionID, job.shellID)] : [])))
    for (const key of [...shellDirectories.keys()]) if (key.startsWith(`${sessionID}\0`) && !running.has(key)) shellDirectories.delete(key)
    for (const [shellID, key] of [...awaitingCreated]) if (key.startsWith(`${sessionID}\0`) && !running.has(key)) awaitingCreated.delete(shellID)
  }
  /** Sessions whose stored snapshot is being written again; one retry at a time per session. */
  const retrying = new Set<string>()
  const retryOn = (trigger: RetryTrigger): boolean => (deps.retryAt ?? ["pass", "check", "idle"]).includes(trigger)
  let generation = 0
  /** Each report of this server takes a number above the last one, so equal clock readings still order. */
  let lastAt = 0
  const stamp = (): number => {
    lastAt = Math.max(now(), lastAt + 1)
    return lastAt
  }
  /** The lease every write to the running-reports store, and a removal from its last read to its end, holds. */
  const leaseFile = () => runningLeaseFile(reportsRoot())
  const leaseOptions = (): LeaseOptions => ({
    owner: "delivery running reports",
    ...(deps.lock?.waitMs === undefined ? {} : { waitMs: deps.lock.waitMs }),
    ...(deps.lock?.ttlMs === undefined ? {} : { leaseMs: deps.lock.ttlMs }),
    ...(deps.lock?.renewMs === undefined ? {} : { renewMs: deps.lock.renewMs }),
    ...(deps.lock?.now === undefined ? {} : { now: deps.lock.now }),
    ...(deps.lock?.host === undefined ? {} : { host: deps.lock.host }),
    ...(deps.lock?.alive === undefined ? {} : { alive: deps.lock.alive }),
    ...(deps.lock?.sleep === undefined ? {} : { sleep: deps.lock.sleep }),
    ...(deps.lock?.seams === undefined ? {} : { seams: deps.lock.seams }),
  })
  /** Run `work` holding the store's lease; throws when it cannot be taken. */
  const underStore = async <T>(work: () => T): Promise<T> => {
    mkdirSync(reportsRoot(), { recursive: true })
    const result = await withLease(leaseFile(), leaseOptions(), work)
    if (result.kind === "failed") throw new Error(result.reason, { cause: result.cause })
    return result.value
  }
  const releaseStore = async (hold: StoreHold | undefined): Promise<void> => {
    const lease = hold?.lease
    if (hold !== undefined) hold.lease = undefined
    await lease?.release()
  }
  /** Denials that could not be written to disk, until an authorized re-arm; keyed by {@link deniedKey}, valued by canonical worktree. */
  const deniedInMemory = new Map<string, string>()
  const deniedKey = (receipt: Pick<LandingReceipt, "receiptId" | "repo">) => `${receipt.repo.key}/${receipt.receiptId}`
  /** Worktrees an explicit `delivery_cleanup` was refused for, published before any wait; cleared only by `arm`. */
  const deniedWorktrees = new Set<string>()
  // Receipt ids are unique only within one repository, so these are keyed by `<repo key>/<receipt id>`.
  const doneIds = new Set<string>()
  const retriedAt = new Map<string, number>()
  const attemptedAt = new Map<string, number>()
  /** Clones registered by this instance, kept here too: a registry write that fails still leaves them found. */
  const registered = new Map<string, CloneEntry>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingIdle = new Set<string>()
  let disposed = false
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work)
    chain = next.catch(() => {})
    return next
  }

  /**
   * The session's repository, from its last successful observation: the common directory and the
   * receipt key, always as one pair from the same read. A veto (a denial, a landing record, running
   * work) is written with it, so it reaches disk, where other instances and the lane owner read it,
   * without first waiting on git. `prime` fills it at setup; every later observation refreshes it.
   * Removals never use it: they observe the repository fresh.
   */
  type VetoLocation = { commonDir: string; key: string }
  let known: VetoLocation | undefined

  /** The session's repository as one git read sees it now; null if it cannot be resolved. */
  const observeLocation = async (): Promise<VetoLocation | null> => {
    const context = await repositoryContext(cwd, deps.observe, observationMs)
    if (context === null) return null
    known = { commonDir: context.commonDir, key: context.key }
    return known
  }

  /**
   * One repository this instance coordinates: where its claims, landing records, holds and removal
   * lock live, and how to observe it. The session's own is observed from `cwd`. Another one is
   * observed from its canonical root, and only while that root still resolves to the common
   * directory it was identified by; otherwise it does not resolve and everything there holds.
   */
  type Repository = {
    /** The checkout its git reads and its cleanup run from. */
    cwd: string
    /** The repository as one git read sees it now; null if it cannot be resolved. */
    observe: () => Promise<VetoLocation | null>
    /** Its receipt key, read now; null if it cannot be resolved. */
    key: () => Promise<string | null>
    /** Where a veto is written without a git wait, or null; the caller then observes with git. */
    veto: () => VetoLocation | null
    /** The project a session listing is limited to; undefined lists the sessions of every project. */
    project: () => string | undefined
    /** True for a repository other than the session's. */
    foreign: boolean
  }

  const own: Repository = {
    cwd,
    observe: observeLocation,
    key: () => repoKey(cwd, deps.observe, observationMs),
    veto: () => known ?? markedRepository(cwd),
    project: () => (ctx.location as { project?: { id?: string } }).project?.id,
    foreign: false,
  }

  /** Another repository, identified by its common directory and canonical checkout. */
  const repositoryAt = ({ common, root }: RepositoryIdentity): Repository => {
    const location: VetoLocation = { commonDir: common, key: repoKeyOf(common) }
    const observe = async (): Promise<VetoLocation | null> => {
      const context = await repositoryContext(root, deps.observe, observationMs)
      return context !== null && context.commonDir === common ? location : null
    }
    return {
      cwd: root,
      observe,
      key: async () => (await observe())?.key ?? null,
      veto: () => location,
      // The session's project is not this repository's, and a listing by directory alone covers every
      // project, so a session running there is never missed.
      project: () => undefined,
      foreign: true,
    }
  }

  /** The common directory where `repo` keeps its coordination state, observed now; null if it cannot be resolved. */
  const commonOf = async (repo: Repository): Promise<string | null> => (await repo.observe())?.commonDir ?? null

  /** Observe the session's repository so that later vetoes are written without a git wait. */
  const prime = async (): Promise<void> => {
    await observeLocation()
  }

  /** Observe again in the background while the session's repository is still unknown. */
  const warm = () => {
    if (known === undefined) void prime().catch(() => {})
  }

  /**
   * The repository a receipt belongs to, by its key: the session's, or the clone at the receipt's
   * canonical root. The clone's own `.git` entry is read first, without a git wait, so a veto for it
   * still reaches disk at once. Null when neither resolves to the receipt's key.
   */
  const repositoryOf = async (receipt: Pick<LandingReceipt, "repo">): Promise<Repository | null> => {
    const mine = own.veto() ?? (await own.observe())
    if (mine !== null && mine.key === receipt.repo.key) return own
    const root = receipt.repo.canonicalRoot
    const marked = markedRepository(root)
    if (marked !== null && marked.key === receipt.repo.key) return repositoryAt({ common: marked.commonDir, root })
    const context = await repositoryContext(root, deps.observe, observationMs)
    return context !== null && context.key === receipt.repo.key ? repositoryAt({ common: context.commonDir, root }) : null
  }

  /**
   * Whether `key`'s receipt directory may still hold a pending receipt: an absent directory has none;
   * one that cannot be read, or a receipt file in it that does not parse, may.
   */
  const mayHavePending = (key: string): boolean => {
    const directory = resolve(receiptDirectory(env, key))
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT"
    }
    const receipts: LandingReceipt[] = []
    for (const name of names) {
      if (!RECEIPT_FILE.test(name)) continue
      try {
        const read = readReceipt(join(directory, name))
        if (!read.ok) return true
        receipts.push(read.receipt)
      } catch {
        return true
      }
    }
    return pendingReceipts(receipts).length > 0
  }

  /** The registry's entries for the session's repository. Throws when the registry cannot be read. */
  const registryEntries = (sessionKey: string): CloneEntry[] => readClones(env, sessionKey)

  /** The registry entry for `receipt`'s landing: where the clone is, and which receipt the session landed there. */
  const cloneEntryFor = (receipt: LandingReceipt, commonDir: string): CloneEntry => ({
    key: receipt.repo.key,
    root: receipt.repo.canonicalRoot,
    commonDir,
    repo: receipt.repo.nameWithOwner,
    receiptIds: [receipt.receiptId],
    addedAt: now(),
  })

  /** Persist `entry` in the registry file; a failure is logged, and the in-memory entry still holds. */
  const persistClone = async (entry: CloneEntry) => {
    const mine = own.veto() ?? (await own.observe())
    if (mine === null) return
    try {
      await addClone(env, mine.key, entry, (known) => registrationNeeded(known, mayHavePending))
    } catch (error) {
      console.error(`delivery: could not record the clone ${entry.root}: ${error instanceof Error ? error.message : String(error)}`, error)
    }
  }

  /**
   * The clones the session's repository landed into that may have pending receipts, read from the
   * registry file and from this instance's own registrations, which win for the same key. No git runs.
   * A registry that cannot be read throws, so nothing is cleaned on an incomplete list.
   */
  const cloneEntries = (sessionKey: string): CloneEntry[] => {
    const entries = new Map(registryEntries(sessionKey).map((entry) => [entry.key, entry]))
    for (const [key, entry] of registered) entries.set(key, mergeClone(entries.get(key), entry))
    return [...entries.values()].filter((entry) => entry.key !== sessionKey && mayHavePending(entry.key))
  }

  /** The repository a clone entry names, if its root still resolves to the recorded key. */
  const cloneAt = async (entry: CloneEntry): Promise<Repository | null> => {
    const repo = await repositoryOf({ repo: { key: entry.key, canonicalRoot: entry.root } } as Pick<LandingReceipt, "repo">)
    return repo?.foreign === true ? repo : null
  }

  /** {@link cloneEntries} resolved, each on its own, so a stale one delays no other. Throws when the registry cannot be read. */
  const clones = async (): Promise<Repository[]> => {
    const mine = own.veto() ?? (await own.observe())
    if (mine === null) return []
    const found = await Promise.all(cloneEntries(mine.key).map(cloneAt))
    return found.filter((repo): repo is Repository => repo !== null)
  }

  /**
   * The project id the sessions in `directories` carry: exactly one, or a throw, so the removal that
   * needs it refuses. Every page is read; a listing that fails, is incomplete or names no project throws.
   */
  const projectOf = async (root: string, directories: readonly string[]): Promise<string> => {
    const ids = new Set<string>()
    for (const directory of directories) {
      let query: Record<string, unknown> = { directory, limit: 100 }
      let complete = false
      for (let pages = 0; pages < MAX_SESSION_PAGES && !complete; pages++) {
        const page = (await ctx.session.list(query as never)) as { data?: unknown; cursor?: { next?: string } }
        if (!Array.isArray(page?.data)) throw new Error(`the sessions in ${directory} could not be listed`)
        for (const raw of page.data as Array<{ id?: unknown; projectID?: unknown }>) {
          if (typeof raw.projectID !== "string" || raw.projectID === "") throw new Error(`session ${String(raw.id)} in ${directory} names no project`)
          ids.add(raw.projectID)
        }
        const next = page.cursor?.next
        if (next) query = { cursor: next }
        else complete = true
      }
      if (!complete) throw new Error(`the sessions in ${directory} span more pages than are read`)
    }
    const found = [...ids].sort()
    if (found.length === 1) return found[0] as string
    throw new Error(
      `the sessions name ${found.length === 0 ? "no project" : found.join(", ")}, expected exactly one OpenCode project for ${root}; looked in ${directories.join(", ")}`,
    )
  }

  /**
   * OpenCode's worktree registry for another repository. Its project is the one the sessions in the
   * repository's checkout and in the worktree carry, resolved when the registry is first read for
   * that worktree; when they do not name exactly one, the read throws and nothing is removed.
   */
  const projectHost = (root: string): HostWorktrees | undefined => {
    const forProject = deps.hostFor?.()
    if (forProject === undefined) return undefined
    let chosen: string | undefined
    const directories = (target: string | undefined) => [...new Set(target === undefined ? [root] : [root, target])]
    return {
      list: async (target) => {
        chosen = await projectOf(root, directories(target))
        return forProject(chosen).list(target)
      },
      remove: async (directory) => forProject(chosen ?? (await projectOf(root, directories(directory)))).remove(directory),
    }
  }

  /** Who may remove `path`: a lane's claim means its owner only; an unreadable claim means no one. */
  const ownershipAt = (common: string | null, path: string): Ownership => {
    if (common === null) return { owner: "unknown", reason: "the git common directory could not be resolved" }
    return ownershipOf(readClaim(common, path))
  }

  /** {@link ownershipAt}, with `repo`'s common directory observed now. */
  const ownership = async (path: string, repo: Repository = own): Promise<Ownership> => ownershipAt(await commonOf(repo), path)

  /** Who may remove `receipt`'s worktree, read in the receipt's own repository. */
  const ownershipFor = async (receipt: LandingReceipt): Promise<Ownership> => {
    const path = receipt.worktree.path
    if (path === null) return { owner: "none" }
    const repo = await repositoryOf(receipt)
    return repo === null ? { owner: "unknown", reason: `the repository at ${receipt.repo.canonicalRoot} could not be resolved` } : ownership(path, repo)
  }

  /** Landing records by receipt id; `unreadable` when any record could not be read. */
  const landings = async (repo: Repository): Promise<{ byReceipt: Map<string, LandingRecord>; unreadable: boolean; common: string | null }> => {
    const common = await commonOf(repo)
    if (common === null) return { byReceipt: new Map(), unreadable: true, common }
    const listed = listLandings(common)
    return { byReceipt: new Map(listed.records.map((record) => [record.receiptId, record])), unreadable: listed.unreadable, common }
  }

  /** A short write to coordination state for `worktree` in `common`, under the same lock every remover takes. */
  const lockedAt = <T>(common: string, worktree: string, write: () => T): Promise<T> =>
    lockedWrite(common, worktree, { sessionID: "delivery", now, ...deps.lock }, write)

  /** {@link lockedAt}, with `repo`'s common directory observed now. */
  const locked = <T>(repo: Repository, worktree: string, write: () => T): Promise<T> =>
    commonOf(repo).then((common) => {
      if (common === null) throw new Error("the git common directory could not be resolved")
      return lockedAt(common, worktree, write)
    })

  /**
   * Update a landing record. The read, the decision and the write all happen inside the lock, from the
   * record as it is NOW: a writer queued behind another cannot overwrite what the first one wrote. An
   * existing denial survives every update; only an authorized re-arm (`clearDenial`) removes it.
   */
  const writeAt = async (
    common: string,
    receiptId: string,
    worktree: string,
    update: (current: LandingRecord | undefined) => LandingRecord | undefined,
    options: { clearDenial?: boolean } = {},
  ) => {
    await lockedAt(common, worktree, () => {
      const read = readLanding(common, receiptId)
      if (read.kind === "unreadable") throw new Error(`the landing record ${receiptId} cannot be read`)
      const current = read.kind === "present" ? read.value : undefined
      let next = update(current)
      if (next !== undefined && current?.denied !== undefined && next.denied === undefined && options.clearDenial !== true) {
        next = { ...next, denied: current.denied }
      }
      if (next === undefined) removeLanding(common, receiptId)
      else writeLanding(common, next)
    })
  }

  /** {@link writeAt}, with `repo`'s common directory observed now. */
  const write = async (
    repo: Repository,
    receiptId: string,
    worktree: string,
    update: (current: LandingRecord | undefined) => LandingRecord | undefined,
    options: { clearDenial?: boolean } = {},
  ) => {
    const common = await commonOf(repo)
    if (common === null) return
    await writeAt(common, receiptId, worktree, update, options)
  }

  /** Mark the beads reminder as sent. */
  const markNudged = (receiptId: string, worktree: string, repo: Repository = own) =>
    write(repo, receiptId, worktree, (current) => (current ? { ...current, nudged: true } : current))

  /**
   * Whether a record may be dropped, from the receipts as they are now: its own receipt is readable
   * and is cleaned or superseded by a readable later one.
   */
  const dropEvidence = async (repo: Repository, receiptId: string): Promise<boolean> => {
    const key = await repo.key()
    if (key === null) return false
    return receiptSettled(resolve(receiptDirectory(env, key)), receiptId, (error) => warnListFailed(key, error))
  }

  /** Delete a landing record under its worktree's lock, only if it is still not denied and the evidence still holds. */
  const dropLanding = async (repo: Repository, common: string, record: { receiptId: string; worktree: string }, needsEvidence = true) =>
    locked(repo, record.worktree, async () => {
      const current = readLanding(common, record.receiptId)
      if (current.kind !== "present" || current.value.denied !== undefined) return
      if (needsEvidence && !(await dropEvidence(repo, record.receiptId))) return
      removeLanding(common, record.receiptId)
    })

  /** Write the landing record for `receipt` in `repo`, where the repository was last observed. */
  const recordIn = async (repo: Repository, receipt: LandingReceipt, sessionID: string, outcome: { denied?: boolean } = {}) => {
    const path = receipt.worktree.path
    if (path === null) return
    // If the denial cannot be written to disk (the lock is busy, the store is unwritable), it is still
    // remembered here: the retry must never remove what was denied just because the record is missing.
    if (outcome.denied) deniedInMemory.set(deniedKey(receipt), canonicalDirectory(path))
    // Written where the repository was last observed, so the record reaches disk without a git wait.
    const location = repo.veto() ?? (await repo.observe())
    if (location === null) return
    await writeAt(location.commonDir, receipt.receiptId, path, (existing) => ({
      receiptId: receipt.receiptId,
      worktree: path,
      headRefOid: receipt.pr.headRefOid,
      sessionID,
      landedAt: existing?.landedAt ?? now(),
      ...(existing?.nudged ? { nudged: true } : {}),
      ...(outcome.denied ? { denied: { at: now(), sessionID } } : existing?.denied ? { denied: existing.denied } : {}),
    }))
  }

  /**
   * `delivery_land` finished without removing the worktree: record the landing, in the receipt's own
   * repository, for whoever removes it. Another repository is remembered so the retry looks there.
   */
  const record = async (receipt: LandingReceipt, sessionID: string, outcome: { denied?: boolean } = {}) => {
    const path = receipt.worktree.path
    if (path === null) return
    // Before any wait, whichever repository the receipt turns out to be in.
    if (outcome.denied) deniedInMemory.set(deniedKey(receipt), canonicalDirectory(path))
    const repo = await repositoryOf(receipt)
    if (repo === null) return
    // This instance's holds and retry see the clone at once; the record is written before the registry is.
    const commonDir = repo.veto()?.commonDir ?? (await repo.observe())?.commonDir
    const entry = repo.foreign && commonDir !== undefined ? cloneEntryFor(receipt, commonDir) : undefined
    if (entry !== undefined) registered.set(entry.key, mergeClone(registered.get(entry.key), entry))
    await recordIn(repo, receipt, sessionID, outcome)
    if (entry !== undefined) await persistClone(entry)
  }

  /** Receipts, newest first, whose worktree is `path`. */
  const receiptsAt = (key: string | null, path: string): LandingReceipt[] => {
    if (key === null) return []
    const want = canonicalDirectory(path)
    return pendingReceipts(listReceipts(resolve(receiptDirectory(env, key)))).filter(
      (receipt) => receipt.worktree.path !== null && canonicalDirectory(receipt.worktree.path) === want,
    )
  }

  /** An explicit `delivery_cleanup` for `worktree` in `repo` was refused: that is a (new) denial, whatever came before. */
  const denyIn = (repo: Repository) => async (worktree: string, sessionID: string) => {
    // Visible to every final check from here on, before any wait, and kept whether or not the records below are written.
    deniedWorktrees.add(canonicalDirectory(worktree))
    // Where the repository was last observed, so the denial reaches disk without a git wait.
    const location = repo.veto() ?? (await repo.observe())
    if (location === null) return
    for (const receipt of receiptsAt(location.key, worktree)) await recordIn(repo, receipt, sessionID, { denied: true })
    // A record that exists without a pending receipt in view (for example after a restart) is denied too.
    const common = location.commonDir
    for (const entry of landingsFor(listLandings(common).records, worktree)) {
      await writeAt(common, entry.receiptId, entry.worktree, (current) => (current ? { ...current, denied: { at: now(), sessionID } } : current))
    }
  }

  /** An explicit `delivery_cleanup` for `worktree` in `repo` was authorized: only now is an earlier denial cleared. */
  const armIn = (repo: Repository) => async (worktree: string) => {
    for (const [id, where] of deniedInMemory) if (where === canonicalDirectory(worktree)) deniedInMemory.delete(id)
    deniedWorktrees.delete(canonicalDirectory(worktree))
    const { byReceipt } = await landings(repo)
    for (const entry of landingsFor([...byReceipt.values()], worktree)) {
      if (entry.denied === undefined) continue
      const { denied: _denied, ...rest } = entry
      await write(repo, entry.receiptId, entry.worktree, () => rest, { clearDenial: true })
    }
  }

  /**
   * Whether `path` may be removed by delivery right now: no lane claims it (or can be read to
   * say so) and no session is running in it. Every page of the sessions is read; a lookup that
   * fails or is incomplete holds. Returns the reason to hold, or undefined. `common` is the git
   * common directory the caller observed before this check, so the session listing is its only wait.
   */
  const holdAtBase = async (repo: Repository, common: string | null, path: string): Promise<string | undefined> => {
    const owned = ownershipDeferral(ownershipAt(common, path))
    if (owned !== undefined) return owned
    // Background work any idle gate (this plugin's or the lane owner's) recorded for this directory,
    // and whether the store those records live in can be written at all.
    if (common === null) return "the git common directory could not be resolved"
    const running = holdsState(common, path, now())
    if (running !== undefined) return running
    const projectID = repo.project()
    try {
      let query: Record<string, unknown> = {
        ...(projectID === undefined ? {} : { project: projectID }),
        directory: path,
        archived: false,
        limit: 100,
      }
      for (let pages = 0; pages < MAX_SESSION_PAGES; pages++) {
        const page = (await ctx.session.list(query as never)) as { data?: unknown; cursor?: { next?: string } }
        if (!Array.isArray(page?.data)) return `the sessions in ${path} could not be listed`
        for (const raw of page.data as Array<{ time?: { busy?: unknown; idle?: unknown } }>) {
          const busy = typeof raw.time?.busy === "number" ? raw.time.busy : undefined
          const idle = typeof raw.time?.idle === "number" ? raw.time.idle : undefined
          if (busy !== undefined && (idle === undefined || busy > idle)) return `a session is running in ${path}`
        }
        const next = page.cursor?.next
        if (!next) return undefined
        query = { cursor: next }
      }
      return `the sessions in ${path} span more pages than are read`
    } catch {
      return `the sessions in ${path} could not be listed`
    }
  }

  /**
   * Whether `path` may be removed by delivery right now: {@link holdAtBase}, then what the sessions
   * last reported as running ({@link runningBlock}).
   */
  const holdAt = async (repo: Repository, common: string | null, path: string): Promise<string | undefined> =>
    (await holdAtBase(repo, common, path)) ?? (await runningBlock(path))

  /** A denial recorded for `path`, or records that cannot be read, read fresh from `common`. */
  const landingBlockAt = (common: string | null, path: string): string | undefined => {
    if (common === null) return "the git common directory could not be resolved"
    const listed = listLandings(common)
    if (listed.unreadable) return "the landing records could not be read"
    if ([...deniedInMemory.values()].includes(canonicalDirectory(path)) || deniedWorktrees.has(canonicalDirectory(path))) {
      return "cleanup was denied; an explicit delivery_cleanup re-arms it"
    }
    if (landingsFor(listed.records, path).some((entry) => entry.denied !== undefined)) {
      return "cleanup was denied; an explicit delivery_cleanup re-arms it"
    }
    return undefined
  }

  /**
   * The hold and the denials for `worktree`, both read after the one observation of the common
   * directory. What the sessions reported as running is read last, after the session listing, its own
   * lookups and a final synchronous re-read, with no wait after it.
   */
  const holdCheckAt = async (repo: Repository, common: string | null, worktree: string, hold?: StoreHold, spellings: readonly string[] = []): Promise<string | undefined> =>
    (await holdAtBase(repo, common, worktree)) ?? landingBlockAt(common, worktree) ?? (await runningBlock(worktree, hold, spellings))

  /**
   * The last look before the removal call itself (claims, holds, sessions, denials), read fresh. The
   * common directory is observed first, so no Git wait sits between these reads and the removal: a
   * session that starts or a denial recorded during such a wait would go unseen.
   */
  const holdCheck = async (repo: Repository, worktree: string): Promise<string | undefined> => holdCheckAt(repo, await commonOf(repo), worktree)

  /**
   * `CleanupDeps.proofSection` in `repo`: the lock {@link sectionIn} takes, alone, around a second reading
   * of proofs that refused without it, so a refusal is never the sight of another remover's removal
   * part-way. Refuses (does not throw) when the lock cannot be taken.
   */
  const proofIn =
    (repo: Repository) =>
    async <T>(worktree: string, read: () => Promise<T>): Promise<T | CleanupFailure> => {
      const common = await commonOf(repo)
      if (common === null) return { ok: false, reason: UNRESOLVED_COMMON }
      const outcome = await lockedWorktreeRead(common, worktree, { sessionID: "delivery", now, ...deps.lock }, read)
      if (outcome.locked) return outcome.value
      return { ok: false, reason: `worktree.held: observed ${outcome.reason}, expected no competing remover; nothing was removed` }
    }

  /**
   * The removal boundary every delivery remover goes through (explicit, inline, retry), in `repo`:
   * the same on-disk lock `subagent-worktree` takes, then, under it and after every proof, the last
   * look at claims, running work, sessions and denials, then the removal itself. Refuses (does not
   * throw) when anything holds.
   */
  const sectionIn =
    (repo: Repository, hold?: StoreHold) =>
    async (worktree: string, run: () => Promise<CleanupFailure | RemovalFacts>): Promise<CleanupFailure | RemovalFacts> => {
      const common = await commonOf(repo)
      if (common === null) return { ok: false, reason: UNRESOLVED_COMMON }
      const outcome = await lockedWorktreeRemoval(common, worktree, { sessionID: "delivery", now, ...deps.lock }, {
        recheck: () => holdCheck(repo, worktree),
        // The last look of `run` takes the running-reports lease (the worktree's lock is held, so always in that order); it is let go when `run` ends.
        remove: async () => {
          if (hold !== undefined) hold.active = true
          try {
            return await run()
          } finally {
            if (hold !== undefined) hold.active = false
            await releaseStore(hold)
          }
        },
      })
      if (outcome.removed) return outcome.value
      return { ok: false, reason: `worktree.held: observed ${outcome.reason}, expected no owner, hold, denial or competing remover; nothing was removed` }
    }

  /**
   * The removal dependencies every delivery remover passes to `cleanupDelivery`, bound to `repo`. The
   * worktree goes first. Then the lane's own sessions move to the repository's canonical checkout, so
   * none is left pointing at a directory that is gone ("Location not found"). The lane is every
   * session below the roots delivery knows for the worktree (the sessions passed in, and every landing
   * record's) that sits in the worktree or below it. It is discovered after the removal: the host
   * still lists and reads such a session, and a session created while the worktree was being removed
   * is found too. The roots and the worktree's canonical path are taken just before the removal, while
   * the path still resolves. A failed read or move is reported with the result and never fails the cleanup.
   */
  const removalIn = (repo: Repository, ...sessionIDs: ReadonlyArray<string | undefined>) => {
    if (!repo.foreign) warm()
    // SAFETY: the host's session client has the lane methods `LaneClient` names; a missing one fails the lane read, which holds.
    const client = ctx.session as unknown as LaneClient
    let roots: string[] = []
    let forms: string[] = []
    const hold: StoreHold = { active: false, lease: undefined }
    // What the last final check looked at, for the synchronous check right before the dispatch.
    let checkedCommon: string | null = null
    let checkedWorktree: string | undefined
    return {
      proofSection: proofIn(repo),
      // A removal that ran without a proven absence moves no session (`afterRemoval` is skipped), so its lane
      // roots are recorded for the pass that later finds the worktree gone. The removal's lock is held around the
      // whole removal, record included: that pass takes it too, so it never decides from a record not yet written.
      removalSection: async (worktree: string, run: () => Promise<CleanupFailure | RemovalFacts>): Promise<CleanupFailure | RemovalFacts> => {
        const common = await commonOf(repo)
        if (common === null) return { ok: false, reason: UNRESOLVED_COMMON }
        const outcome = await lockedRemoval(common, worktree, { sessionID: "delivery", now, ...deps.lock }, () =>
          sectionIn(repo, hold)(worktree, async () => {
            const facts = await run()
            const record = unprovenRemoval(facts, worktree, roots, forms, now())
            if (record === undefined || !facts.ok) return facts
            try {
              writeRemoval(common, record)
              return facts
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error)
              return { ...facts, unfinished: [...facts.unfinished, `the removal of ${worktree} could not be recorded, so its lane's sessions will not be moved home later: ${reason}`] }
            }
          }),
        )
        if (outcome.locked) return outcome.value
        return { ok: false, reason: `worktree.held: observed ${outcome.reason}, expected no competing remover; nothing was removed` }
      },
      finalCheck: async (worktree: string, spellings: readonly string[] = []): Promise<string | undefined> => {
        const common = await commonOf(repo)
        checkedCommon = common
        checkedWorktree = worktree
        const held = await holdCheckAt(repo, common, worktree, hold, spellings)
        if (held !== undefined) return held
        const recorded = common === null ? [] : landingsFor(listLandings(common).records, worktree).map((entry) => entry.sessionID)
        roots = [...new Set([...sessionIDs, ...recorded].filter((id): id is string => typeof id === "string"))]
        forms = [...new Set([worktree, canonicalDirectory(worktree), ...spellings, ...spellings.map(canonicalDirectory)])]
        return undefined
      },
      // The check made synchronously right before the removal is dispatched, with nothing awaited between it and the call.
      // A denial (in memory or on disk) is read again with the unsettled reports, after every Git await. Synchronous.
      beforeRemoval: (): string | undefined => stuck(forms) ?? (checkedWorktree === undefined ? undefined : landingBlockAt(checkedCommon, checkedWorktree)),
      afterRemoval: async (worktree: string): Promise<string[]> => {
        const lane = await laneSessionsIn(client, roots, forms.length === 0 ? [worktree] : forms)
        return moveLaneHome(client, lane, canonicalCheckout((await commonOf(repo)) ?? undefined, repo.cwd))
      },
    }
  }

  /** What `authorizeExplicit` records denials, re-arms and ownership in, for `repo`. */
  const explicitIn = (repo: Repository) => ({ deny: denyIn(repo), arm: armIn(repo), ownership: (path: string) => ownership(path, repo) })

  /**
   * One other repository's coordination, bound to the common directory it was identified by: its
   * denials, re-arms, ownership, removal section and removal dependencies, and its host registry.
   */
  const repositoryCoordination = (identity: RepositoryIdentity) => {
    const repo = repositoryAt(identity)
    return {
      ...explicitIn(repo),
      section: sectionIn(repo),
      removalFor: (...sessionIDs: ReadonlyArray<string | undefined>) => removalIn(repo, ...sessionIDs),
      host: () => projectHost(identity.root),
      observe: repo.observe,
    }
  }

  /**
   * `CleanupDeps.coordinate`: another repository's coordination, for a cleanup that runs in its
   * clone. The clone must still resolve to the common directory it was identified by. With `ask`
   * (an explicit call) a refused prompt is recorded as a denial there, and an authorized one re-arms it.
   */
  const coordinateWith =
    (sessionIDs: ReadonlyArray<string | undefined>, explicit?: { ask: (request: ExplicitRequest) => Promise<void>; sessionID: string }) =>
    async (identity: RepositoryIdentity): Promise<Coordination | CleanupFailure> => {
      const coordination = repositoryCoordination(identity)
      if ((await coordination.observe()) === null) {
        return {
          ok: false,
          reason: `repo.common: observed ${JSON.stringify(identity.root)} not resolving to ${JSON.stringify(identity.common)}, expected the clone to keep the common directory it was identified by; nothing was removed`,
        }
      }
      return {
        ...coordination.removalFor(...sessionIDs),
        host: coordination.host(),
        ...(explicit === undefined
          ? {}
          : { authorize: (request: ExplicitRequest) => authorizeExplicit(coordination, explicit.ask, explicit.sessionID, request, emit) }),
      }
    }

  /** `authorize` and the removal dependencies for an explicit `delivery_cleanup` call, in whichever repository it names. */
  const explicit = (ask: (request: ExplicitRequest) => Promise<void>, sessionID: string) => ({
    authorize: (request: ExplicitRequest) => authorizeExplicit(explicitIn(own), ask, sessionID, request, emit),
    ...removalIn(own, sessionID),
    coordinate: coordinateWith([sessionID], { ask, sessionID }),
  })

  /**
   * Drop landing records in `repo`, only on positive evidence: the record's own receipt is readable
   * and is cleaned or superseded by a readable later one. A denial is never dropped here (an
   * authorized re-arm clears it first). If the receipt directory is missing or unreadable, or the
   * receipt cannot be parsed, nothing is deleted.
   */
  const gcIn = async (repo: Repository): Promise<boolean> => {
    const recorded = await landings(repo)
    if (recorded.common === null || recorded.unreadable) return false
    for (const entry of recorded.byReceipt.values()) {
      // A cheap look first; the decision is made again, under the lock, from the record and receipts as they are then.
      if (entry.denied !== undefined || !(await dropEvidence(repo, entry.receiptId))) continue
      await dropLanding(repo, recorded.common, entry)
    }
    return true
  }

  /**
   * Drop `entry`'s receipts that are settled, or that `finished` names (a cleanup that just succeeded),
   * from the registry. The target's landing records are collected first, because once the registration
   * is gone nothing else would find them; records that could not all be read keep the registration for a
   * later pass. A failure is reported and keeps it too. An entry with no receipt list (older) is left to
   * the count rule.
   */
  const settleClone = async (sessionKey: string, entry: CloneEntry, finished: ReadonlySet<string> = new Set(), scan?: PassListing) => {
    if (entry.receiptIds === undefined) return
    const directory = resolve(receiptDirectory(env, entry.key))
    const settled = new Set(entry.receiptIds.filter((id) => finished.has(id) || receiptSettled(directory, id, (error) => warnListFailed(entry.key, error))))
    if (settled.size === 0) return
    try {
      const repo = await cloneAt(entry)
      if (repo === null || !(await gcIn(repo))) {
        console.error(`delivery: landing records of ${entry.repo ?? entry.root} could not all be read; keeping its clone registration`)
        return
      }
      // Another receipt of that repository (one this session never registered) may still need the
      // clone to be found: keep the registration while any receipt is pending, or cannot be listed.
      // `listReceipts` reads a directory it cannot open as an empty one, so the directory is read first.
      let pendingLeft = false
      try {
        readdirSync(directory)
      } catch {
        pendingLeft = true
      }
      if (!pendingLeft) {
        try {
          // The pass's listing may only retain: a pending receipt in it keeps the registration. Absence is never taken
          // from it (another process may have landed since), so unregistering needs a listing read just now.
          const stillPending = (listing: LandingReceipt[]) => pendingReceipts(listing).some((receipt) => !settled.has(receipt.receiptId))
          pendingLeft = scan !== undefined && stillPending(scan.read(directory))
          if (!pendingLeft) pendingLeft = stillPending(scan === undefined ? (deps.listReceipts ?? listReceipts)(directory) : scan.read(directory, true))
        } catch (error) {
          warnListFailed(entry.key, error)
          pendingLeft = true
        }
      }
      if (pendingLeft) return
      const known = registered.get(entry.key)
      const left = known === undefined ? null : withoutReceipts(known, settled)
      if (left === null) registered.delete(entry.key)
      else registered.set(entry.key, left)
      await settleReceipts(env, sessionKey, entry.key, settled)
    } catch (error) {
      console.error(`delivery: clone registry gc failed for ${entry.repo ?? entry.root}`, error)
    }
  }

  /** {@link settleClone} for every registration of the session's repository. */
  const gcClones = async (scan?: PassListing) => {
    const mine = own.veto() ?? (await own.observe())
    if (mine === null) return
    let listed: CloneEntry[]
    try {
      listed = registryEntries(mine.key)
    } catch (error) {
      console.error("delivery: the clone registry could not be read; no clone is settled", error)
      return
    }
    const entries = new Map(listed.map((entry) => [entry.key, entry]))
    for (const [key, entry] of registered) entries.set(key, mergeClone(entries.get(key), entry))
    for (const entry of entries.values()) if (entry.key !== mine.key) await settleClone(mine.key, entry, undefined, scan)
  }

  /** {@link gcIn} for the session's repository, the clones with pending receipts, and `receipt`'s repository; then the registry. */
  const gc = async (receipt?: LandingReceipt) => {
    const repos = [own]
    try {
      repos.push(...(await clones()))
    } catch (error) {
      console.error("delivery: the clones could not be listed", error)
    }
    const named = receipt === undefined ? null : await repositoryOf(receipt)
    if (named?.foreign === true && !repos.some((repo) => repo.cwd === named.cwd)) repos.push(named)
    for (const repo of repos) await gcIn(repo)
    await gcClones()
  }

  /**
   * The already-gone path of a pass, for `worktree`: the sessions a recorded removal proves are the
   * lane's move home, once the worktree is proven gone (unregistered and absent on disk at every path of
   * `removalTargets`), and the record is dropped after that one attempt. All of it runs under the removal's
   * lock, the one its remover holds until the record is written; a lock that is busy defers the whole
   * decision (`keep`), so a remover still at work is never read as "no record". A record that cannot be
   * used yet is kept and reported. With no record nothing moves, and it is reported when a landing record
   * (`landed`) is about to be dropped. A failure is reported, keeps the record and never ends the pass.
   */
  const moveGoneLane = async (repo: Repository, worktree: string, receipt: { key: string; receiptId: string }, landed: boolean): Promise<GoneLaneMove["action"]> => {
    const common = await commonOf(repo)
    const fields = { receiptId: receipt.receiptId, repo: receipt.key, worktree }
    // A failed lookup is not "no record": the decision waits for a pass that can read the removal's state.
    if (common === null) {
      warnOnce(`gone-lane:${receipt.key}/${receipt.receiptId}:unresolved`, "the lane's sessions of a gone worktree were not moved home yet", { ...fields, reason: "the git common directory could not be resolved" })
      return "keep"
    }
    try {
      // Tried once: a remover holds this lock through its whole removal, and the pass must not wait on that.
      const outcome = await lockedRemoval(common, worktree, { sessionID: "delivery", now, ...deps.lock, waitMs: 0 }, async (): Promise<GoneLaneMove["action"]> => {
        const recorded = readRemoval(common, worktree)
        const absence =
          recorded.kind === "present" ? await worktreeAbsence(repo.cwd, removalTargets(worktree, recorded.value), deps.cleanup?.run, observationMs) : "unknown"
        const decision = goneLaneMove(worktree, recorded, absence)
        if (decision.action !== "move") {
          if (decision.action === "keep" || landed) {
            warnOnce(`gone-lane:${receipt.key}/${receipt.receiptId}:${decision.reason}`, "the lane's sessions of a gone worktree were not moved home", { ...fields, reason: decision.reason })
          }
          return decision.action
        }
        // SAFETY: the host's session client has the lane methods `LaneClient` names; a missing one fails the lane read, which is reported.
        const client = ctx.session as unknown as LaneClient
        const lane = await laneSessionsIn(client, decision.roots, decision.worktrees)
        const notes = await moveLaneHome(client, lane, canonicalCheckout(common, repo.cwd))
        removeRemoval(common, worktree)
        if (notes.length > 0) warnOnce(`gone-lane:${receipt.key}/${receipt.receiptId}:moved`, "the lane's sessions of a gone worktree were not all moved home", { ...fields, reason: notes.join("; ") })
        return "move"
      })
      if (outcome.locked) return outcome.value
      warnOnce(`gone-lane:${receipt.key}/${receipt.receiptId}:locked`, "the lane's sessions of a gone worktree were not moved home yet: its removal is in progress", { ...fields, reason: outcome.reason })
      return "keep"
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      warnOnce(`gone-lane:${receipt.key}/${receipt.receiptId}:${reason}`, "the lane's sessions of a gone worktree were not moved home", { ...fields, reason })
      return "keep"
    }
  }

  /** One pass over `repo`'s pending receipts for a finished turn of `sessionID`. */
  const runIn = async (repo: Repository, sessionID: string, idle: boolean, scan?: PassListing): Promise<Set<string>> => {
    /** The receipts this pass found done: their worktree is gone, or the cleanup just succeeded. */
    const finished = new Set<string>()
    const key = await repo.key()
    if (key === null) return finished
    const directory = resolve(receiptDirectory(env, key))
    let pending: LandingReceipt[]
    try {
      // Read fresh when the pass starts on this repository; the pass's later scans of it reuse this read.
      pending = pendingReceipts(scan === undefined ? (deps.listReceipts ?? listReceipts)(directory) : scan.read(directory, true))
    } catch (error) {
      // Nothing is cleaned in this repository until the directory can be listed again (for example, past the listing cap).
      warnListFailed(key, error)
      return finished
    }
    const idOf = (receipt: Pick<LandingReceipt, "receiptId">) => `${key}/${receipt.receiptId}`
    const recorded = await landings(repo)
    await gcIn(repo)
    // A worktree that is gone is done, whatever the window holds.
    const present: LandingReceipt[] = []
    // Worktrees whose recorded lane this pass moved: another receipt of the same worktree finds no record left.
    const movedLanes = new Set<string>()
    for (const receipt of pending) {
      if (receipt.worktree.path !== null && !existsSync(receipt.worktree.path)) {
        doneIds.add(idOf(receipt))
        const landing = recorded.byReceipt.get(receipt.receiptId)
        const gone = resolve(receipt.worktree.path)
        const landed = landing !== undefined && landing.denied === undefined && !movedLanes.has(gone)
        const lane = await moveGoneLane(repo, receipt.worktree.path, { key, receiptId: receipt.receiptId }, landed)
        if (lane === "move") movedLanes.add(gone)
        // A kept record keeps the receipt unsettled, and its landing record, so a clone's registration survives for the
        // pass that moves it; that pass drops the landing record.
        if (lane === "keep") continue
        finished.add(receipt.receiptId)
        // Gone is evidence the worktree is done, but never erases a denial.
        if (recorded.common !== null && landing?.denied === undefined) {
          await dropLanding(repo, recorded.common, { receiptId: receipt.receiptId, worktree: receipt.worktree.path }, false)
        }
      } else if (!doneIds.has(idOf(receipt))) present.push(receipt)
    }
    // Lane ownership is read for every candidate the window's filter looks at, before it runs.
    const laneOwned = new Set<string>()
    for (const receipt of present) {
      if (recorded.byReceipt.get(receipt.receiptId)?.denied !== undefined || deniedInMemory.has(idOf(receipt))) continue
      if (receipt.worktree.path === null) continue
      const owned = await ownership(receipt.worktree.path, repo)
      if (owned.owner === "none") continue
      laneOwned.add(receipt.receiptId)
      if (owned.owner === "unknown") {
        warnOnce(`owner:${idOf(receipt)}:${owned.reason}`, "cleanup of a landed receipt is skipped: its worktree's owner is unknown", { receiptId: receipt.receiptId, repo: key, reason: owned.reason })
      }
    }
    const window = selectWindow(present, {
      // Denied and lane-owned receipts need no attempt; they must not take a slot.
      skip: (receipt) =>
        recorded.byReceipt.get(receipt.receiptId)?.denied !== undefined ||
        deniedInMemory.has(idOf(receipt)) ||
        laneOwned.has(receipt.receiptId),
      lastAttempt: (receipt) => attemptedAt.get(idOf(receipt)),
      limit,
    })
    for (const receipt of window) {
      if (disposed) return finished
      attemptedAt.set(idOf(receipt), now())
      const path = resolve(directory, `${receipt.receiptId}.json`)
      const meta = recorded.byReceipt.get(receipt.receiptId)
      const recentlyTried = now() - (retriedAt.get(idOf(receipt)) ?? Number.NEGATIVE_INFINITY) < RETRY_WINDOW_MS
      const worktree = receipt.worktree.path as string
      const hold = await holdAt(repo, await commonOf(repo), worktree)
      if (hold !== undefined && /could not|span more/.test(hold)) {
        warnOnce(`hold:${idOf(receipt)}:${hold}`, "cleanup of a landed receipt is held: the worktree's state could not be established", { receiptId: receipt.receiptId, repo: key, reason: hold })
      }
      const beads = hold !== undefined || recentlyTried ? "unknown" : await ledgerState(receipt, repo.cwd, path, deps.cleanup?.run, undefined, observationMs, deps.observe)
      const decision = pendingCleanupAction(receipt, {
        worktreeGone: false,
        done: doneIds.has(idOf(receipt)),
        hold,
        beads,
        recentlyTried,
        landingSession: meta?.sessionID === sessionID,
        idle,
        nudged: meta?.nudged === true,
        denied: false,
      })
      if (decision.action === "nudge") {
        const sent = await ctx.session.synthetic({ sessionID, text: nudgeText(receipt, path, repo.foreign ? repo.cwd : undefined) } as never).then(
          () => true,
          () => false,
        )
        if (sent && meta) await markNudged(receipt.receiptId, meta.worktree, repo)
      } else if (decision.action === "retry") {
        retriedAt.set(idOf(receipt), now())
        let result: CleanupResult
        // A cleanup may add a continuation receipt: whatever happens, the pass's listing of this directory is stale.
        scan?.forget(directory)
        try {
          // `finalCheck` re-checks ownership after the proofs and before the removal. Another repository's
          // receipt is cleaned in its own clone, under that repository's coordination.
          result = repo.foreign
            ? await cleanupDelivery({ receipt: path, repo: receipt.repo.nameWithOwner, repoPath: repo.cwd }, cwd, {
                env,
                gitlabHosts: deps.gitlabHosts,
                coordinate: coordinateWith([sessionID, meta?.sessionID]),
                ...deps.cleanup,
              })
            : await cleanupDelivery({ receipt: path }, cwd, {
                env,
                gitlabHosts: deps.gitlabHosts,
                host: deps.host(),
                ...removalIn(own, sessionID, meta?.sessionID),
                ...deps.cleanup,
              })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          scan?.forget(directory)
          warnOnce(`retry-threw:${idOf(receipt)}:${reason}`, "the cleanup retry of a landed receipt failed", { receiptId: receipt.receiptId, repo: key, error: reason })
          continue
        }
        scan?.forget(directory)
        // A refusal says what is missing, once per reason; a later turn end tries again.
        if (!result.ok) {
          warnOnce(`retry-refused:${idOf(receipt)}:${result.reason}`, "the cleanup retry of a landed receipt was refused", {
            receiptId: receipt.receiptId,
            repo: key,
            reason: result.reason,
          })
        }
        if (result.ok && result.partlyRemoved) {
          // A removal that stopped part-way needs a person: it is not retried here (every rerun would
          // refuse the half-removed tree), its landing record stays, and the session is told.
          doneIds.add(idOf(receipt))
          await ctx.session.synthetic({ sessionID, text: partlyRemovedText(receipt, result.report.skipped) } as never).catch(() => {})
        } else if (result.ok) {
          doneIds.add(idOf(receipt))
          if (result.alreadyCleaned) {
            // Another remover took the worktree after this pass saw it: its record is decided under its lock, as a gone worktree's is.
            const gone = resolve(worktree)
            const lane = await moveGoneLane(repo, worktree, { key, receiptId: receipt.receiptId }, meta !== undefined && meta.denied === undefined && !movedLanes.has(gone))
            if (lane === "move") movedLanes.add(gone)
            if (lane === "keep") continue
          }
          // A removal that went unproven left its lane for the pass that finds the worktree gone: the receipt is not settled yet.
          // The result says so even when this pass's first lookup of the common directory failed and no record could be read.
          const unproven = result.recoveryPending || (recorded.common !== null && readRemoval(recorded.common, worktree).kind !== "missing")
          if (!unproven) finished.add(receipt.receiptId)
          if (recorded.common !== null && recorded.byReceipt.get(receipt.receiptId)?.denied === undefined) {
            await dropLanding(repo, recorded.common, { receiptId: receipt.receiptId, worktree }, false)
          }
        }
      }
    }
    return finished
  }

  /** One pass over the session's repository, then over each clone it landed into that has pending receipts. */
  const run = async (sessionID: string, idle: boolean) => {
    passRunning = true
    try {
      // A hung removal keeps the pass (and its lease) going; `warnOnce` arms a timer that flushes what is noted meanwhile.
      await runAll(sessionID, idle, createPassListing(deps.listReceipts))
    } finally {
      passRunning = false
      clearWarnTimer()
      warnBatch.flush()
    }
  }

  const runAll = async (sessionID: string, idle: boolean, scan: PassListing) => {
    await runIn(own, sessionID, idle, scan)
    const mine = own.veto() ?? (await own.observe())
    if (mine !== null) {
      let entries: CloneEntry[] = []
      try {
        entries = cloneEntries(mine.key)
      } catch (error) {
        console.error("delivery: the clones could not be listed; none is cleaned", error)
      }
      for (const entry of entries) {
        if (disposed) return
        const repo = await cloneAt(entry)
        if (repo === null) continue
        await settleClone(mine.key, entry, await runIn(repo, sessionID, idle, scan), scan)
      }
    }
    await gcClones(scan)
  }

  /** `work`, or undefined once `ms` have passed: the hook returns, and the pass goes on in the chain. */
  const boundedBy = async (work: Promise<unknown>, ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound =
      deps.bound?.(ms) ??
      new Promise<void>((done) => {
        timer = setTimeout(done, ms)
      })
    try {
      await Promise.race([work, bound])
    } finally {
      clearTimeout(timer)
    }
  }

  const retryNow = (sessionID: string, idle: boolean) =>
    disposed
      ? Promise.resolve()
      : serial(async () => {
          if (retryOn("pass")) await retryUnsettled()
          return run(sessionID, idle)
        }).catch((error) => console.error("delivery: pending cleanup failed", error))

  /** Debounced per session: `succeeded` and `idle` for one turn are one pass. */
  const schedule = (sessionID: string, idle: boolean) => {
    if (disposed) return
    if (idle) pendingIdle.add(sessionID)
    if (timers.has(sessionID)) return
    timers.set(
      sessionID,
      setTimeout(() => {
        timers.delete(sessionID)
        void retryNow(sessionID, pendingIdle.delete(sessionID))
      }, debounceMs),
    )
  }

  const handleEvent = (raw: unknown): Promise<void> | undefined => {
    const event = raw as { type?: string; data?: { sessionID?: unknown } }
    if (event.type === "shell.created") {
      noteShellCreated(raw as Parameters<typeof noteShellCreated>[0])
      return undefined
    }
    const sessionID = event.data?.sessionID
    if (typeof sessionID !== "string") return undefined
    if (event.type === "session.idle") schedule(sessionID, true)
    // A deleted session runs nothing: its report goes, and so does any failure to record one.
    else if (event.type === "session.deleted") return forgetSession(sessionID)
    else if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") schedule(sessionID, false)
    return undefined
  }

  /**
   * What the host says about a session: where it works, that it does not have it, or (a failed or
   * unanswered lookup) nothing. A lookup that never settles must not keep a removal waiting, so it is bounded.
   */
  const sessionState = (id: string): Promise<JobLookup> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<JobLookup>((done) => {
      timer = setTimeout(() => done({ state: "unknown" }), sessionLookupMs)
    })
    const lookup = Promise.resolve()
      .then(() => ctx.session.get({ sessionID: id } as never))
      .then(
        (session): JobLookup => ({ state: "at", directory: (session as { location?: { directory?: string } } | undefined)?.location?.directory }),
        (error): JobLookup => (isSessionNotFound(error, id) ? { state: "missing" } : { state: "unknown" }),
      )
    return Promise.race([lookup, bound]).finally(() => clearTimeout(timer))
  }

  /**
   * Why a removal of the worktree whose path is `forms` must wait for a session whose report is not on disk, or undefined.
   * A mark holds every worktree, except one whose write has failed {@link UNWRITABLE_AFTER} times in a row: that one is
   * judged by its own jobs, as a report of this server with no session lookup, so a job whose command names the worktree,
   * whose recorded start directory is in it, or whose location is unknown holds. A deletion being recorded, or no
   * worktree in hand, holds every one. Synchronous.
   */
  const stuck = (forms: readonly string[] = []): string | undefined => {
    for (const [id, mark] of unsettled) {
      if (forms.length > 0 && mark.deleting === undefined && mark.failed && mark.failures >= UNWRITABLE_AFTER) {
        const clock = reportClock()
        const report: StoredReport = { sessionID: id, jobs: mark.jobs, at: mark.at, pid: process.pid, host: clock.host, instance: clock.instance, gen: mark.gen, mtimeMs: clock.now }
        if (reportBlock([report], forms, () => ({ state: "unknown" }), clock, canonicalDirectory) === undefined) continue
      }
      return `the running work of ${id} could not be recorded (${mark.reason}); held until it reports again or is deleted`
    }
    return undefined
  }

  const reportClock = (): ReportClock => ({ now: (deps.fileNow ?? Date.now)(), host: hostname(), instance: activation, alive: processAlive })

  /**
   * What the sessions reported as running keeps `worktree`, or undefined. The reports are read, the
   * sessions they name looked up, and the reports read again after the lookups, with those same lookups:
   * a report that arrived meanwhile and names a session not looked up holds. A session that could not
   * record its last report (`unsettled`), or a store that cannot be read or written, holds too.
   *
   * With a removal's `hold` the last read is taken under the store's lease, which `hold` keeps until
   * the removal section ends: no report is written meanwhile (its writer waits), and the lookups are
   * made again for each report that changed since the first read, so the decision uses fresh ones.
   */
  const runningBlock = async (worktree: string, hold?: StoreHold, spellings: readonly string[] = []): Promise<string | undefined> => {
    // A report whose write was refused is written again first: storage may be back.
    if (hold?.lease === undefined && retryOn("check")) await retryUnsettled()
    const forms = [...new Set([worktree, canonicalDirectory(worktree), ...spellings, ...spellings.map(canonicalDirectory)])]
    const early = stuck(forms)
    if (early !== undefined) return early
    // The lease of a removal in an earlier section is let go first: the order is the worktree's lock, the registry, then each root.
    if (hold?.active === true) await releaseStore(hold)
    // The same judgment as the lane owner's (`reportsBlockRemoval`): the anchor, the registered roots, and also this server's own
    // reports root and its configured receipts root, which may be undiscoverable. A reader limited to one of them could miss a live report.
    const checked = await reportsBlockRemoval({
      root: deps.discoveryRoot ?? receiptDirectory(env),
      extraRoots: [reportsRoot(), receiptDirectory(env)],
      forms,
      lookup: sessionState,
      canonical: canonicalDirectory,
      now: deps.fileNow ?? Date.now,
      instance: activation,
      holdLease: hold?.active === true,
      lease: leaseOptions(),
      // The idle hook may mark a session unsettled while the sessions are awaited (it needs no lease): read last, after every await.
      settled: () => stuck(forms),
    })
    if (checked.kind === "blocked") {
      console.error(`delivery: cleanup of ${worktree} is held: ${checked.reason}`)
      return checked.reason
    }
    if (hold !== undefined && checked.lease !== undefined) hold.lease = checked.lease
    return undefined
  }

  /**
   * A shell job's start directory, when this Location saw the call that started it; the host's list carries none.
   * Kept in the report and in the session's unsettled mark.
   */
  const startedIn = (job: BackgroundJob): { cwd?: string; placeUnknown?: true } => {
    if (job.kind !== "shell" || job.sessionID === undefined || job.shellID === undefined) return {}
    const key = shellKey(job.sessionID, job.shellID)
    const cwd = shellDirectories.get(key)
    if (cwd !== undefined) return { cwd }
    // Its result named the shell and its created event has not joined: the owner's directory says nothing about where it runs.
    return awaitingCreated.get(job.shellID) === key ? { placeUnknown: true } : {}
  }

  /**
   * Mark the session's report as not recorded, before anything is awaited; returns the mark's generation. The report
   * is the snapshot's jobs plus the jobs of the last one that are gone from it: those stay, marked ended, for
   * {@link GRACE_MS}, because the host marks a job cancelled before its shell has exited.
   */
  const beginReport = (sessionID: string, background: ReadonlyArray<BackgroundJob>, placement: "place" | "keep" = "place"): number => {
    const gen = ++generation
    const at = now()
    // Only an idle snapshot places shells. Any other writer ("keep") carries the jobs as the last report held them, cwd or unplaced mark and all.
    const current: ReportJob[] =
      placement === "keep"
        ? background.map((job) => ({ ...job }))
        : background.map((job) => ({
            kind: job.kind,
            ...(job.sessionID === undefined ? {} : { sessionID: job.sessionID }),
            ...(job.childSessionID === undefined ? {} : { childSessionID: job.childSessionID }),
            ...(job.shellID === undefined ? {} : { shellID: job.shellID }),
            ...(job.command === undefined ? {} : { command: job.command }),
            ...startedIn(job),
          }))
    const present = new Set(current.map(jobKey))
    const kept: ReportJob[] = []
    for (const job of reported.get(sessionID) ?? []) {
      if (present.has(jobKey(job))) {
        endedMono.delete(endKey(sessionID, job)) // it is running again
        continue
      }
      const ended: ReportJob = job.endedAt === undefined ? { ...job, endedAt: at } : job
      if (job.endedAt === undefined) endedMono.set(endKey(sessionID, ended), mono())
      if (endedFor(sessionID, ended) < GRACE_MS) kept.push(ended)
      else endedMono.delete(endKey(sessionID, ended))
    }
    const jobs = [...current, ...kept]
    if (jobs.length === 0) reported.delete(sessionID)
    else reported.set(sessionID, jobs)
    lastGen.set(sessionID, gen)
    unsettled.set(sessionID, { gen, at: stamp(), reason: "its report is still waiting to be written", failed: false, failures: 0, jobs })
    return gen
  }

  const startTimer = (run: () => void | Promise<void>, ms: number): (() => void) => {
    if (deps.graceTimer !== undefined) return deps.graceTimer(run, ms)
    const timer = setTimeout(() => void run(), ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  }

  /**
   * After a report with ended jobs was written, set the one timer that ends their window: nothing else need happen for
   * the hold to lift (another session's idle hook, a pass or a check would, but none is certain to come).
   */
  const scheduleExpiry = (sessionID: string, jobs: ReadonlyArray<ReportJob>): void => {
    graceTimers.get(sessionID)?.()
    graceTimers.delete(sessionID)
    if (disposed) return
    const left = jobs.flatMap((job) => (job.endedAt === undefined ? [] : [GRACE_MS - endedFor(sessionID, job)]))
    if (left.length === 0) return
    graceTimers.set(sessionID, startTimer(() => expireGrace(sessionID), Math.max(0, Math.min(...left))))
  }

  /** Set the timer of an expiry that failed again, later; one per session, and none after disposal. */
  const rearmExpiry = (sessionID: string, attempt: number): void => {
    if (disposed || graceTimers.has(sessionID)) return
    graceTimers.set(sessionID, startTimer(() => expireGrace(sessionID, attempt), backoffMs(attempt)))
  }

  /**
   * Whoever ran the retry of a snapshot owns the timer after it: a timer that fired while that retry was in flight returned
   * and is gone, so a failure sets the next one (never none while the report is unwritten).
   */
  const rearmIfFailed = (sessionID: string, gen: number, attempt = 1): void => {
    const after = unsettled.get(sessionID)
    if (after !== undefined && after.gen === gen && after.failed) rearmExpiry(sessionID, attempt)
  }

  /**
   * The timer's work: the same retry and clear paths as the triggers, under the lease and the usual generation rules.
   * A lease that cannot be taken, or a write that fails, sets the next timer (`attempt` counts the failures in a row).
   */
  const expireGrace = async (sessionID: string, attempt = 0): Promise<void> => {
    graceTimers.delete(sessionID)
    if (disposed) return
    // A newer report makes an older deletion's token obsolete: it is dropped before the timer picks its branch, so the newer report is retried.
    const stale = pendingDeletes.get(sessionID)
    if (stale !== undefined && (lastGen.get(sessionID) ?? 0) > stale) {
      pendingDeletes.delete(sessionID)
      settleDelete(sessionID, stale)
    }
    const token = pendingDeletes.get(sessionID)
    if (token !== undefined) {
      try {
        const done = await underStore(() => removeDeleted(sessionID, token))
        settleDelete(sessionID, token)
        if (done && pendingDeletes.get(sessionID) === token) pendingDeletes.delete(sessionID)
        if (done && lastGen.get(sessionID) === token) lastGen.delete(sessionID)
      } catch (error) {
        console.error(`delivery: could not remove the report of deleted session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`)
        if (pendingDeletes.get(sessionID) === token) rearmExpiry(sessionID, attempt + 1)
      }
      return
    }
    const entry = unsettled.get(sessionID)
    // A write in flight arms its own timer when it commits.
    if ((entry !== undefined && !entry.failed) || retrying.has(sessionID)) return
    retrying.add(sessionID)
    try {
      let gen: number
      if (entry === undefined) {
        // The jobs still running stay as they are; the ended ones whose window is over go, and the rest keep their marks.
        gen = beginReport(sessionID, (reported.get(sessionID) ?? []).filter((job) => job.endedAt === undefined), "keep")
      } else {
        gen = entry.gen
        entry.failed = false
        entry.reason = "its report is being written again"
      }
      await recordHolds(sessionID, gen)
      rearmIfFailed(sessionID, gen, attempt + 1)
    } finally {
      retrying.delete(sessionID)
    }
  }

  /**
   * The idle hook's `background` list, kept as the session's one report on disk. The write is the
   * hook's first step, under the store's lease: no git, registry or receipt work comes before it. An
   * empty list is the session's own word that nothing of it runs: its report is deleted. The session's
   * `unsettled` entry, set by {@link beginReport}, goes only when this generation's write or clear
   * succeeds; a failure (a lease that cannot be taken included) sets its reason and keeps it.
   */
  const recordHolds = async (sessionID: string, gen: number): Promise<void> => {
    const entry = unsettled.get(sessionID)
    if (entry === undefined || entry.gen !== gen || entry.deleting !== undefined) return
    const root = reportsRoot()
    const { at, jobs } = entry
    let committed = false
    try {
      committed = await underStore(() => {
        // Only the session's current report is written: a deleted session (no entry) has nothing to record, and
        // an older one is replaced by the newer one's own write.
        if (unsettled.get(sessionID)?.gen !== gen) return false
        // Only this activation's own file. After disposal a clear does nothing (it could lift a hold); a non-empty write
        // is still published, since a hold written late is harmless: it ends with the pid.
        if (jobs.length === 0) {
          if (disposed) return false
          clearReport(root, sessionID, activation)
        } else writeReport(root, { sessionID, jobs, at, pid: process.pid, host: hostname(), instance: activation, gen })
        return true
      })
      if (unsettled.get(sessionID)?.gen === gen) unsettled.delete(sessionID)
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      const mark = unsettled.get(sessionID)
      if (mark !== undefined && mark.gen === gen) {
        mark.reason = why
        mark.failed = true
        mark.failures += 1
      }
      console.error(`delivery: could not record the running work of ${sessionID}: ${why}`)
      return
    }
    // Only a write or clear that committed for the session's current snapshot moves its timer.
    if (committed) scheduleExpiry(sessionID, jobs)
  }

  /**
   * Write again every report whose write was refused, from its stored snapshot and under the same
   * generation rules (a newer report of the session, or its deletion, makes the retry write nothing).
   * Run at the start of every pass, before a removal's last look, and by any session's idle hook.
   */
  const retryUnsettled = async (except?: string): Promise<void> => {
    const due = [...unsettled].filter(([id, entry]) => entry.failed && entry.deleting === undefined && id !== except && !retrying.has(id))
    // Sessions whose every job has ended and whose window is over: their report is cleared by a snapshot of nothing.
    const lapsed = [...reported]
      .filter(([id, jobs]) => id !== except && !unsettled.has(id) && !pendingDeletes.has(id) && !retrying.has(id) && jobs.length > 0 && jobs.every((job) => job.endedAt !== undefined && endedFor(id, job) >= GRACE_MS))
      .map(([id]) => id)
    // Storage still refusing writes: a retry would only fail again, once per report.
    if ((due.length === 0 && lapsed.length === 0 && pendingDeletes.size === 0) || !reportsWritable(reportsRoot())) return
    const deletes = [...pendingDeletes].map(async ([id, token]) => {
      try {
        const done = await underStore(() => removeDeleted(id, token))
        settleDelete(id, token)
        if (done && pendingDeletes.get(id) === token) pendingDeletes.delete(id)
        if (done && lastGen.get(id) === token) lastGen.delete(id)
      } catch (error) {
        console.error(`delivery: could not remove the report of deleted session ${id}: ${error instanceof Error ? error.message : String(error)}`)
        if (pendingDeletes.get(id) === token) rearmExpiry(id, 1)
      }
    })
    await Promise.all([
      ...deletes,
      ...lapsed.map(async (id) => {
        retrying.add(id)
        try {
          const gen = beginReport(id, [], "keep")
          await recordHolds(id, gen)
          rearmIfFailed(id, gen)
        } finally {
          retrying.delete(id)
        }
      }),
      ...due.map(async ([id, entry]) => {
        retrying.add(id)
        entry.failed = false
        entry.reason = "its report is being written again"
        try {
          await recordHolds(id, entry.gen)
          rearmIfFailed(id, entry.gen)
        } finally {
          retrying.delete(id)
        }
      }),
    ])
  }

  /**
   * Remove this instance's report of a deleted session, under the lease; true when nothing is left to do for it.
   * Not when a newer incarnation of the session has begun here (it owns the file now), and not when the file on disk
   * is of a newer generation. A shell the session had running may still be running (the host marks its jobs cancelled
   * before the shell exits), so the jobs stay in the report, ended, until {@link GRACE_MS} after the deletion: false
   * until then, and the same triggers as the snapshots retry it. After disposal nothing is deleted.
   */
  const removeDeleted = (sessionID: string, token: number): boolean => {
    if (disposed || (lastGen.get(sessionID) ?? 0) > token) return true
    const t = now()
    const root = reportsRoot()
    // What this activation put on disk, not what it meant to: a snapshot that was never written holds nothing.
    const stored = readStored(reportFile(root, sessionID, activation))
    const before = stored.kind === "report" && stored.report.gen <= token ? stored.report.jobs : []
    const jobs = before.map((job): ReportJob => {
      if (job.endedAt !== undefined) return job
      const ended = { ...job, endedAt: t }
      endedMono.set(endKey(sessionID, ended), mono())
      return ended
    })
    if (jobs.some((job) => endedFor(sessionID, job) < GRACE_MS)) {
      const changed = jobs.some((job, index) => job !== before[index])
      if (changed) writeReport(root, { sessionID, jobs, at: stamp(), pid: process.pid, host: hostname(), instance: activation, gen: token })
      // A retry that wrote nothing leaves the timer that is armed (the window's, or a backoff's) as it is.
      if (changed || !graceTimers.has(sessionID)) scheduleExpiry(sessionID, jobs)
      return false
    }
    removeReport(root, sessionID, activation, token)
    reported.delete(sessionID)
    forgetEnds(sessionID)
    graceTimers.get(sessionID)?.()
    graceTimers.delete(sessionID)
    return true
  }

  /** The deletion's end of the session's jobs is on disk (or there was nothing to end): the session's deletion mark goes. */
  const settleDelete = (sessionID: string, token: number): void => {
    if (unsettled.get(sessionID)?.deleting === token) unsettled.delete(sessionID)
  }

  /** A deleted session runs nothing: its snapshots in flight write nothing. Its file goes under the lease, or is retried with the session's generation as the token. */
  const forgetSession = async (sessionID: string): Promise<void> => {
    // Until the end of the session's jobs is on disk its work is unknown (the host may already say the session is gone, and a
    // report of a session it does not have is skipped): the mark is set at once, synchronously, and a removal holds on it.
    const token = lastGen.get(sessionID) ?? 0
    forgetShells(sessionID, [])
    unsettled.set(sessionID, { gen: ++generation, at: stamp(), reason: "its deletion is still being recorded", failed: false, failures: 0, jobs: [], deleting: token })
    pendingDeletes.set(sessionID, token)
    try {
      const done = await underStore(() => removeDeleted(sessionID, token))
      settleDelete(sessionID, token)
      if (done && pendingDeletes.get(sessionID) === token) pendingDeletes.delete(sessionID)
      if (done && lastGen.get(sessionID) === token) lastGen.delete(sessionID)
    } catch (error) {
      console.error(`delivery: could not remove the report of deleted session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const registrations: Array<{ dispose: () => Promise<void> }> = []
  let watching: { stop: () => void } | undefined

  const start = async () => {
    watching = watchEvents<unknown>({
      subscribe: (signal) =>
        ctx.event
          .subscribe({ types: ["session.execution.succeeded", "session.execution.failed", "session.idle", "session.deleted", "shell.created"], signal } as never)
          [Symbol.asyncIterator](),
      handle: handleEvent,
      warn: (message, fields) => console.warn(`delivery: ${message}`, fields),
      label: "pending cleanup",
      ...deps.watch,
    })
    try {
      registrations.push(
        await ctx.session.hook(
          "experimental.idle" as never,
          (async (input: { sessionID: string; background?: ReadonlyArray<BackgroundJob> }) => {
            // Marked before anything is awaited, written first, before any git, registry or receipt work; never throws: an unsettled report is a hold, never a removal.
            const gen = beginReport(input.sessionID, input.background ?? [])
            forgetShells(input.sessionID, input.background)
            await recordHolds(input.sessionID, gen)
            if (retryOn("idle")) await retryUnsettled(input.sessionID)
            await boundedBy(retryNow(input.sessionID, true), deps.idlePassMs ?? IDLE_PASS_MS)
          }) as never,
        ),
      )
    } catch {
      // The hook is experimental; events cover its absence.
    }
    // Where each shell starts; without these hooks every shell's location is unknown, which holds every worktree.
    registrations.push(await ctx.tool.hook("execute.after", (event) => bindShell({ ...event, result: "result" in event ? event.result : undefined })))
  }

  let disposal: Promise<void> | undefined
  /**
   * Once only. Every queued write, retry and delete of this activation sees `disposed` under the lease and does
   * nothing. Disposal removes no report: background work outlives the plugin, and its files expire by their own rules.
   */
  const dispose = (): Promise<void> =>
    (disposal ??= (async () => {
      disposed = true
      clearWarnTimer()
      warnBatch.flush("dispose")
      watching?.stop()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const cancel of graceTimers.values()) cancel()
      graceTimers.clear()
      for (const registration of registrations.reverse()) await registration.dispose()
      await boundedBy(chain, deps.disposeWaitMs ?? DISPOSE_WAIT_MS)
    })())

  /** Wait for scheduled and running passes; for tests. */
  const settle = async () => {
    await new Promise((done) => setTimeout(done, 0)) // let a queued event reach the handler
    while (timers.size > 0) await new Promise((done) => setTimeout(done, debounceMs + 1))
    await chain
  }

  return {
    start,
    dispose,
    prime,
    record,
    /** How many sessions have an unsettled report; for tests (it must not grow with deletions). */
    unsettledCount: () => unsettled.size,
    /** How many deleted sessions still have a report to remove; for tests. */
    pendingDeleteCount: () => pendingDeletes.size,
    deny: denyIn(own),
    arm: armIn(own),
    markNudged: (receiptId: string, worktree: string) => markNudged(receiptId, worktree),
    ownership: (path: string) => ownership(path),
    ownershipFor,
    section: sectionIn(own),
    removalFor: (...sessionIDs: ReadonlyArray<string | undefined>) => removalIn(own, ...sessionIDs),
    explicit,
    coordinate: (...sessionIDs: ReadonlyArray<string | undefined>) => coordinateWith(sessionIDs),
    repositoryCoordination,
    gc,
    retryNow,
    handleEvent,
    settle,
  }
}
