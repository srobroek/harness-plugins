/**
 * The adapter side of the `frontier` policy (spec: Gate > `frontier` policy; bead harness-plugins-srb9).
 * The pure engine (`engine/policy-frontier.ts`, `crowding.ts`, `knee.ts`) decides entry, dominance,
 * eviction, parent selection and the knee. This module keeps the frontier in the run state, turns rows
 * into oriented point estimates, names and moves the member branches `ratchet/<run>-m<N>`, and builds
 * the pick packet. It has no pi imports; its only side effect is `git branch`.
 */

import { execFileSync } from "node:child_process"
import type { FrontierConfig } from "./config.ts"
import { kneeMember } from "./engine/knee.ts"
import { dominates, type Member, rebuildFrontier, selectParentWithState, updateFrontier } from "./engine/policy-frontier.ts"
import type { Direction } from "./engine/rigor.ts"
import type { ResultRow } from "./engine/rows.ts"

/** A frontier member: the engine's point plus the commit it stands for. */
export type FrontierMember = Member & {
  /** The variant measured when the member joined (`v3`), or `baseline` for `m0`. */
  variant: string
  sha: string
  /** The variant whose rows hold the latest measurement: `variant` until a re-measurement, then `<variant>@r<round>`. */
  measured: string
  /** The gated round at which the member joined. */
  round: number
}

export type FrontierState = {
  members: FrontierMember[]
  /** Number for the next member id (`m<N>`). `m0` is the baseline. */
  nextId: number
  nextSeq: number
  /** State of the bandit's random generator. The controller picks the first seed. */
  rngState: number
  /** The member the current candidate is built on. */
  parentId: string
  roundsWithoutNewMember: number
  /** Gated rounds since the members were last measured together. */
  roundsSinceRemeasure: number
  /** Gate message held back while a re-measurement runs, so the agent wakes once. */
  carry?: string
  /** Why members were not re-measured before finish, when that happened. */
  remeasureNote?: string
  /** Members that left the frontier, with the reason. */
  retired: { id: string; variant: string; sha: string; reason: string }[]
  /** The member the user picked, and the channel that answered. */
  pick?: { id: string; channel: string }
  /** Why no member was picked when the user was asked. */
  pickNote?: string
}

export const memberBranch = (run: string, id: string): string => `ratchet/${run}-${id}`

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

/** Oriented mean of each target over `cases`: higher is better, so a `lower` metric is negated. */
export function pointEstimate(rows: readonly ResultRow[], cases: readonly string[], targets: readonly { name: string; direction: Direction }[]): number[] {
  const only = new Set(cases)
  const used = rows.filter((r) => only.has(r.case))
  return targets.map((t) => {
    const v = used.flatMap((r) => (r.metrics[t.name] === undefined ? [] : [r.metrics[t.name] as number]))
    const mean = v.length === 0 ? Number.NaN : v.reduce((a, b) => a + b, 0) / v.length
    return t.direction === "lower" ? -mean : mean
  })
}

/** A frontier that holds the measured baseline as `m0`. */
export function seedFrontier(baselineSha: string, values: number[], seed: number): FrontierState {
  return {
    members: [{ id: "m0", seq: 0, values, attempts: 0, successes: 0, variant: "baseline", sha: baselineSha, measured: "baseline", round: 0 }],
    nextId: 1,
    nextSeq: 1,
    rngState: seed >>> 0,
    parentId: "m0",
    roundsWithoutNewMember: 0,
    roundsSinceRemeasure: 0,
    retired: [],
  }
}

export const memberById = (f: FrontierState, id: string): FrontierMember | undefined => f.members.find((m) => m.id === id)

export type JoinOutcome = { joined: boolean; id?: string; note: string; left: FrontierMember[] }

/**
 * A contender that passed the entry test: the frontier update and its eviction. The parent counts one
 * completed child, and one success when the contender joined and survived. Mutates `f`.
 */
