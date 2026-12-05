/**
 * The adapter side of the `frontier` policy (spec: Gate > `frontier` policy; bead harness-plugins-srb9).
 * The pure engine (`engine/policy-frontier.ts`, `crowding.ts`, `knee.ts`) decides entry, dominance,
 * eviction, parent selection and the knee. This module keeps the frontier in the run state, turns rows
 * into oriented point estimates, names and moves the member refs `refs/ratchet/<run>/members/m<N>`, and builds
 * the pick packet. It has no pi imports; its only side effect is `git update-ref`.
 */

import { execFileSync } from "node:child_process"
import type { FrontierConfig } from "./config.ts"
import { kneeMember } from "./engine/knee.ts"
import { dominates, type Member, rebuildFrontier, selectParentWithState, type UpdateResult, updateFrontier } from "./engine/policy-frontier.ts"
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
  /**
   * Validation status. True when the latest re-measurement left this member without a complete estimate: it keeps its
   * recovery ref and last values, but it never dominates or is dominated, is not recommended, picked or published.
   * Only a complete re-measurement clears it.
   */
  stale?: boolean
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
  /** The member refs this run created, with the commit each holds. The run touches no other ref. */
  refs?: Record<string, string>
  /** What the last ref sync refused to do, so the gate message can say it. */
  refNotes?: string[]
  /** Why no member is validated: the last re-measurement left none with a complete, feasible estimate. The refs stay for recovery; nothing is recommended or published. */
  unvalidated?: string
  /** Members that left the frontier, with the reason. */
  retired: { id: string; variant: string; sha: string; reason: string }[]
  /** The member the user picked, and the channel that answered. */
  pick?: { id: string; channel: string }
  /** Why no member was picked when the user was asked. */
  pickNote?: string
}

/**
 * The ref of a member. It is not a branch: a run id has no `/`, so `refs/ratchet/<run>/members/<id>` cannot
 * collide with another run's ref or with a branch, and git has no directory/file conflict with `ratchet/<run>`.
 */
export const memberBranch = (run: string, id: string): string => `refs/ratchet/${run}/members/${id}`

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

/** The members whose estimate is validated: the only ones that count for dominance, recommendation, pick and publication. */
export const validMembers = (f: FrontierState): FrontierMember[] => f.members.filter((m) => !m.stale)

export type JoinOutcome = { joined: boolean; id?: string; note: string; left: FrontierMember[] }

/**
 * A contender that passed the entry test: the frontier update and its eviction. The parent counts one
 * completed child, and one success when the contender joined and survived. Mutates `f`.
 */
export function addContender(
  f: FrontierState,
  cfg: FrontierConfig,
  c: { variant: string; sha: string; values: number[]; round: number },
  /** A valid estimate of the parent from this round's interleaved block. It replaces the stored one in the comparison. */
  parentFresh?: { values: number[]; measured: string },
): JoinOutcome {
  const parent = memberById(f, f.parentId)
  let refreshed = false
  if (parent && !parent.stale && parentFresh && parentFresh.values.length === parent.values.length && parentFresh.values.every(Number.isFinite)) {
    refreshed = parentFresh.values.some((v, i) => v !== parent.values[i])
    parent.values = parentFresh.values
    parent.measured = parentFresh.measured
  }
  const contender: FrontierMember = { id: `m${f.nextId}`, seq: f.nextSeq, values: c.values, attempts: 0, successes: 0, variant: c.variant, sha: c.sha, measured: c.variant, round: c.round }
  const all = f.members
  const held = all.filter((m) => m.stale)
  const before = all.filter((m) => !m.stale)
  const cap = Math.max(1, cfg.cap - held.length)
  // A moved parent point can make other members dominated, which the incremental update does not look at: rebuild then.
  let result: UpdateResult
  if (refreshed) {
    const rebuilt = rebuildFrontier([...before, contender], cap)
    result = { members: rebuilt.members, joined: rebuilt.members.includes(contender), dominatedOut: rebuilt.dominatedOut.filter((m) => m !== contender), evicted: rebuilt.evicted }
  } else result = updateFrontier(before, contender, cap)
  if (parent) parent.attempts++
  f.members = ([...result.members, ...held] as FrontierMember[]).sort((a, b) => a.seq - b.seq)
  const left = [...result.dominatedOut, ...result.evicted].filter((m) => m !== contender) as FrontierMember[]
  const everyone = [...before, contender]
  for (const m of result.dominatedOut as FrontierMember[]) {
    const by = everyone.find((x) => x !== m && dominates(x.values, m.values))
    f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: `dominated by ${by?.id}` })
  }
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
export function applyRemeasure(
  f: FrontierState,
  cfg: FrontierConfig,
  fresh: ReadonlyMap<string, { measured: string; values: number[] }>,
  /** Members (by id) whose re-measurement fails a gate, a guard budget or lacks target data, with why. They never dominate. */
  infeasible: ReadonlyMap<string, string> = new Map(),
  /** Members (by id) that still lack slots after the retries. They are held out of the rebuild: they keep their old estimate and neither dominate nor are dominated. */
  incomplete: ReadonlySet<string> = new Set(),
): FrontierMember[] {
  f.roundsSinceRemeasure = 0
  // A member without a complete estimate is stale until a complete re-measurement; it keeps its old values.
  for (const m of f.members) if (incomplete.has(m.id)) m.stale = true
  // With no validated estimate nothing can be rebuilt, recommended or published. The members and their refs stay for recovery.
  if (!f.members.some((m) => fresh.has(m.id) && !infeasible.has(m.id) && !incomplete.has(m.id))) {
    f.unvalidated = f.members.length > 1 ? "no member has a complete, feasible re-measurement" : undefined
    return []
  }
  f.unvalidated = undefined
  // An infeasible member leaves before the rebuild, so it cannot dominate a valid one.
  const out: FrontierMember[] = []
  for (const m of f.members) {
    const why = infeasible.get(m.id)
    if (why === undefined) continue
    f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: `infeasible after re-measurement: ${why}` })
    out.push(m)
  }
  f.members = f.members.filter((m) => !infeasible.has(m.id))
  if (!f.members.some((m) => m.id === f.parentId)) f.parentId = (f.members[0] as FrontierMember).id
  for (const m of f.members) {
    const next = fresh.get(m.id)
    if (next) {
      m.values = next.values
      m.measured = next.measured
      delete m.stale
    }
  }
  const held = f.members.filter((m) => m.stale)
  const rebuilt = rebuildFrontier(
    f.members.filter((m) => !m.stale),
    Math.max(1, cfg.cap - held.length),
  )
  for (const m of rebuilt.dominatedOut as FrontierMember[]) f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: "dominated after re-measurement" })
  for (const m of rebuilt.evicted as FrontierMember[]) f.retired.push({ id: m.id, variant: m.variant, sha: m.sha, reason: "evicted by crowding after re-measurement" })
  f.members = ([...rebuilt.members, ...held] as FrontierMember[]).sort((a, b) => a.seq - b.seq)
  if (!f.members.some((m) => m.id === f.parentId)) f.parentId = (f.members[0] as FrontierMember).id
  return [...out, ...rebuilt.dominatedOut, ...rebuilt.evicted] as FrontierMember[]
}

