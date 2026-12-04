/**
 * The suggested member, the "knee" (spec: Gate > `frontier` policy > Suggested member).
 * Each target is min-max normalized across the members to [0, 1] (gain against the baseline differs
 * from the oriented value by a constant per target, so the normalized values are the same).
 * Targets with zero range are omitted. The knee has the smallest Euclidean distance to the ideal
 * point (1 on every target). Distances within 8 ULP of the smallest are ties, and the oldest member wins. No curvature test runs.
 */

import { axisOf, canonicalSum, type Point } from "./crowding.ts"
import { toleranceFor } from "./tolerance.ts"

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
  // Distances within rounding of the smallest are tied: the oldest of them wins.
  const scored = [...members].sort((a, b) => a.seq - b.seq).map((m) => ({ m, d: distance(m) }))
  const least = scored.reduce((x, s) => Math.min(x, s.d), Infinity)
  const tol = Number.isFinite(least) ? toleranceFor(least) : 0
  const best = scored.find((s) => s.d <= least + tol)?.m
  return best
}
