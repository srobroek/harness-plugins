/**
 * NSGA-II crowding distance and the eviction it drives (spec: Gate > `frontier` policy > Eviction).
 * Values are oriented so that higher is better. `seq` orders members by age: a lower `seq` is older.
 */

import { toleranceFor } from "./tolerance.ts"

export type Point = { id: string; seq: number; values: readonly number[] }

const compareTarget = (t: number) => (a: Point, b: Point) => {
  const x = a.values[t] ?? 0
  const y = b.values[t] ?? 0
  return x < y ? -1 : x > y ? 1 : a.seq - b.seq
}

/**
 * The axis of one target: its range, with a `scale` to divide values by. Subtract first: when the
 * range is finite the scale is 1, so ordinary values are never rescaled and ties break as the spec
 * says. Only when `hi - lo` overflows are the values divided by the largest magnitude first, which
 * keeps every scaled value in [-1, 1].
 */
export function axisOf(lo: number, hi: number): { scale: number; range: number } {
  const direct = hi - lo
  if (Number.isFinite(direct)) return { scale: 1, range: direct }
  const scale = Math.max(Math.abs(lo), Math.abs(hi))
  return { scale, range: hi / scale - lo / scale }
}

/**
 * The members ordered by one target, ascending. Ties go oldest-first, except within the highest
 * value, which is oldest-last: both endpoints then hold the oldest member of their value, and the
 * distance and eviction code reads the same endpoints.
 */
function sortedByTarget(points: readonly Point[], t: number): Point[] {
  const sorted = [...points].sort(compareTarget(t))
  const top = sorted[sorted.length - 1]?.values[t] ?? 0
  let start = sorted.length
  while (start > 0 && (sorted[start - 1]?.values[t] ?? 0) === top) start--
  return [...sorted.slice(0, start), ...sorted.slice(start).reverse()]
}

/** Ids of the members at an extreme (lowest or highest, the older winning ties) of a target with a range. */
export function extremeIds(points: readonly Point[]): Set<string> {
  const out = new Set<string>()
  const targets = points.reduce((n, p) => Math.max(n, p.values.length), 0)
  for (let t = 0; t < targets; t++) {
    const sorted = sortedByTarget(points, t)
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    if (!first || !last || (first.values[t] ?? 0) === (last.values[t] ?? 0)) continue
    out.add(first.id)
    out.add(last.id)
  }
  return out
}

/**
 * Crowding distance by id. For each target, the gap between a member's two neighbors divided by the
 * target's range, summed over targets. Targets with zero range are skipped. With `infinite` (the
 * default) the two extremes of each target get infinite distance; without it they add nothing for
 * that target, so only finite terms remain.
 */
export function crowdingDistances(points: readonly Point[], options: { infinite?: boolean } = {}): Map<string, number> {
  const infinite = options.infinite ?? true
  // Each member's terms are summed in ascending order once every target is read, so the total does not depend on the order of the targets.
  const terms = new Map<string, number[]>(points.map((p) => [p.id, []]))
  const targets = points.reduce((n, p) => Math.max(n, p.values.length), 0)
  for (let t = 0; t < targets; t++) {
    const sorted = sortedByTarget(points, t)
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    if (!first || !last) continue
    const lo = first.values[t] ?? 0
    const hi = last.values[t] ?? 0
    if (lo === hi) continue
    const { scale, range } = axisOf(lo, hi)
    const add = (id: string, amount: number) => terms.get(id)?.push(amount)
    if (infinite) {
      add(first.id, Infinity)
      add(last.id, Infinity)
    }
    for (let i = 1; i < sorted.length - 1; i++) {
      const prev = sorted[i - 1]
      const next = sorted[i + 1]
      const here = sorted[i]
      if (prev && next && here) add(here.id, ((next.values[t] ?? 0) / scale - (prev.values[t] ?? 0) / scale) / range)
    }
  }
  return new Map([...terms].map(([id, t]) => [id, canonicalSum(t)]))
}

/** The sum of `terms` in ascending order, so every ordering of the same terms gives the same result. */
export function canonicalSum(terms: readonly number[]): number {
  return [...terms].sort((a, b) => a - b).reduce((sum, x) => sum + x, 0)
}

/**
 * Evict members until at most `cap` remain. Each step removes the member with the smallest crowding
 * distance; scores within 8 ULP of the smallest are tied and go to the newest member. The extremes of each target are protected while they fit in
 * the cap. When the extremes alone exceed the cap, the victim is chosen among them by their finite
 * crowding distance, computed without the infinity.
 */
export function evictToCap<T extends Point>(points: readonly T[], cap: number): { kept: T[]; evicted: T[] } {
  const kept = [...points]
  const evicted: T[] = []
  while (kept.length > Math.max(cap, 0)) {
    const extremes = extremeIds(kept)
    const crowded = extremes.size > cap
    const distance = crowdingDistances(kept, { infinite: !crowded })
    const pool = crowded ? kept.filter((p) => extremes.has(p.id)) : kept
    // Scores within rounding of the smallest are tied (3/5 summed in two orders differs by an ULP): newest goes.
    const scores = pool.map((p) => ({ p, d: distance.get(p.id) ?? 0 }))
    const least = scores.reduce((m, x) => Math.min(m, x.d), Infinity)
    const tol = Number.isFinite(least) ? toleranceFor(least) : 0
    const victim = scores.filter((x) => x.d <= least + tol).reduce<T | undefined>((v, x) => (v === undefined || x.p.seq > v.seq ? x.p : v), undefined)
    if (!victim) break
    kept.splice(kept.indexOf(victim), 1)
    evicted.push(victim)
  }
  return { kept, evicted }
}