export function addContender(f: FrontierState, cfg: FrontierConfig, c: { variant: string; sha: string; values: number[]; round: number }): JoinOutcome {
  const parent = memberById(f, f.parentId)
  const contender: FrontierMember = { id: `m${f.nextId}`, seq: f.nextSeq, values: c.values, attempts: 0, successes: 0, variant: c.variant, sha: c.sha, measured: c.variant, round: c.round }
  const before = f.members
  const result = updateFrontier(before, contender, cfg.cap)
  if (parent) parent.attempts++
  f.members = result.members as FrontierMember[]
  const left = [...result.dominatedOut, ...result.evicted].filter((m) => m !== contender) as FrontierMember[]
  for (const m of result.dominatedOut as FrontierMember[]) f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: `dominated by ${contender.id}` })
  for (const m of result.evicted.filter((e) => e !== contender) as FrontierMember[]) f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: "evicted by crowding" })
  if (!result.joined) {
    const dominator = before.find((m) => dominates(m.values, contender.values))
    const note = dominator ? `dominated by ${dominator.id}` : "evicted by crowding: the frontier was full and the candidate was the most crowded"
    return { joined: false, note, left }
  }
  if (parent) parent.successes++
  f.nextId++
  f.nextSeq++
  return { joined: true, id: contender.id, note: `joined the frontier as ${contender.id}`, left }
}

/** A completed child that did not contend: the parent counts one failed attempt. */
export function noteFailedChild(f: FrontierState): void {
  const parent = memberById(f, f.parentId)
  if (parent) parent.attempts++
}

/**
 * New estimates for some members (by id) after a re-measurement, then the rebuild: members that another
 * member now dominates leave, and the cap applies again. Mutates `f`; returns the members that left.
 */
export function applyRemeasure(f: FrontierState, cfg: FrontierConfig, fresh: ReadonlyMap<string, { measured: string; values: number[] }>): FrontierMember[] {
  for (const m of f.members) {
    const next = fresh.get(m.id)
    if (next) {
      m.values = next.values
      m.measured = next.measured
    }
  }
  const rebuilt = rebuildFrontier(f.members, cfg.cap)
  for (const m of rebuilt.dominatedOut as FrontierMember[]) f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: "dominated after re-measurement" })
  for (const m of rebuilt.evicted as FrontierMember[]) f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: "evicted by crowding after re-measurement" })
  f.members = rebuilt.members as FrontierMember[]
  f.roundsSinceRemeasure = 0
  return [...rebuilt.dominatedOut, ...rebuilt.evicted] as FrontierMember[]
}

/** Choose the parent of the next candidate and remember it. The bandit's random state advances. */
export function chooseParent(f: FrontierState, cfg: FrontierConfig): FrontierMember {
  const picked = selectParentWithState(f.members, { parent: cfg.parent, banditMinChildren: cfg.banditMinChildren, rngState: f.rngState })
  if (picked.rngState !== undefined) f.rngState = picked.rngState
  f.parentId = picked.parent.id
  return picked.parent as FrontierMember
}

/** The suggested member, the knee, or undefined when the frontier is empty. */
export const suggestedMember = (f: FrontierState): FrontierMember | undefined => kneeMember(f.members) as FrontierMember | undefined

/**
 * Make the member branches match the frontier: a branch per member at its commit, none for a member that
 * left. The attempt refs keep the commits of members that left.
 */
export function syncMemberBranches(repo: string, run: string, f: FrontierState, left: readonly FrontierMember[] = []): void {
  for (const m of f.members) git(repo, ["branch", "-f", memberBranch(run, m.id), m.sha])
  for (const m of left) {
    if (f.members.some((k) => k.id === m.id)) continue
    try {
      git(repo, ["branch", "-D", memberBranch(run, m.id)])
    } catch {
      // Already gone.
    }
  }
}

/** The member that a pick answer names: an id such as `m2` in the text, as a whole word. */
export function memberNamed(f: FrontierState, text: string): FrontierMember | undefined {
  const found = f.members.filter((m) => new RegExp(`(^|[^A-Za-z0-9])${m.id}($|[^A-Za-z0-9])`, "i").test(text))
  return found.length === 1 ? found[0] : undefined
}

export type TradeoffRow = {
  id: string
  variant: string
  sha: string
  branch: string
  round: number
  /** Latest point estimate of each target in the metric's own unit. */
  estimates: number[]
  suggested: boolean
}

/** The pick packet: the trade-off table as data, for the approval channel. */
export function pickPacket(run: string, targets: readonly string[], rows: readonly TradeoffRow[]): Record<string, unknown> {
  return { stage: "pick", run, targets, members: rows.map((r) => ({ id: r.id, branch: r.branch, sha: r.sha, estimates: r.estimates, suggested: r.suggested })) }
}
