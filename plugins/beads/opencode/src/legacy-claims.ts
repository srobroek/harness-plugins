/**
 * Moving a resumed session's live claims from its pre-upgrade actor to its host-qualified one.
 *
 * bd refuses `bd close` and `bd heartbeat` unless the assignee equals `BD_ACTOR`. A session
 * resumed across the upgrade that added the host to actors holds its earlier claims under the
 * old actor, so bd refuses its close. Each such claim is reassigned with bd's compare-and-set
 * (`bd update <id> --assignee <new> --if-assignee <old> --if-status in_progress`). bd has no
 * reassign that keeps the lease, so one `bd heartbeat` as the new holder takes it again under the
 * same write-lock hold. Another actor's `--claim`, a plain `--assignee` or `bd reclaim` cannot
 * take the bead in between: bd refuses all three while the bead is held.
 *
 * A claim moves only on positive evidence that this machine made it: bd records this node as the
 * lease's granting node, or this host's own session store recorded the exact old actor. An old
 * actor that also reads as one of this machine's host-qualified actors moves on no evidence.
 * A claim the session already holds without a lease is a move whose renewal never landed, and is
 * renewed on every scan.
 */

import { dirname } from "node:path"
import { legacyActor } from "@srobroek/opencode-lib/beads-host"
import { type BdRun, envelopeData, parseTrailingJson } from "./gate-admission.ts"
import { claimEnvironment } from "./release.ts"

/** One claim to reassign: bead `id`, held by `from`, moves to `to`. */
export type LegacyClaimMove = { id: string; from: string; to: string }

/** A claim `actor` holds in progress with no lease. */
export type PendingRenewal = { id: string; actor: string }

/** A pre-upgrade claim left where it is. `retry` is true when a later scan may decide otherwise. */
export type RefusedClaim = LegacyClaimMove & { reason: string; retry: boolean }

/** What proves a pre-upgrade claim is this session's on this machine, besides bd's granting node. */
export type LegacyEvidence = {
  /** Pre-upgrade actors this host's own session store recorded for this session. */
  recorded: readonly string[]
  /** Whether claims under `<old actor>/...` (the session's descendants) are candidates too. */
  descendants: boolean
}

export type LegacyClaimPlan = { moves: LegacyClaimMove[]; refused: RefusedClaim[]; renewals: PendingRenewal[] }

/** The bd call that lists every in-progress bead in a store. */
export const listInProgressArgs = (): string[] => ["list", "--status", "in_progress", "--limit", "0", "--json"]

/** The bd call that moves one claim, only while `from` still holds it in progress. */
export const reassignArgs = (move: LegacyClaimMove): string[] => [
  "update",
  move.id,
  "--assignee",
  move.to,
  "--if-assignee",
  move.from,
  "--if-status",
  "in_progress",
]

const nonblank = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined)

/** Whether `rows` holds a pre-upgrade claim under `legacy` whose lease names a granting node. */
function needsNode(rows: readonly unknown[], legacy: string): boolean {
  return rows.some((row) => {
    const record = row as Record<string, unknown> | null
    const assignee = record?.assignee
    if (typeof assignee !== "string" || (assignee !== legacy && !assignee.startsWith(`${legacy}/`))) return false
    return nonblank(record?.lease_granted_node) !== undefined
  })
}

/** Why a pre-upgrade claim under `assignee` must stay, or `undefined` when the evidence says it is this machine's. */
function refusal(
  assignee: string,
  granted: string | undefined,
  node: string | undefined,
  host: string,
  recorded: readonly string[],
): Pick<RefusedClaim, "reason" | "retry"> | undefined {
  if (assignee.split("/")[1] === host) return { reason: `the actor without a host also reads as an actor of this machine (${host})`, retry: false }
  if (granted === undefined)
    return recorded.includes(assignee) ? undefined : { reason: "bd recorded no granting node, and this machine kept no record of that actor", retry: false }
  if (node === undefined) return { reason: `bd names ${granted} as the granting node, and this machine's bd node id could not be read`, retry: true }
  if (granted !== node) return { reason: `bd names ${granted} as the granting node, not ${node === "" ? "this unnamed node" : node}`, retry: false }
  return undefined
}

