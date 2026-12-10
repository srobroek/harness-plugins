// The pi extension of delivery: one tool, `delivery_cleanup`, for an explicit call in the session's
// repository, or in another repository's clone named by `repo` with `repoPath` or `worktree`. It runs
// the OpenCode plugin's `cleanupDelivery` (`opencode/src/cleanup.ts`) with
// its proofs, removal and continuation receipt, under the on-disk worktree lock every delivery
// remover and `subagent-worktree` take (`@srobroek/opencode-lib/worktree-locks`). The input
// contract and the result text come from `opencode/src/cleanup-tool.ts`, which the OpenCode tool
// uses too.
//
// There is no retry, no background or post-land cleanup and no clone registry. A cleanup of another
// repository runs in that clone under the same coordination bound to its git common directory (its
// lane claims, holds and removal lock); a receipt or worktree of another repository named without
// `repo` is refused. Nothing here prompts, so a session without a UI (a
// subagent) runs it the same way; OMP's approval mode decides whether to ask before the call.
//
// The settings, the result form and the schema cast come from `./host.ts`, which `delivery_land`
// shares; only types and `getAgentDir` come from the host package.

import { mkdirSync } from "node:fs"
import { hostname } from "node:os"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { type HeldLease, holdLease } from "@srobroek/opencode-lib/lease-lock"
import { blockWithoutSessionLookup, runningLeaseFile } from "@srobroek/opencode-lib/running-reports"
import { processAlive } from "@srobroek/opencode-lib/subprocess"
import { canonicalDirectory, ownershipOf, readClaim } from "@srobroek/opencode-lib/worktree-claims"
import { holdsState, type LockOptions, lockedWorktreeRead, lockedWorktreeRemoval } from "@srobroek/opencode-lib/worktree-locks"
import { ownershipDeferral } from "../opencode/src/auto-cleanup.ts"
import { type CleanupDeps, type CleanupFailure, cleanupDelivery, type DeliveryCleanupParams, type RemovalFacts } from "../opencode/src/cleanup.ts"
import {
  CLEANUP_ACTION,
  CLEANUP_INPUT,
  CLEANUP_OUTPUT,
  CleanupDeferred,
  type CleanupToolResult,
  cleanupToolResult,
  deferredToolResult,
  explicitDeferral,
} from "../opencode/src/cleanup-tool.ts"
import { type GitRunner, receiptDirectory, repositoryContext } from "../opencode/src/landing-receipt.ts"
import { callGitlabHosts, schema, toToolResult } from "./host.ts"

/** The lease owner written into the lock record. Diagnostic only: the lock is the same one every remover takes. */
const LOCK_OWNER = "delivery (pi)"

/** Why a retargeted cleanup stops when the clone's git common directory is no longer the one verified. */
export function commonDriftReason(root: string, verified: string, observed: string | null): string {
  return `worktree.held: observed the git common directory of ${JSON.stringify(root)} as ${JSON.stringify(observed)}, expected ${JSON.stringify(verified)}, the one verified when the cleanup was retargeted there; nothing was removed`
}

export const UNRESOLVED_COMMON =
  "worktree.held: observed the git common directory could not be resolved, expected a coordination store; nothing was removed"

export const DESCRIPTION =
  "Remove a landed PR's worktree and local branch in this repository after proving its landing receipt.\n" +
  "Explicit calls only: no retry and no background cleanup. Another repository needs repo with repoPath (a clone whose remote names it) or worktree; cleanup then runs in that clone, under its own lane claims, holds and lock. " +
  "Recomputes the ledger classification at the canonical root, " +
  "proves the PR merged at the recorded head from the receipt's own remote, checks every receipt bead is closed with metadata.merge_sha equal to the merge (read-only bd show), " +
  "and refuses the worktree it runs from, a dirty tree or unpushed commits, a worktree a lane claims or background work holds, and a receipt or worktree of another repository named without repo. " +
  "Under the worktree lock every delivery remover takes, it then removes the worktree (git worktree remove, no force), runs git branch -d, verifies four absences and writes a continuation receipt. It asks nothing."

