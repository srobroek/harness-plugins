/**
 * The suggested member, the "knee" (spec: Gate > `frontier` policy > Suggested member).
 * Each target is min-max normalized across the members to [0, 1] (gain against the baseline differs
 * from the oriented value by a constant per target, so the normalized values are the same).
 * Targets with zero range are omitted. The knee has the smallest Euclidean distance to the ideal
 * point (1 on every target). Ties go to the oldest member. No curvature test runs.
 */

import type { Point } from "./crowding.ts"

export function kneeMember<T extends Point>(members: readonly T[]): T | undefined {
  const targets = members.reduce((n, m) => Math.max(n, m.values.length), 0)
  const bounds: { t: number; lo: number; scale: number; range: number }[] = []
  for (let t = 0; t < targets; t++) {
    const xs = members.map((m) => m.values[t] ?? 0)
    const lo = Math.min(...xs)
    const hi = Math.max(...xs)
    if (hi === lo) continue
    // Scale by the largest magnitude before subtracting, so finite values near the float limits
    // cannot overflow the range.
    const scale = Math.max(Math.abs(lo), Math.abs(hi))
    bounds.push({ t, lo: lo / scale, scale, range: hi / scale - lo / scale })
  }
  const distance = (m: T) =>
    Math.sqrt(bounds.reduce((sum, b) => sum + (1 - ((m.values[b.t] ?? 0) / b.scale - b.lo) / b.range) ** 2, 0))
  let best: T | undefined
  let bestDistance = Infinity
  for (const m of [...members].sort((a, b) => a.seq - b.seq)) {
    const d = distance(m)
    if (best === undefined || d < bestDistance) {
      best = m
      bestDistance = d
    }
  }
  return best
}