/**
 * Which in-progress rows move from `actor`'s pre-upgrade actor to `actor`, which stay, and which
 * `actor`'s session holds without a lease. `node` is bd's replica id on this machine (`""` when none
 * is set), or `undefined` when it could not be read.
 */
export function planLegacyClaims(rows: unknown, actor: string, host: string, node: string | undefined, evidence: LegacyEvidence): LegacyClaimPlan {
  const plan: LegacyClaimPlan = { moves: [], refused: [], renewals: [] }
  const legacy = legacyActor(actor, host)
  if (legacy === undefined || !Array.isArray(rows)) return plan
  const under = (assignee: string, base: string) => assignee === base || (evidence.descendants && assignee.startsWith(`${base}/`))
  for (const row of rows as Array<Record<string, unknown> | null>) {
    if (row === null || typeof row !== "object" || typeof row.id !== "string" || row.status !== "in_progress") continue
    const assignee = row.assignee
    if (typeof assignee !== "string") continue
    if (under(assignee, actor)) {
      if (nonblank(row.lease_expires_at) === undefined) plan.renewals.push({ id: row.id, actor: assignee })
      continue
    }
    if (!under(assignee, legacy)) continue
    const move = { id: row.id, from: assignee, to: `${actor}${assignee.slice(legacy.length)}` }
    const refused = refusal(assignee, nonblank(row.lease_granted_node), node, host, evidence.recorded)
    if (refused === undefined) plan.moves.push(move)
    else plan.refused.push({ ...move, ...refused })
  }
  return plan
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

/**
 * bd's replica id on this machine, as bd stamps it on a lease: `BEADS_NODE_ID`, else the per-machine
 * `node_id` config, else `""`. `undefined` when the config could not be read.
 */
export async function effectiveNodeId(run: BdRun, cwd: string, deadline: number, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const fromEnv = nonblank(env.BEADS_NODE_ID)
  if (fromEnv !== undefined) return fromEnv
  const read = await run(cwd, ["config", "get", "node_id", "--json"], deadline, env)
  if (!("output" in read)) return undefined
  const value = (envelopeData(parseTrailingJson(read.output)) as { value?: unknown } | null)?.value
  return typeof value === "string" ? value.trim() : undefined
}

/**
 * Runs `task` with one embedded write-lock hold on the store `env` names, passing a bd runner that
 * joins it. Returns why the hold could not be taken.
 */
export type StoreHold = (cwd: string, env: NodeJS.ProcessEnv, deadline: number, task: (run: BdRun) => Promise<void>) => Promise<string | undefined>

export type LegacyClaimMigration = {
  /** Claims bd reassigned to their host-qualified actor. */
  moved: LegacyClaimMove[]
  /** Leaseless claims of the session whose lease was taken again. */
  renewed: PendingRenewal[]
  /** Pre-upgrade claims left with their old actor, and why. */
  refused: RefusedClaim[]
  /** A reassign or renewal that did not land, and why; a later scan tries again. */
  failures: Array<{ id: string; actor: string; failure: string }>
  /** Why the store could not be listed, when it could not. */
  failure?: string
}

/** Whether a later scan has nothing left to do: every claim moved or renewed, or was refused for good. */
export function migrationSettled(migration: LegacyClaimMigration): boolean {
  return migration.failure === undefined && migration.failures.length === 0 && migration.refused.every((claim) => !claim.retry)
}

/**
 * Move every claim {@link planLegacyClaims} accepts in `store` to its host-qualified actor, and
 * renew every lease a move dropped. Every `bd` call shares `deadline`.
 */
export async function migrateLegacyClaims(input: {
  actor: string
  host: string
  store: string
  run: BdRun
  deadline: number
  base: NodeJS.ProcessEnv
  evidence: LegacyEvidence
  /** Holds the store across one reassign and its renewal; the default takes no hold. */
  hold?: StoreHold
}): Promise<LegacyClaimMigration> {
  const { actor, host, store, run, deadline, base, evidence } = input
  const hold: StoreHold = input.hold ?? (async (_cwd, _env, _deadline, task) => void (await task(run)))
  const result: LegacyClaimMigration = { moved: [], renewed: [], refused: [], failures: [] }
  const legacy = legacyActor(actor, host)
  if (legacy === undefined) return result
  const cwd = dirname(store)
  const listEnv = claimEnvironment({ actor, store }, base)
  const listed = await run(cwd, listInProgressArgs(), deadline, listEnv)
  if (!("output" in listed)) return { ...result, failure: listed.failure }
  const rows = envelopeData(parseTrailingJson(listed.output))
  if (!Array.isArray(rows)) return { ...result, failure: "bd list returned malformed data" }
  const node = needsNode(rows, legacy) ? await effectiveNodeId(run, cwd, deadline, listEnv) : ""
  const plan = planLegacyClaims(rows, actor, host, node, evidence)
  result.refused = plan.refused
  const renew = async (held: BdRun, claim: PendingRenewal, env: NodeJS.ProcessEnv): Promise<string | undefined> => {
    let failure: string | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      const renewed = await held(cwd, ["heartbeat", claim.id], deadline, env)
      if ("output" in renewed) return undefined
      failure = renewed.failure
    }
    return failure
  }
  for (const move of plan.moves) {
    const env = claimEnvironment({ actor: move.to, store }, base)
    const unheld = await hold(cwd, env, deadline, async (held) => {
      const reassigned = await held(cwd, reassignArgs(move), deadline, env)
      if (!("output" in reassigned)) {
        result.failures.push({ id: move.id, actor: move.from, failure: reassigned.failure })
        return
      }
      result.moved.push(move)
      const failure = await renew(held, { id: move.id, actor: move.to }, env)
      if (failure !== undefined) result.failures.push({ id: move.id, actor: move.to, failure: `reassigned, but the lease was not renewed: ${failure}` })
    })
    if (unheld !== undefined) result.failures.push({ id: move.id, actor: move.from, failure: unheld })
  }
  for (const claim of plan.renewals) {
    const failure = await renew(run, claim, claimEnvironment({ actor: claim.actor, store }, base))
    if (failure === undefined) result.renewed.push(claim)
    else result.failures.push({ id: claim.id, actor: claim.actor, failure: `the lease was not renewed: ${failure}` })
  }
  return result
}

/**
 * One line on what a migration moved, renewed or could not move, or `undefined` when there is
 * nothing to say. A store bd could not list says nothing here: the session goes on, and the next
 * scan tries again.
 */
export function legacyMigrationNotice(migration: LegacyClaimMigration, actor: string): string | undefined {
  const parts: string[] = []
  if (migration.moved.length > 0)
    parts.push(`moved ${migration.moved.map((move) => move.id).join(", ")} from the actor without a host to ${actor}`)
  if (migration.renewed.length > 0) parts.push(`renewed the lease of ${migration.renewed.map((claim) => claim.id).join(", ")}`)
  for (const claim of migration.refused)
    parts.push(
      `${claim.id} stays with ${claim.from}: ${claim.reason}. If this machine made that claim, move it with \`bd update ${claim.id} --assignee ${claim.to} --if-assignee ${claim.from} --if-status in_progress\`, then \`bd heartbeat ${claim.id}\` as ${claim.to}`,
    )
  for (const { id, actor: holder, failure } of migration.failures) parts.push(`${id} (held by ${holder}): ${failure}`)
  return parts.length === 0 ? undefined : `Beads claims from before actors named the host: ${parts.join("; ")}`
}
