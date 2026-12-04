/**
 * The suggested member, the "knee" (spec: Gate > `frontier` policy > Suggested member).
 * Each target is min-max normalized across the members to [0, 1] (gain against the baseline differs
 * from the oriented value by a constant per target, so the normalized values are the same).
 * Targets with zero range are omitted. The knee has the smallest Euclidean distance to the ideal
 * point (1 on every target). Distances within 1e-9 of the smallest (relative) are recompared exactly, in rational arithmetic; only an exact tie goes to the oldest member. No curvature test runs.
 */

import { axisOf, canonicalSum, type Point } from "./crowding.ts"
import { add, compare, div, mul, nearlyEqual, type Rat, ratOf, sub, ZERO } from "./exact.ts"

export function kneeMember<T extends Point>(members: readonly T[]): T | undefined {
  const targets = members.reduce((n, m) => Math.max(n, m.values.length), 0)
  const bounds: { t: number; hi: number; scale: number; range: number }[] = []
  for (let t = 0; t < targets; t++) {
    const xs = members.map((m) => m.values[t] ?? 0)
    const lo = Math.min(...xs)
    const hi = Math.max(...xs)
    if (hi === lo) continue
    // Subtract first; scale only when the range overflows (see `axisOf`).
    const { scale, range } = axisOf(lo, hi)
    bounds.push({ t, hi: hi / scale, scale, range })
  }
  const distance = (m: T) =>
    Math.sqrt(canonicalSum(bounds.map((b) => ((b.hi - (m.values[b.t] ?? 0) / b.scale) / b.range) ** 2)))
  // Near-equal distances are recompared exactly: only a true tie goes to the oldest member.
  const scored = [...members].sort((a, b) => a.seq - b.seq).map((m) => ({ m, d: distance(m) }))
  const least = scored.reduce((x, s) => Math.min(x, s.d), Infinity)
  const near = scored.filter((s) => nearlyEqual(s.d, least))
  if (near.length <= 1) return near[0]?.m
  const exact = near.map((s) => ({ s, e: exactSquaredDistance(s.m, members, bounds.map((b) => b.t)) }))
  return exact.reduce((best, x) => {
    if (best.e === undefined || x.e === undefined) return x.s.d < best.s.d ? x : best
    return compare(x.e, best.e) < 0 ? x : best
  }).s.m
}

/**
 * The squared distance of `m` to the ideal point over the targets `ts`, as an exact fraction:
 * the sum over targets of ((hi - value) / (hi - lo))^2, with `lo` and `hi` taken over `members`.
 */
function exactSquaredDistance(m: Point, members: readonly Point[], ts: readonly number[]): Rat | undefined {
  let total = ZERO
  for (const t of ts) {
    const xs = members.map((x) => x.values[t] ?? 0)
    const lo = ratOf(Math.min(...xs))
    const hi = ratOf(Math.max(...xs))
    const v = ratOf(m.values[t] ?? 0)
    if (!lo || !hi || !v) return undefined
    const q = div(sub(hi, v), sub(hi, lo))
    total = add(total, mul(q, q))
  }
  return total
}
