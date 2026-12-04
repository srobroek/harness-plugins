/**
 * The `frontier` policy (spec: Gate > `frontier` policy): the entry test, Pareto dominance, the
 * frontier update with crowding eviction, and parent selection (`least-explored`, `bandit`).
 * Everything is pure. The bandit takes its randomness as an explicit draw function or RNG state;
 * nothing here reads ambient entropy, so equal inputs select the same parent.
 */

import { evictToCap, type Point } from "./crowding.ts"
import { type Decision, decideRatchet, type PolicyInput } from "./policy-ratchet.ts"

/** A frontier member. `attempts` counts completed children built on it, `successes` those that joined and survived. */
export type Member = Point & { attempts: number; successes: number }

/**
 * A dominates B when A is at least as good on every target and better on one. Values are oriented
 * so that higher is better.
 */
export function dominates(a: readonly number[], b: readonly number[]): boolean {
  let better = false
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x < y) return false
    if (x > y) better = true
  }
  return better
}

/** The points that no other point dominates, in input order. */
export const nonDominated = <T extends Point>(points: readonly T[]): T[] =>
  points.filter((p) => !points.some((q) => q !== p && dominates(q.values, p.values)))

export type FrontierDecision = {
  /** `contend`: feasible and at least one target is `up` against the parent. */
  action: "contend" | "revert" | "rerun" | "refused"
  decision: Decision
}

/**
 * The entry test. Missing slots, false gates and guards over budget decide as in the `ratchet`
 * policy. After that, a target `down` against the parent does not revert (a trade-off is the point
 * of a frontier); the candidate contends when at least one target is `up`. The split rules for a
 * train-only or test-only gain are the same as in the `ratchet` policy.
 */
export function decideFrontier(input: PolicyInput): FrontierDecision {
  const decision = decideRatchet({ ...input, allowDown: true })
  const action = decision.action === "keep" ? "contend" : decision.action
  return { action, decision }
}

export type UpdateResult = {
  members: Member[]
  /** The contender is in the frontier after the update and its eviction. */
  joined: boolean
  /** Members that the contender dominates. */
  dominatedOut: Member[]
  /** Members removed by crowding eviction (the contender may be one). */
  evicted: Member[]
}

/**
 * The contender joins when no member dominates it; members it dominates leave. When the frontier
 * then exceeds `cap`, crowding eviction runs. `joined` is the bandit's success: joined and survived
 * the eviction of that round.
 */
export function updateFrontier(members: readonly Member[], contender: Member, cap: number): UpdateResult {
  if (members.some((m) => dominates(m.values, contender.values))) {
    return { members: [...members], joined: false, dominatedOut: [], evicted: [] }
  }
  const dominatedOut = members.filter((m) => dominates(contender.values, m.values))
  const remaining = members.filter((m) => !dominatedOut.includes(m))
  const { kept, evicted } = evictToCap([...remaining, contender], cap)
  return { members: kept, joined: kept.includes(contender), dominatedOut, evicted }
}

/** Rebuild the frontier from new estimates after a re-measure: drop dominated members, then evict to `cap`. */
export function rebuildFrontier(
  members: readonly Member[],
  cap: number,
): { members: Member[]; dominatedOut: Member[]; evicted: Member[] } {
  const front = nonDominated(members)
  const dominatedOut = members.filter((m) => !front.includes(m))
  const { kept, evicted } = evictToCap(front, cap)
  return { members: kept, dominatedOut, evicted }
}

export type ParentConfig = {
  parent: "least-explored" | "bandit"
  /** Completed children each member needs before Thompson sampling applies. */
  banditMinChildren: number
  /** One draw from Beta(a, b). Wins over `rngState`. */
  draw?: (a: number, b: number) => number
  /**
   * RNG state (a 32-bit integer seed) for the bandit's draws, advanced by `selectParentWithState`.
   * The adapter owns entropy: it picks the first seed and stores the returned state.
   */
  rngState?: number
}

/** One step of mulberry32: a uniform in [0, 1) and the next state. Pure. */
export function nextUniform(state: number): { value: number; state: number } {
  const next = (state + 0x6d2b79f5) >>> 0
  let t = next
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, state: next }
}

const byAge = (a: Member, b: Member) => a.seq - b.seq

function leastExplored(members: readonly Member[]): Member {
  const first = [...members].sort((a, b) => a.attempts - b.attempts || byAge(a, b))[0]
  if (!first) throw new Error("the frontier has no members")
  return first
}

/**
 * Pick the parent of the next candidate. `least-explored`: fewest attempts, ties to the oldest.
 * `bandit`: members below `banditMinChildren` go first by `least-explored`; after that, Thompson
 * sampling from Beta(1 + successes, 1 + failures), highest draw wins, ties to the oldest.
 */
export function selectParent(members: readonly Member[], config: ParentConfig): Member {
  return selectParentWithState(members, config).parent
}

/**
 * `selectParent` that also returns the RNG state after the draws (unchanged when none were made or
 * when `draw` is injected). A warmed-up bandit with neither `draw` nor `rngState` throws.
 */
export function selectParentWithState(
  members: readonly Member[],
  config: ParentConfig,
): { parent: Member; rngState: number | undefined } {
  if (config.parent === "least-explored") return { parent: leastExplored(members), rngState: config.rngState }
  const cold = members.filter((m) => m.attempts < config.banditMinChildren)
  if (cold.length > 0) return { parent: leastExplored(cold), rngState: config.rngState }
  let state = config.rngState
  let draw = config.draw
  if (!draw) {
    if (state === undefined) throw new Error("the bandit needs an explicit draw function or rngState")
    const uniform = () => {
      const step = nextUniform(state as number)
      state = step.state
      return step.value
    }
    draw = (a, b) => sampleBeta(a, b, uniform)
  }
  let best: Member | undefined
  let bestDraw = -Infinity
  for (const m of [...members].sort(byAge)) {
    const d = draw(1 + m.successes, 1 + m.attempts - m.successes)
    if (best === undefined || d > bestDraw) {
      best = m
      bestDraw = d
    }
  }
  if (!best) throw new Error("the frontier has no members")
  return { parent: best, rngState: state }
}

/** The setup refusal for `bandit`: the run would end during warm-up. Null when the run is long enough. */
export function banditRefusal(maxRounds: number, cap: number, minChildren: number): string | null {
  const needed = cap * minChildren * 2
  return maxRounds < needed
    ? `bandit needs max_rounds of at least ${needed} (cap ${cap} x bandit_min_children ${minChildren} x 2), got ${maxRounds}`
    : null
}

const normal = (uniform: () => number): number => {
  const u = 1 - uniform()
  const v = uniform()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/** Gamma(shape, 1) by Marsaglia and Tsang, with the boost for shape below 1. */
function sampleGamma(shape: number, uniform: () => number): number {
  if (shape < 1) return sampleGamma(shape + 1, uniform) * (1 - uniform()) ** (1 / shape)
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (;;) {
    const x = normal(uniform)
    const v = (1 + c * x) ** 3
    if (v <= 0) continue
    const u = 1 - uniform()
    if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v
  }
}

/** A draw from Beta(a, b) built from two gamma draws, using the injected uniform generator. */
export function sampleBeta(a: number, b: number, uniform: () => number): number {
  const x = sampleGamma(a, uniform)
  const y = sampleGamma(b, uniform)
  return x / (x + y)
}
