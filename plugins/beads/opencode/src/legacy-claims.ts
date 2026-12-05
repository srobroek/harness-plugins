/**
 * Moving a resumed session's live claims from its pre-upgrade actor to its host-qualified one.
 *
 * bd refuses `bd close` and `bd heartbeat` unless the assignee equals `BD_ACTOR`. A session
 * resumed across the upgrade that added the host to actors holds its earlier claims under the
 * old actor, so bd refuses its close. Each such claim is reassigned with bd's compare-and-set
 * (`bd update <id> --assignee <new> --if-assignee <old>`). The reassign clears the lease, so
 * one `bd heartbeat` as the new holder takes it again.
 *
 * Only this session's own pre-upgrade actor ({@link legacyActor} of its actor on this host) and
 * its descendants' are matched. A lease bd recorded as granted by another node is left alone.
 */

import { dirname } from "node:path"
import { legacyActor } from "@srobroek/opencode-lib/beads-host"
import { type BdRun, envelopeData, parseTrailingJson } from "./gate-admission.ts"
import { claimEnvironment } from "./release.ts"

/** One claim to reassign: bead `id`, held by `from`, moves to `to`. */
export type LegacyClaimMove = { id: string; from: string; to: string }

/** The bd call that lists every in-progress bead in a store. */
export const listInProgressArgs = (): string[] => ["list", "--status", "in_progress", "--limit", "0", "--json"]

/**
 * The in-progress beads in `rows` that `actor`'s session or a descendant claimed before actors
 * named the host, each with the host-qualified actor it moves to. A row whose
 * `lease_granted_node` names a node other than `host` was granted elsewhere and is skipped.
 */
export function legacyClaimMoves(rows: unknown, actor: string, host: string): LegacyClaimMove[] {
  const legacy = legacyActor(actor, host)
  if (legacy === undefined || !Array.isArray(rows)) return []
  const moves: LegacyClaimMove[] = []
  for (const row of rows as Array<Record<string, unknown> | null>) {
    if (row === null || typeof row !== "object" || typeof row.id !== "string" || row.status !== "in_progress") continue
    const assignee = row.assignee
    if (typeof assignee !== "string" || (assignee !== legacy && !assignee.startsWith(`${legacy}/`))) continue
    const granted = row.lease_granted_node
    if (typeof granted === "string" && granted !== "" && granted !== host) continue
    moves.push({ id: row.id, from: assignee, to: `${actor}${assignee.slice(legacy.length)}` })
  }
  return moves
}

/** `entries` (tracked claims or leases) with each one a move reassigned in `store` under its new actor. */
export function withMovedClaims<T extends { id: string; actor: string | null; store: string | null }>(
  entries: Record<string, T>,
  store: string,
  moves: readonly LegacyClaimMove[],
): Record<string, T> {
  const next: Record<string, T> = {}
  for (const [key, entry] of Object.entries(entries)) {
    const move = entry.store === store ? moves.find((candidate) => candidate.id === entry.id && candidate.from === entry.actor) : undefined
    next[key] = move === undefined ? entry : { ...entry, actor: move.to }
  }
  return next
}

export type LegacyClaimMigration = {
  /** Claims bd reassigned to their host-qualified actor. */
  moved: LegacyClaimMove[]
  /** Moves that lost the compare-and-set, failed in bd, or were reassigned without a renewed lease, and why. */
  failures: Array<{ move: LegacyClaimMove; failure: string }>
  /** Why the store could not be listed, when it could not. */
  failure?: string
}

/**
 * Reassign every claim {@link legacyClaimMoves} finds in `store` to its host-qualified actor.
 * Each reassigned claim gets one lease renewal as that actor. Every `bd` call shares `deadline`.
 */
export async function migrateLegacyClaims(input: {
  actor: string
  host: string
  store: string
  run: BdRun
  deadline: number
  base: NodeJS.ProcessEnv
}): Promise<LegacyClaimMigration> {
  const { actor, host, store, run, deadline, base } = input
  const result: LegacyClaimMigration = { moved: [], failures: [] }
  if (legacyActor(actor, host) === undefined) return result
  const cwd = dirname(store)
  const listed = await run(cwd, listInProgressArgs(), deadline, claimEnvironment({ actor, store }, base))
  if (!("output" in listed)) return { ...result, failure: listed.failure }
  const rows = envelopeData(parseTrailingJson(listed.output))
  if (!Array.isArray(rows)) return { ...result, failure: "bd list returned malformed data" }
  for (const move of legacyClaimMoves(rows, actor, host)) {
    const env = claimEnvironment({ actor: move.to, store }, base)
    const reassigned = await run(cwd, ["update", move.id, "--assignee", move.to, "--if-assignee", move.from], deadline, env)
    if (!("output" in reassigned)) {
      result.failures.push({ move, failure: reassigned.failure })
      continue
    }
    result.moved.push(move)
    const renewed = await run(cwd, ["heartbeat", move.id], deadline, env)
    if (!("output" in renewed)) result.failures.push({ move, failure: `reassigned, but the lease was not renewed: ${renewed.failure}` })
  }
  return result
}

/**
 * One line on what a migration moved or could not move, or `undefined` when it moved nothing. A store
 * bd could not list says nothing here: the session start goes on, and its end still lists both actors.
 */
export function legacyMigrationNotice(migration: LegacyClaimMigration, actor: string): string | undefined {
  const parts: string[] = []
  if (migration.moved.length > 0)
    parts.push(`moved ${migration.moved.map((move) => move.id).join(", ")} from the actor without a host to ${actor}`)
  for (const { move, failure } of migration.failures) parts.push(`${move.id} (held by ${move.from}): ${failure}`)
  return parts.length === 0 ? undefined : `Beads claims from before actors named the host: ${parts.join("; ")}`
}