/**
 * Why `worktree` may not be removed right now, or undefined: a lane claims it (or its claim cannot
 * be read), or background work recorded for it is running (or its records cannot be read or
 * written). Read under the worktree lock, which every writer of these records takes too.
 */
export function removalBlock(common: string, worktree: string, now: number): string | undefined {
  return ownershipDeferral(ownershipOf(readClaim(common, worktree))) ?? holdsState(common, worktree, now)
}

/** Test seams; a host passes none. */
export type PiCleanupDeps = {
  /** Further deps for `cleanupDelivery` (a runner, a clock, bounds, the environment); never the coordination or the signal. */
  cleanup?: Omit<CleanupDeps, "signal" | "proofSection" | "removalSection" | "authorize" | "coordinate">
  /** Lock options over the defaults (for example a shorter wait). */
  lock?: Partial<LockOptions>
  /** The Git reader behind the session repository's common directory. */
  observe?: GitRunner
  now?: () => number
  /** The user settings file whose `delivery` key may name GitLab hosts; a host passes none, so the default path is read. */
  settingsPath?: string
}

type SessionCoordination = Required<Pick<CleanupDeps, "proofSection" | "removalSection" | "finalCheck" | "authorize" | "coordinate">>

/**
 * The coordination of a cleanup in the session's repository at `cwd`. The proofs and the removal run
 * under the worktree's on-disk lock in the repository's git common directory; under it, before the
 * removal, the lane claim and the background-work records are read fresh. `authorize` prompts
 * nobody: it defers a worktree a lane owns to that owner. Another repository's clone (`coordinate`)
 * gets the same coordination, bound to that clone's root.
 */
