/**
 * Pure rules for releasing a stopped writer's hold on a worktree, so a new writer can take it over.
 *
 * A release frees the writer's lane and claim; it never removes the worktree (only a landed lane is removed, by
 * `finalize`). It rests on the host's own session state, never on elapsed time alone: the writer's session is
 * deleted (or not found after a restart), archived and not running, idle (an interrupted run too) for a configured
 * time, or, for a manual release, interrupted by the release itself once it showed no activity for that time. A running writer is never
 * released, and neither is a dirty or unpushed worktree. Only the writer's parent, or one of that parent's
 * ancestors, may release it. A released child's lane and claim go to the next writer spawned into the worktree,
 * and the plugin refuses every later tool call and resume of the released child.
 */

import type { ChildState } from "./lane.ts"

const RELEASE_PREFIX = "release/"

export function releaseKey(child: string): string {
  return `${RELEASE_PREFIX}${child}`
}

/** A released writer, stored under `release/<child>`. */
export type Release = {
  child: string
  /** The worktree it was released from (its root, canonical). */
  directory: string
  /** The session that released it: the child's parent. */
  by: string
  at: number
  /** The worktree's HEAD when it was released. */
  head: string
  reason: string
  /** Audit only: the writer the worktree was handed to. Nothing reads it to decide anything. */
  to?: string
}

export function parseRelease(value: unknown): Release | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  for (const key of ["child", "directory", "by", "head"]) {
    if (typeof record[key] !== "string" || record[key] === "") return undefined
  }
  if (typeof record.at !== "number" || typeof record.reason !== "string") return undefined
  if (record.to !== undefined && typeof record.to !== "string") return undefined
  return value as Release
}

/** What `session.get` says about the writer. Times are epoch milliseconds. */
export type WriterState = {
  state: ChildState
  /** The child's parent: its session's `parentID`, or its lane's parent when the session is deleted. */
  owner?: string
  /** `time.busy`, `time.idle` and `time.updated` of the session, when it exists. */
  busy?: number
  idle?: number
  updated?: number
  /** The session's `outcome`: how its latest execution ended. */
  outcome?: string
  /** When a `subagent` call last admitted a resume of it (its lane's `resumedAt`). */
  resumed?: number
}

/**
 * The fence between a release and the writer's execution. A release first writes `releasing/<child>`, then reads the
 * writer's session state, and writes `release/<child>` only after that, while its marker is still fresh. Every
 * admission of the writer (a tool call, or a `subagent` call that resumes it) reads the marker first and the record
 * second. An admission that finds neither read before the marker was written, so the host already ran the writer
 * (it reports it busy) and the release refuses; one that finds the marker waits for the release to end.
 */
const RELEASING_PREFIX = "releasing/"
/** A marker older than this is a leftover of a release that crashed: admissions ignore it. */
export const RELEASING_STALE_MS = 60_000
/** A release writes its record only while its marker is younger than this, well inside `RELEASING_STALE_MS`. */
export const RELEASING_FRESH_MS = RELEASING_STALE_MS / 2

export function releasingKey(child: string): string {
  return `${RELEASING_PREFIX}${child}`
}

/** A release in progress, stored under `releasing/<child>`. `token` tells one release from another. */
export type Releasing = { child: string; token: string; at: number }

export function parseReleasing(value: unknown): Releasing | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.child !== "string" || typeof record.token !== "string" || typeof record.at !== "number") return undefined
  return value as Releasing
}

/** Whether a release marker still fences the writer at `now`. */
export function fences(marker: Releasing | undefined, now: number): marker is Releasing {
  return marker !== undefined && now - marker.at < RELEASING_STALE_MS
}

export type ReleaseFacts = {
  caller: string
  child: WriterState
  /** The owner's ancestors, nearest first: the sessions above the writer's parent. */
  ancestors?: readonly string[]
  now: number
  /** How long a writer must be idle (or, for a manual release, without activity before it is interrupted). */
  idleMs: number
  /** `manual`: the parent called `release`, which may interrupt a stale run. `spawn`: a new writer moves into the worktree. */
  mode: "manual" | "spawn"
  /** This release already interrupted the writer. */
  interrupted?: boolean
  /** Work recorded as holding the worktree (for example a merge in progress), or undefined when none is. */
  holds: string | undefined
  /** The worktree's state: uncommitted changes, and commits its upstream lacks (undefined without an upstream). */
  tree: { dirty: boolean; unpushed: number | undefined } | undefined
}

/** `interrupt`: everything else holds, but the writer still runs; interrupt it and decide again with `interrupted`. */
export type ReleaseDecision = { release: true; why: string } | { release: false; reason: string; interrupt?: true }

const minutes = (ms: number) => `${Math.max(1, Math.floor(ms / 60_000))} min`