/** Choose the parent of the next candidate and remember it. The bandit's random state advances. */
export function chooseParent(f: FrontierState, cfg: FrontierConfig): FrontierMember {
  const picked = selectParentWithState(f.members, { parent: cfg.parent, banditMinChildren: cfg.banditMinChildren, rngState: f.rngState })
  if (picked.rngState !== undefined) f.rngState = picked.rngState
  f.parentId = picked.parent.id
  return picked.parent as FrontierMember
}

/** The suggested member, the knee, or undefined when the frontier is empty. */
export const suggestedMember = (f: FrontierState): FrontierMember | undefined => (f.unvalidated ? undefined : (kneeMember(validMembers(f)) as FrontierMember | undefined))

/**
 * Make the member refs match the frontier: a ref per member at its commit, none for a member that left.
 * The run only updates or deletes a ref that it recorded as its own, and only from the commit it recorded;
 * a ref that exists without that record is left alone and reported. Returns what it refused to do.
 * The attempt refs keep the commits of members that left.
 */
export function syncMemberBranches(repo: string, run: string, f: FrontierState, left: readonly FrontierMember[] = []): string[] {
  f.refs ??= {}
  const owned = f.refs
  const problems: string[] = []
  const rev = (ref: string): string | undefined => {
    try {
      return git(repo, ["rev-parse", "--verify", "-q", ref])
    } catch {
      return undefined
    }
  }
  for (const m of f.members) {
    const ref = memberBranch(run, m.id)
    const recorded = owned[ref]
    try {
      if (recorded === undefined) {
        const have = rev(ref)
        if (have !== undefined && have !== m.sha) {
          problems.push(`${ref} exists and is not owned by this run; left alone`)
          continue
        }
        git(repo, ["update-ref", ref, m.sha, have ?? ""])
      } else if (recorded !== m.sha) git(repo, ["update-ref", ref, m.sha, recorded])
      else if (rev(ref) !== m.sha) {
        problems.push(`${ref} was moved outside this run (it is not at ${m.sha.slice(0, 10)}); left alone`)
        continue
      }
      owned[ref] = m.sha
    } catch (e) {
      problems.push(`${ref} was changed outside this run; left alone (${(e as Error).message.split("\n")[0]})`)
    }
  }
  for (const m of left) {
    if (f.members.some((k) => k.id === m.id)) continue
    const ref = memberBranch(run, m.id)
    const recorded = owned[ref]
    if (recorded === undefined) continue
    try {
      git(repo, ["update-ref", "-d", ref, recorded])
    } catch {
      if (rev(ref) !== undefined) {
        problems.push(`${ref} was changed outside this run; not deleted`)
        continue
      }
    }
    delete owned[ref]
  }
  f.refNotes = problems
  return problems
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
