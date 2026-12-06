// Sessions of a lane whose worktree delivery removes. Once the directory is gone a session that
// still points at it fails with "Location not found", so the lane's own sessions are moved home to
// the canonical checkout. Only the lane is touched: its root sessions and their descendants, never
// a project-wide listing. The host still lists and reads such sessions (only booting their location
// fails), so the lane is discovered after the removal and a session created during it is found too.
//
// Failure contract: nothing here fails a cleanup. Every problem (a session that could not be read
// or moved, a listing that was incomplete) comes back as a note for the cleanup result.
//
// A removal that ran but could not prove the worktree absent moves nothing. It records the lane
// roots instead (`unprovenRemoval`), and a later pass that proves the worktree gone moves the lane
// from that record (`goneLaneMove`).

import {
  insideDirectory,
  isSessionNotFound,
  type LaneSessionClient,
  type LaneSessions,
  laneSessions,
  moveSessionsHome,
} from "@srobroek/opencode-lib/session-lanes"
import { canonicalDirectory, type Read, type RemovalRecord } from "@srobroek/opencode-lib/worktree-claims"
import type { Absence, CleanupFailure, RemovalFacts } from "./cleanup.ts"

export type LaneClient = LaneSessionClient & { get: (input: { sessionID: string }) => Promise<unknown> }

/** The lane's sessions in the worktree, and what could not be read about the rest. */
export type LaneFound = LaneSessions & { problems: string[] }

const reasonOf = (error: unknown): string => {
  try {
    const text = error instanceof Error ? error.message : String(error)
    return text === "" ? "read failed" : text
  } catch {
    return "read failed"
  }
}

// The sessions below `roots` (the roots included) whose location is one of `worktrees` (the
// worktree's path in every form it may be recorded in) or inside one. A session that does not
// exist is dropped. Any other read failure leaves it out, makes the answer incomplete and is named
// in `problems`; so does a failed listing, through `complete`.
export async function laneSessionsIn(client: LaneClient, roots: readonly string[], worktrees: readonly string[]): Promise<LaneFound> {
  const ids: string[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  let complete = true
  for (const root of roots) {
    const lane = await laneSessions(client, root)
    if (!lane.complete) complete = false
    for (const id of lane.ids) {
      if (seen.has(id)) continue
      seen.add(id)
      let session: unknown
      try {
        session = await client.get({ sessionID: id })
      } catch (error) {
        if (isSessionNotFound(error, id)) continue
        complete = false
        problems.push(`session ${id} could not be read: ${reasonOf(error)}`)
        continue
      }
      const directory = (session as { location?: { directory?: unknown } } | undefined)?.location?.directory
      if (typeof directory !== "string") continue
      const forms = [directory, canonicalDirectory(directory)]
      if (worktrees.some((worktree) => forms.some((form) => insideDirectory(form, worktree)))) ids.push(id)
    }
  }
  return { ids, complete, problems }
}

// Move `lane` to `destination`; one note per problem, none when every session moved. A session
// that no longer exists is not a problem.
export async function moveLaneHome(client: LaneClient, lane: LaneFound, destination: string): Promise<string[]> {
  const notes = [...lane.problems]
  for (const result of await moveSessionsHome(client, lane.ids, destination)) {
    if (result.status === "error") notes.push(`session ${result.id} could not be moved to ${destination}: ${result.reason}`)
  }
  if (!lane.complete) notes.push("the lane's sessions were listed incompletely; some may still point at the removed worktree")
  return notes
}

/**
 * What a removal leaves for a later pass. A removal that ran without proving the worktree absent
 * moves no session, so its lane roots and the worktree's spellings (both from the final check) are
 * recorded, with the physical worktree it verified. Undefined when nothing ran, or when the absence is
 * proven and the move follows. Pure.
 */
export function unprovenRemoval(
  facts: CleanupFailure | RemovalFacts,
  worktree: string,
  roots: readonly string[],
  worktrees: readonly string[],
  at: number,
): RemovalRecord | undefined {
  if (!facts.ok || (facts.registration === "absent" && facts.pathGone === "absent")) return undefined
  return { worktree, physicalTarget: facts.physicalTarget, roots: [...roots], worktrees: worktrees.length === 0 ? [worktree] : [...worktrees], removedAt: at }
}

/**
 * Every path a recorded removal's worktree must be gone at before its lane moves: the receipt's path, the physical
 * worktree the removal verified (a vanished symlinked parent hides it from the receipt's path), and each spelling. Pure.
 */
export function removalTargets(worktree: string, record: RemovalRecord): string[] {
  return [...new Set([worktree, record.physicalTarget, ...record.worktrees])]
}

/** What a later pass that finds a worktree gone does about its lane's sessions. */
export type GoneLaneMove =
  | { action: "move"; roots: string[]; worktrees: string[] }
  | { action: "keep"; reason: string }
  | { action: "none"; reason: string }

/**
 * `worktree` is gone from disk. With its recorded removal and a proven absence (at every path of
 * {@link removalTargets}), move the sessions the
 * record proves are the lane's (`move`). While the absence is unproven, or the record cannot be read,
 * keep the record for a later pass (`keep`). With no record nothing proves a lane, so nothing moves
 * (`none`). Pure.
 */
export function goneLaneMove(worktree: string, recorded: Read<RemovalRecord>, absence: Absence): GoneLaneMove {
  if (recorded.kind === "missing") {
    return {
      action: "none",
      reason: `no removal of ${worktree} with its lane's sessions is recorded (it was removed outside delivery, or before delivery recorded them), so no session can be proven to belong to it`,
    }
  }
  if (recorded.kind === "unreadable") return { action: "keep", reason: `the recorded removal of ${worktree} cannot be read (${recorded.reason})` }
  if (absence !== "absent") return { action: "keep", reason: `${worktree} is not proven gone (observed ${absence})` }
  return { action: "move", roots: recorded.value.roots, worktrees: recorded.value.worktrees }
}