/** The tree rules: no uncommitted or untracked changes, and an upstream that has every commit. */
function treeRefusal(tree: ReleaseFacts["tree"]): string | undefined {
  if (tree === undefined) return "cannot read the worktree"
  if (tree.dirty) return "the worktree has uncommitted changes; commit and push them, or discard them, first"
  if (tree.unpushed === undefined) return "the worktree's branch has no upstream; push it (git push -u) first"
  if (tree.unpushed > 0) return `the worktree has ${tree.unpushed} commit${tree.unpushed === 1 ? "" : "s"} not pushed to its upstream; push first`
  return undefined
}

/** A running writer: a manual release may interrupt it once it shows no activity for `idleMs`; nothing else releases it. */
function runningRefusal(facts: ReleaseFacts): { reason: string; interrupt?: true } {
  const { child, now, idleMs } = facts
  const last = child.updated ?? child.busy
  const quiet = last === undefined ? 0 : now - last
  if (facts.mode === "spawn") return { reason: "the writer is running" }
  if (facts.interrupted) {
    return { reason: "the host still reports the writer running after it was interrupted, so it may run in another server. Stop it there or delete its session, then release again" }
  }
  if (quiet >= idleMs) return { reason: `the writer shows no activity for ${minutes(quiet)}; interrupting it`, interrupt: true }
  return { reason: `the writer is running (last activity ${minutes(quiet)} ago); a release interrupts a run only after ${minutes(idleMs)} without activity. Stop it, or wait, then release again` }
}

/**
 * Whether the host's own session state shows that the writer stopped. Elapsed time never proves it alone: it
 * only bounds how long a stopped (idle) session must stay stopped, and when a manual release may interrupt a run.
 */
function stopped(facts: ReleaseFacts): { why: string } | { reason: string; interrupt?: true } {
  const { child, now, idleMs } = facts
  if (child.state === "deleted") return { why: "its session is deleted" }
  if (child.state === "unknown") return { reason: "cannot read session state; try again" }
  // A `subagent` call admitted a resume after the last run ended: the run it starts has not reached the host yet.
  if (child.resumed !== undefined && (child.idle === undefined || child.resumed > child.idle) && now - child.resumed < idleMs) {
    return { reason: `a resume of the writer was admitted ${minutes(now - child.resumed)} ago, so it is about to run. Wait for it to finish, then release again` }
  }
  // `session.get` reports an archived session as archived even while a run of it has not ended.
  const running = child.state === "running" || (child.busy !== undefined && (child.idle === undefined || child.busy > child.idle))
  if (running) return runningRefusal(facts)
  // A person archived it: a manual release needs no wait.
  if (child.state === "archived" && facts.mode === "manual") return { why: "its session is archived and not running" }
  // This release interrupted it after it showed no activity for `idleMs`, and the host now reports it idle.
  if (facts.mode === "manual" && facts.interrupted) return { why: "its run was interrupted and the host reports it idle" }
  // A session that never finished a run may be a spawn that has not started yet.
  if (child.idle === undefined) return { reason: "the writer has not finished a run yet" }
  // An interrupted run (`outcome: "interrupted"`) waits the same age as any other: a person may resume it.
  const idle = now - child.idle
  const word = child.state === "archived" ? "archived and idle" : child.outcome === "interrupted" ? "interrupted and idle" : "idle"
  if (idle >= idleMs) return { why: `its session has been ${word} for ${minutes(idle)}` }
  return { reason: `the writer has been ${word} for only ${minutes(idle)} of ${minutes(idleMs)}, so it may still be resumed. Wait, or archive its session, then release again` }
}

/**
 * Whether a writer child may be released from its worktree. The release frees the writer's hold (its lane and
 * claim go to the next writer); it never removes the worktree. All of these must hold:
 * - the host's session state shows the writer stopped (`stopped`): deleted, archived and not running, idle for
 *   `idleMs` (an interrupted run too), or (manual release only) interrupted by the release itself;
 * - the caller spawned it, or is one of its parent's ancestors;
 * - no work is recorded as holding the worktree;
 * - the worktree has no uncommitted or untracked changes, and an upstream that has every commit.
 * An unknown state, a running writer or a dirty or unpushed worktree is always refused, with the reason.
 */
export function decideRelease(facts: ReleaseFacts): ReleaseDecision {
  const { child } = facts
  if (child.state === "unknown") return { release: false, reason: "cannot read session state; try again" }
  const lineage = child.owner === undefined ? [] : [child.owner, ...(facts.ancestors ?? [])]
  if (!lineage.includes(facts.caller)) return { release: false, reason: "only the session that spawned the writer, or one of its parent sessions, can release it" }
  const state = stopped(facts)
  if ("reason" in state && !state.interrupt) return { release: false, reason: state.reason }
  if (facts.holds !== undefined) return { release: false, reason: `work is still running on the worktree: ${facts.holds}. Stop it or wait for it to finish` }
  const tree = treeRefusal(facts.tree)
  if (tree !== undefined) return { release: false, reason: tree }
  if ("reason" in state) return { release: false, reason: state.reason, interrupt: true }
  return { release: true, why: state.why }
}

