/**
 * NSGA-II crowding distance and the eviction it drives (spec: Gate > `frontier` policy > Eviction).
 * Values are oriented so that higher is better. `seq` orders members by age: a lower `seq` is older.
 */

export type Point = { id: string; seq: number; values: readonly number[] }

const compareTarget = (t: number) => (a: Point, b: Point) => {
  const x = a.values[t] ?? 0
  const y = b.values[t] ?? 0
  return x < y ? -1 : x > y ? 1 : a.seq - b.seq
}

/**
 * Crowding distance by id. For each target, the gap between a member's two neighbors divided by the
 * target's range, summed over targets. Targets with zero range are skipped. With `infinite` (the
 * default) the two extremes of each target get infinite distance; without it they add nothing for
 * that target, so only finite terms remain.
 */
export function crowdingDistances(points: readonly Point[], options: { infinite?: boolean } = {}): Map<string, number> {
  const infinite = options.infinite ?? true
  const distance = new Map<string, number>(points.map((p) => [p.id, 0]))
  const targets = points.reduce((n, p) => Math.max(n, p.values.length), 0)
  for (let t = 0; t < targets; t++) {
    const sorted = [...points].sort(compareTarget(t))
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    if (!first || !last) continue
    const lo = first.values[t] ?? 0
    const hi = last.values[t] ?? 0
    if (lo === hi) continue
    // Divide by the largest magnitude before subtracting, so finite values near the float limits
    // cannot overflow the range or a gap. Every scaled value lies in [-1, 1].
    const scale = Math.max(Math.abs(lo), Math.abs(hi))
    const range = hi / scale - lo / scale
    const add = (id: string, amount: number) => distance.set(id, (distance.get(id) ?? 0) + amount)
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
  return distance
}

/**
 * Evict members until at most `cap` remain. Each step removes the member with the smallest crowding
 * distance; ties go to the newest member. When only extremes are left (every distance is infinite),
 * the step recomputes the distances without the infinity.
 */
export function evictToCap<T extends Point>(points: readonly T[], cap: number): { kept: T[]; evicted: T[] } {
  const kept = [...points]
  const evicted: T[] = []
  while (kept.length > Math.max(cap, 0)) {
    let distance = crowdingDistances(kept)
    if (kept.every((p) => distance.get(p.id) === Infinity)) distance = crowdingDistances(kept, { infinite: false })
    let victim = kept[0]
    for (const p of kept) {
      if (!victim) break
      const d = distance.get(p.id) ?? 0
      const v = distance.get(victim.id) ?? 0
      if (d < v || (d === v && p.seq > victim.seq)) victim = p
    }
    if (!victim) break
    kept.splice(kept.indexOf(victim), 1)
    evicted.push(victim)
  }
  return { kept, evicted }
}