export function sessionCoordination(
  cwd: string,
  deps: Pick<PiCleanupDeps, "lock" | "observe" | "now" | "cleanup"> = {},
  verified?: string,
): SessionCoordination {
  const now = deps.now ?? Date.now
  const lock: LockOptions = { sessionID: LOCK_OWNER, now, ...deps.lock }
  // Observed on every use, like the OpenCode plugin's: a checkout can move between calls.
  // A retargeted cleanup passes the common directory it verified; an observation that differs fails closed.
  const common = async (): Promise<{ dir: string } | { reason: string }> => {
    const observed = (await repositoryContext(cwd, deps.observe))?.commonDir ?? null
    if (verified !== undefined && observed !== verified) return { reason: commonDriftReason(cwd, verified, observed) }
    return observed === null ? { reason: UNRESOLVED_COMMON } : { dir: observed }
  }
  // The other verified spellings of the worktree (the receipt's own), handed over by the final check.
  let spellings: readonly string[] = []
  const receiptsRoot = () => receiptDirectory(deps.cleanup?.env ?? process.env)
  // The store's lease, taken at the final check (after the proofs, inside the worktree's lock) and kept until the removal ends.
  let inRemoval = false
  let lease: HeldLease | undefined
  const releaseLease = async () => {
    const held = lease
    lease = undefined
    await held?.release()
  }
  /**
   * What the OpenCode servers' running reports say about `worktree`, or undefined. Pi has no session
   * lookup: a job whose location cannot be established holds, and a report is live by its pid on this host.
   */
  const runningBlock = (worktree: string): string | undefined => {
    const forms = [...new Set([worktree, canonicalDirectory(worktree), ...spellings, ...spellings.map(canonicalDirectory)])]
    return blockWithoutSessionLookup(receiptsRoot(), forms, { now: now(), host: hostname(), alive: processAlive }, canonicalDirectory)
  }
  return {
    // Every verified spelling counts: git's registered path (`worktree`) and the receipt's own, raw and canonical.
    finalCheck: async (worktree, others = []) => {
      spellings = others
      if (inRemoval && lease === undefined) {
        mkdirSync(receiptsRoot(), { recursive: true })
        const taken = await holdLease(runningLeaseFile(receiptsRoot()), { owner: LOCK_OWNER, now, ...(deps.lock?.waitMs === undefined ? {} : { waitMs: deps.lock.waitMs }) })
        if (taken.kind === "failed") return `the running-work store lease could not be taken (${taken.reason}), so running work cannot be ruled out`
        lease = taken
      }
      const blocked = runningBlock(worktree)
      if (blocked !== undefined) await releaseLease()
      return blocked
    },
    proofSection: async (worktree, read) => {
      const resolved = await common()
      if ("reason" in resolved) return { ok: false, reason: resolved.reason }
      const { dir } = resolved
      const outcome = await lockedWorktreeRead(dir, worktree, lock, read)
      if (outcome.locked) return outcome.value
      return { ok: false, reason: `worktree.held: observed ${outcome.reason}, expected no competing remover; nothing was removed` }
    },
    removalSection: async (worktree, run) => {
      const resolved = await common()
      if ("reason" in resolved) return { ok: false, reason: resolved.reason }
      const { dir } = resolved
      const outcome = await lockedWorktreeRemoval(dir, worktree, lock, {
        recheck: async () => removalBlock(dir, worktree, now()),
        // The store's lease is taken by the final check, after the proofs, and let go here when the removal ends
        // (the order is always worktree lock, then lease): a report an OpenCode server writes meanwhile waits for it.
        remove: async (): Promise<CleanupFailure | RemovalFacts> => {
          inRemoval = true
          try {
            return await run()
          } finally {
            inRemoval = false
            await releaseLease()
          }
        },
      })
      if (outcome.removed) return outcome.value
      return { ok: false, reason: `worktree.held: observed ${outcome.reason}, expected no owner, hold or competing remover; nothing was removed` }
    },
    authorize: async ({ worktree }) => {
      // An unresolved or drifted common directory is refused by the removal section that follows.
      const resolved = await common()
      const deferred = "reason" in resolved ? undefined : explicitDeferral(ownershipOf(readClaim(resolved.dir, worktree)))
      if (deferred !== undefined) throw new CleanupDeferred(deferred)
    },
    coordinate: async ({ common: verified, root }) => {
      const { coordinate: _nested, ...bound } = sessionCoordination(root, deps, verified)
      return bound
    },
  }
}

/** One explicit cleanup in the session's repository at `cwd`, in the host-neutral result form. */
export async function runCleanup(
  params: DeliveryCleanupParams,
  cwd: string,
  signal: AbortSignal | undefined,
  deps: PiCleanupDeps = {},
  gitlabHosts: readonly string[] = [],
): Promise<CleanupToolResult> {
  try {
    const result = await cleanupDelivery(params, cwd, { ...deps.cleanup, gitlabHosts, signal, ...sessionCoordination(cwd, deps) })
    return cleanupToolResult(result)
  } catch (error) {
    if (error instanceof CleanupDeferred) return deferredToolResult(error.deferred)
    throw error
  }
}

/** OMP's approval tier for a tool (omp://approval-mode.md); pi ignores the key. */
export type CleanupTool = ToolDefinition & { approval: "exec" }

export function cleanupTool(deps: PiCleanupDeps = {}): CleanupTool {
  return {
    name: CLEANUP_ACTION,
    label: "Delivery: clean up a landed PR",
    description: DESCRIPTION,
    parameters: schema(CLEANUP_INPUT),
    outputSchema: schema(CLEANUP_OUTPUT),
    // It runs git, gh, glab and bd and removes a worktree, so OMP's approval mode governs it as exec.
    approval: "exec",
    execute: async (_id, params, signal, _onUpdate, ctx) =>
      toToolResult(await runCleanup(params as DeliveryCleanupParams, ctx.cwd, signal, deps, callGitlabHosts(ctx, deps.settingsPath))),
  }
}

export default function delivery(pi: ExtensionAPI): void {
  pi.registerTool(cleanupTool())
}
