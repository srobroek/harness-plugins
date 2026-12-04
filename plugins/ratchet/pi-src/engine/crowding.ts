/**
 * NSGA-II crowding distance and the eviction it drives (spec: Gate > `frontier` policy > Eviction).
 * Values are oriented so that higher is better. `seq` orders members by age: a lower `seq` is older.
 */

import { add, compare, div, nearlyEqual, type Rat, ratOf, sub, ZERO } from "./exact.ts"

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
export function sortedByTarget(points: readonly Point[], t: number): Point[] {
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

/** An exact crowding score: a fraction, or `INF` for an extreme that counts as infinitely far. */
type ExactScore = Rat | "INF"
const INF = "INF"

/**
 * Exact crowding distances by id, in rational arithmetic: the same sums as `crowdingDistances` with no
 * rounding at all. `INF` marks a member that is an extreme of a target while extremes count
 * (`infinite`). `undefined` when a value is not finite.
 */
export function exactCrowdingDistances(
  points: readonly Point[],
  options: { infinite?: boolean } = {},
): Map<string, ExactScore> | undefined {
  const infinite = options.infinite ?? true
  const out = new Map<string, ExactScore>(points.map((p) => [p.id, ZERO]))
  const targets = points.reduce((n, p) => Math.max(n, p.values.length), 0)
  for (let t = 0; t < targets; t++) {
    const sorted = sortedByTarget(points, t)
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    if (!first || !last) continue
    const lo = ratOf(first.values[t] ?? 0)
    const hi = ratOf(last.values[t] ?? 0)
    if (!lo || !hi) return undefined
    if (compare(lo, hi) === 0) continue
    const range = sub(hi, lo)
    if (infinite) {
      out.set(first.id, INF)
      out.set(last.id, INF)
    }
    for (let i = 1; i < sorted.length - 1; i++) {
      const prev = ratOf(sorted[i - 1]?.values[t] ?? 0)
      const next = ratOf(sorted[i + 1]?.values[t] ?? 0)
      const here = sorted[i]
      const sofar = here ? out.get(here.id) : undefined
      if (!prev || !next) return undefined
      if (here && sofar !== INF && sofar !== undefined) out.set(here.id, add(sofar, div(sub(next, prev), range)))
    }
  }
  return out
}

/** Exact comparison of two crowding scores; every infinite score equals every other one. */
function compareExact(a: ExactScore, b: ExactScore): -1 | 0 | 1 {
  if (a === INF || b === INF) return a === b ? 0 : a === INF ? 1 : -1
  return compare(a, b)
}

/**
 * Evict members until at most `cap` remain. Each step removes the member with the smallest crowding
 * distance; an exact tie goes to the newest member. The extremes of each target are protected while they fit in
 * the cap. When the extremes alone exceed the cap, the victim is chosen among them by their finite
 * crowding distance, computed without the infinity.
 *
 * The scores come from floating point. Scores within `NEAR_TIE` of the smallest are recompared in exact
 * rational arithmetic, so only a true tie falls back on age: a distinct score never loses to age because
 * of rounding, however large the range.
 */
export function evictToCap<T extends Point>(points: readonly T[], cap: number): { kept: T[]; evicted: T[] } {
  const kept = [...points]
  const evicted: T[] = []
  while (kept.length > Math.max(cap, 0)) {
    const extremes = extremeIds(kept)
    const crowded = extremes.size > cap
    const distance = crowdingDistances(kept, { infinite: !crowded })
    const pool = crowded ? kept.filter((p) => extremes.has(p.id)) : kept
    const scores = pool.map((p) => ({ p, d: distance.get(p.id) ?? 0 }))
    const least = scores.reduce((m, x) => Math.min(m, x.d), Infinity)
    const near = scores.filter((x) => nearlyEqual(x.d, least))
    let victim: T | undefined
    if (near.length === 1) victim = near[0]?.p
    else {
      const exact = exactCrowdingDistances(kept, { infinite: !crowded })
      const exactScore = (p: T) => exact?.get(p.id)
      const minimum = (x: { p: T; d: number }, y: { p: T; d: number }): number => {
        const a = exactScore(x.p)
        const b = exactScore(y.p)
        const order = a !== undefined && b !== undefined ? compareExact(a, b) : Math.sign(x.d - y.d)
        return order !== 0 ? order : y.p.seq - x.p.seq
      }
      victim = near.reduce<{ p: T; d: number } | undefined>((v, x) => (v === undefined || minimum(x, v) < 0 ? x : v), undefined)?.p
    }
    if (!victim) break
    kept.splice(kept.indexOf(victim), 1)
    evicted.push(victim)
  }
  return { kept, evicted }
}
