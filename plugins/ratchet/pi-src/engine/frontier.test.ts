import { describe, expect, test } from "bun:test"
import { crowdingDistances, evictToCap, type Point } from "./crowding.ts"
import { kneeMember } from "./knee.ts"
import {
  banditRefusal,
  decideFrontier,
  dominates,
  type Member,
  nextUniform,
  nonDominated,
  rebuildFrontier,
  sampleBeta,
  selectParent,
  selectParentWithState,
  updateFrontier,
} from "./policy-frontier.ts"
import type { PolicyInput } from "./policy-ratchet.ts"
import type { Comparison } from "./stats.ts"

/** Seeded generator (mulberry32), so the property tests repeat. */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pt = (id: string, seq: number, ...values: number[]): Point => ({ id, seq, values })
const member = (id: string, seq: number, values: number[], attempts = 0, successes = 0): Member => ({
  id,
  seq,
  values,
  attempts,
  successes,
})
const ids = (xs: readonly { id: string }[]) => xs.map((x) => x.id)

function randomMembers(rand: () => number, n: number, targets: number, grid = 6): Member[] {
  return Array.from({ length: n }, (_, i) =>
    member(`m${i}`, i, Array.from({ length: targets }, () => Math.floor(rand() * grid))),
  )
}

describe("dominates", () => {
  test("at least as good everywhere and better somewhere", () => {
    expect(dominates([2, 2], [1, 2])).toBe(true)
    expect(dominates([2, 2], [2, 2])).toBe(false)
    expect(dominates([2, 1], [1, 2])).toBe(false)
    expect(dominates([1, 2], [2, 2])).toBe(false)
  })

  test("is irreflexive, asymmetric and transitive", () => {
    const rand = rng(1)
    const vs = Array.from({ length: 40 }, () => [0, 1, 2].map(() => Math.floor(rand() * 4)))
    for (const a of vs) {
      expect(dominates(a, a)).toBe(false)
      for (const b of vs) {
        if (dominates(a, b)) expect(dominates(b, a)).toBe(false)
        for (const c of vs) if (dominates(a, b) && dominates(b, c)) expect(dominates(a, c)).toBe(true)
      }
    }
  })
})

describe("crowding distance", () => {
  test("extremes are infinite, inner points sum normalized neighbor gaps", () => {
    const d = crowdingDistances([pt("a", 0, 0, 4), pt("b", 1, 1, 3), pt("c", 2, 3, 1), pt("d", 3, 4, 0)])
    expect(d.get("a")).toBe(Infinity)
    expect(d.get("d")).toBe(Infinity)
    // b: target 1 gap (3-0)/4 = 0.75; target 2 gap (4-1)/4 = 0.75
    expect(d.get("b")).toBeCloseTo(1.5)
    // c: target 1 gap (4-1)/4 = 0.75; target 2 gap (3-0)/4 = 0.75
    expect(d.get("c")).toBeCloseTo(1.5)
  })

  test("a target with zero range is skipped", () => {
    const d = crowdingDistances([pt("a", 0, 0, 5), pt("b", 1, 1, 5), pt("c", 2, 4, 5)])
    expect(d.get("b")).toBeCloseTo(1) // (4-0)/4 on the first target only
  })

  test("without infinity the extremes get only their finite terms", () => {
    const d = crowdingDistances([pt("a", 0, 0, 4), pt("b", 1, 1, 3), pt("c", 2, 4, 0)], { infinite: false })
    for (const v of d.values()) expect(Number.isFinite(v)).toBe(true)
    expect(d.get("a")).toBe(0)
    expect(d.get("c")).toBe(0)
    expect(d.get("b")).toBeCloseTo(2)
  })
})

describe("eviction", () => {
  test("evicts the most crowded member", () => {
    const points = [pt("a", 0, 0, 10), pt("b", 1, 5, 5), pt("c", 2, 5.5, 4.5), pt("d", 3, 10, 0)]
    const r = evictToCap(points, 3)
    expect(r.evicted).toHaveLength(1)
    expect(ids(r.evicted).every((id) => id === "b" || id === "c")).toBe(true)
    expect(ids(r.kept)).toContain("a")
    expect(ids(r.kept)).toContain("d")
  })

  test("fixture: a crowding tie goes to the newest member", () => {
    // b and c have equal distances (1.0 each); c is newer, so c leaves.
    const points = [pt("a", 0, 0, 3), pt("b", 1, 1, 2), pt("c", 2, 2, 1), pt("d", 3, 3, 0)]
    const r = evictToCap(points, 3)
    expect(ids(r.evicted)).toEqual(["c"])
    expect(ids(r.kept)).toEqual(["a", "b", "d"])
  })

  test("fixture: when the extremes alone exceed the cap, evict among them by finite distance, newest first on a tie", () => {
    // Four extremes of two targets, cap 3. Every distance is infinite, so the step recomputes without
    // the infinity: each member then has the finite distance 0.5, and the newest, p4, leaves.
    const points = [pt("p1", 0, 0, 5), pt("p2", 1, 10, 5), pt("p3", 2, 5, 0), pt("p4", 3, 5, 10)]
    const r = evictToCap(points, 3)
    expect(ids(r.evicted)).toEqual(["p4"])
    expect(ids(r.kept)).toEqual(["p1", "p2", "p3"])
  })

  test("fixture: in the extremes-only fallback the smallest finite distance leaves, not the newest", () => {
    // Every member is an extreme of a target, so all distances are infinite and are recomputed without
    // the infinity. Finite distances: p1 0.6, p2 0.6, p3 0.4, p4 0.7. p3 is not the newest (p4 is).
    const points = [pt("p1", 0, 0, 4), pt("p2", 1, 10, 6), pt("p3", 2, 3, 0), pt("p4", 3, 4, 10)]
    const distances = crowdingDistances(points, { infinite: false })
    expect(distances.get("p1")).toBeCloseTo(0.6)
    expect(distances.get("p2")).toBeCloseTo(0.6)
    expect(distances.get("p3")).toBeCloseTo(0.4)
    expect(distances.get("p4")).toBeCloseTo(0.7)
    const r = evictToCap(points, 3)
    expect(ids(r.evicted)).toEqual(["p3"])
    expect(ids(r.kept)).toEqual(["p1", "p2", "p4"])
  })

  test("fixture: values near the float limits do not overflow the range or the gaps", () => {
    const points = [pt("a", 0, -1e308, 1), pt("b", 1, 0, 0), pt("c", 2, 1e308, -1)]
    const d = crowdingDistances(points)
    expect(d.get("a")).toBe(Infinity)
    expect(d.get("c")).toBe(Infinity)
    expect(d.get("b")).toBeCloseTo(2)
    const r = evictToCap(points, 2)
    expect(ids(r.evicted)).toEqual(["b"])
    expect(ids(r.kept)).toEqual(["a", "c"])
  })

  test("crowding distance does not depend on the unit of a target, down to tiny magnitudes", () => {
    const base = [pt("a", 0, 0, 4), pt("b", 1, 1, 3), pt("c", 2, 3, 1), pt("d", 3, 4, 0)]
    for (const k of [1e-300, 1e-200, 1e200, 1e300]) {
      const scaled = base.map((p) => pt(p.id, p.seq, ...p.values.map((v) => v * k)))
      const want = crowdingDistances(base)
      const got = crowdingDistances(scaled)
      for (const [id, v] of want) expect(got.get(id)).toBeCloseTo(v, 10)
    }
  })

  test("property: the result respects the cap and the extremes of each target survive while they fit", () => {
    const rand = rng(7)
    for (let run = 0; run < 200; run++) {
      const targets = 1 + Math.floor(rand() * 3)
      const n = 2 + Math.floor(rand() * 9)
      const cap = 1 + Math.floor(rand() * n)
      const points = randomMembers(rand, n, targets, 50)
      const r = evictToCap(points, cap)
      expect(r.kept.length).toBe(Math.min(cap, n))
      expect(r.kept.length + r.evicted.length).toBe(n)
      const extremes = new Set<string>()
      for (let t = 0; t < targets; t++) {
        const sorted = [...points].sort((x, y) => (x.values[t] ?? 0) - (y.values[t] ?? 0) || x.seq - y.seq)
        const lo = sorted[0]
        const top = sorted[sorted.length - 1]?.values[t]
        // The oldest member holds a tied maximum, as it holds a tied minimum.
        const hi = sorted.find((x) => x.values[t] === top)
        // The spec skips a target with zero range, so its endpoints are not protected.
        if (!lo || !hi || lo.values[t] === hi.values[t]) continue
        extremes.add(lo.id)
        extremes.add(hi.id)
      }
      if (extremes.size <= cap) for (const id of extremes) expect(ids(r.kept)).toContain(id)
    }
  })
})

describe("review follow-ups: subtract first, extremes beyond the cap", () => {
  const H = 3 * 2 ** 51
  // b and c tie on both scores at cap 3, so the older c stays and the newer b goes (spec: ties go to the newest).
  const tie = (): Point[] => [pt("a", 0, H - 5, 5), pt("c", 1, H - 1, 1), pt("b", 2, H - 4, 4), pt("d", 3, H, 0)]

  test("a finite range is not rescaled, so ties keep their spec outcome", () => {
    const d = crowdingDistances(tie())
    expect(d.get("b")).toBe(d.get("c"))
    expect(ids(evictToCap(tie(), 3).evicted)).toEqual(["b"])
  })

  test("the knee of tied members is the oldest, with no rescaling error", () => {
    const members = [pt("a", 0, H - 5, 5), pt("c", 1, H - 1, 1), pt("b", 2, H - 4, 4), pt("d", 3, H, 0)]
    expect(kneeMember(members)?.id).toBe("c")
  })

  test("ranges that overflow are still scaled", () => {
    const d = crowdingDistances([pt("a", 0, -1e308), pt("b", 1, 0), pt("c", 2, 1e308)])
    expect(d.get("b")).toBe(1)
    expect(kneeMember([pt("a", 0, -1e308), pt("c", 1, 1e308)])?.id).toBe("c")
  })

  test("when the extremes exceed the cap the victim is one of them, by finite distance", () => {
    const points = [pt("p1", 0, 0, 6, 0), pt("p2", 1, 6, 0, 1), pt("p3", 2, 1, 1, 6), pt("mid", 3, 3, 3, 2)]
    const r = evictToCap(points, 2)
    expect(ids(r.evicted)[0]).not.toBe("mid")
    expect(r.kept).toHaveLength(2)
  })
})

describe("tied extremes (review P1)", () => {
  test("the oldest member represents a tied maximum, so eviction keeps both distinct trade-offs", () => {
    const points = [pt("a", 0, 0, 10), pt("b", 1, 10, 0), pt("c", 2, 10, 0)]
    const r = evictToCap(points, 2)
    expect(ids(r.evicted)).toEqual(["c"])
    expect(ids(r.kept).sort()).toEqual(["a", "b"])
  })

  test("crowding distances give the infinite endpoints to the oldest of tied values", () => {
    const d = crowdingDistances([pt("a", 0, 0, 10), pt("b", 1, 10, 0), pt("c", 2, 10, 0)])
    expect(d.get("a")).toBe(Infinity)
    expect(d.get("b")).toBe(Infinity)
    expect(d.get("c")).toBe(2)
  })

  test("the knee deficit is computed directly: distinct distances near the ideal do not tie", () => {
    const big = 2 ** 56
    const ms = [
      member("e1", 0, [-big, 4]),
      member("e2", 1, [4, -2 * big]),
      member("old", 2, [2, 3]),
      member("new", 3, [3, 2]),
    ]
    expect(kneeMember(ms)?.id).toBe("new")
  })
})

describe("exact near ties (review fa909e2c)", () => {
  const N = 2 ** 26

  test("eviction: a distinct score about six ULP above the minimum is not a tie, so the older member goes", () => {
    const frontier = [
      member("P", 0, [0, N + 1]),
      member("B", 1, [N / 16, (15 * N) / 16]),
      member("C", 2, [N / 8, (9 * N) / 16]),
      member("E", 3, [N / 4 + 3, N / 8 + 2]),
      member("F", 4, [N, 0]),
    ]
    const r = updateFrontier(frontier, member("D", 5, [(3 * N) / 16, (3 * N) / 8]), 5)
    expect(ids(r.evicted)).toEqual(["B"])
    expect(r.joined).toBe(true)
    expect(ids(r.members)).toContain("D")
  })

  test("eviction: an exact tie of near-equal float scores still evicts the newest", () => {
    const frontier = [member("a", 0, [0, 20]), member("B", 1, [1, 17]), member("c", 2, [2, 10]), member("d", 3, [6, 2]), member("e", 4, [20, 0])]
    expect(ids(evictToCap([...frontier, member("D", 5, [4, 6])], 5).evicted)).toEqual(["D"])
  })

  test("knee: the strictly closer newer member beats the older one by 2/N^2", () => {
    const ms = [member("lo", 0, [0, N]), member("hi", 1, [N, 0]), member("old", 2, [N / 2 - 1, N / 2 + 1]), member("new", 3, [N / 2, N / 2])]
    expect(kneeMember(ms)?.id).toBe("new")
    expect(kneeMember([...ms].reverse())?.id).toBe("new")
  })

  test("knee: an exact tie goes to the oldest member", () => {
    const ms = [member("lo", 0, [0, N]), member("hi", 1, [N, 0]), member("x", 2, [N / 4, (3 * N) / 4]), member("y", 3, [(3 * N) / 4, N / 4])]
    expect(kneeMember(ms)?.id).toBe("x")
  })
})

describe("updateFrontier", () => {
  test("P0: B and the newer D tie at a crowding distance of 3/5 in exact arithmetic: D is evicted", () => {
    const frontier = [member("a", 0, [0, 20]), member("B", 1, [1, 17]), member("c", 2, [2, 10]), member("d", 3, [6, 2]), member("e", 4, [20, 0])]
    const r = updateFrontier(frontier, member("D", 5, [4, 6]), 5)
    expect(r.joined).toBe(false)
    expect(ids(r.evicted)).toEqual(["D"])
    expect(ids(r.members)).toContain("B")
  })

  test("a dominated contender does not join", () => {
    const frontier = [member("a", 0, [2, 2])]
    const r = updateFrontier(frontier, member("c", 1, [1, 2]), 5)
    expect(r.joined).toBe(false)
    expect(ids(r.members)).toEqual(["a"])
  })

  test("the contender joins and removes the members it dominates", () => {
    const frontier = [member("a", 0, [1, 1]), member("b", 1, [0, 3])]
    const r = updateFrontier(frontier, member("c", 2, [2, 2]), 5)
    expect(r.joined).toBe(true)
    expect(ids(r.dominatedOut)).toEqual(["a"])
    expect(ids(r.members).sort()).toEqual(["b", "c"])
  })

  test("a contender that is evicted at once did not join", () => {
    const frontier = [member("a", 0, [0, 10]), member("b", 1, [5, 5]), member("d", 2, [10, 0])]
    const r = updateFrontier(frontier, member("c", 3, [5.1, 4.9]), 3)
    expect(r.members).toHaveLength(3)
    expect(ids(r.evicted)).toEqual(["c"])
    expect(r.joined).toBe(false)
    expect(ids(r.members)).toEqual(["a", "b", "d"])
  })

  test("property: no member dominates another after any update or rebuild", () => {
    const rand = rng(42)
    for (let run = 0; run < 100; run++) {
      const targets = 1 + Math.floor(rand() * 3)
      const cap = 2 + Math.floor(rand() * 4)
      let members: Member[] = []
      for (let i = 0; i < 25; i++) {
        const c = member(`m${i}`, i, Array.from({ length: targets }, () => Math.floor(rand() * 8)))
        members = updateFrontier(members, c, cap).members
        expect(members.length).toBeLessThanOrEqual(cap)
        for (const a of members) for (const b of members) expect(dominates(a.values, b.values)).toBe(false)
      }
      const remeasured = members.map((m) => ({ ...m, values: m.values.map((v) => v + Math.floor(rand() * 3) - 1) }))
      const rebuilt = rebuildFrontier(remeasured, cap)
      expect(rebuilt.members.length).toBeLessThanOrEqual(cap)
      for (const a of rebuilt.members) for (const b of rebuilt.members) expect(dominates(a.values, b.values)).toBe(false)
    }
  })

  test("nonDominated keeps every point no other dominates", () => {
    const pts = [pt("a", 0, 1, 1), pt("b", 1, 2, 2), pt("c", 2, 3, 0), pt("d", 3, 2, 2)]
    expect(ids(nonDominated(pts))).toEqual(["b", "c", "d"])
  })
})

describe("parent selection", () => {
  const cfg = { parent: "least-explored" as const, banditMinChildren: 2 }

  test("least-explored picks the fewest attempts, ties to the oldest", () => {
    const ms = [member("a", 0, [1], 3), member("b", 1, [1], 1), member("c", 2, [1], 1)]
    expect(selectParent(ms, cfg).id).toBe("b")
  })

  test("bandit never samples before every member is warmed up", () => {
    let draws = 0
    const draw = () => {
      draws++
      return 0.5
    }
    const bandit = { parent: "bandit" as const, banditMinChildren: 2, draw }
    const ms = [member("a", 0, [1], 5, 5), member("b", 1, [1], 1, 0), member("c", 2, [1], 2, 0)]
    expect(selectParent(ms, bandit).id).toBe("b")
    expect(draws).toBe(0)
    const rand = rng(3)
    for (let run = 0; run < 100; run++) {
      const pool = Array.from({ length: 2 + Math.floor(rand() * 4) }, (_, i) =>
        member(`m${i}`, i, [i], Math.floor(rand() * 4)),
      )
      if (pool.every((m) => m.attempts >= 2)) continue
      selectParent(pool, bandit)
    }
    expect(draws).toBe(0)
  })

  test("bandit samples the posterior once warmed up and picks the highest draw, ties to the oldest", () => {
    const seen: [number, number][] = []
    const draws = [0.2, 0.9, 0.9]
    const draw = (a: number, b: number) => {
      seen.push([a, b])
      return draws[seen.length - 1] ?? 0
    }
    const ms = [member("a", 0, [1], 2, 1), member("b", 1, [1], 3, 0), member("c", 2, [1], 4, 4)]
    expect(selectParent(ms, { parent: "bandit", banditMinChildren: 2, draw }).id).toBe("b")
    expect(seen).toEqual([
      [2, 2],
      [1, 4],
      [5, 1],
    ])
  })

  test("bandit without an explicit draw or RNG state refuses to sample, and never reads ambient entropy", () => {
    const ms = [member("a", 0, [1], 2, 1), member("b", 1, [1], 3, 0)]
    const original = Math.random
    Math.random = () => {
      throw new Error("Math.random must not be called")
    }
    try {
      expect(() => selectParent(ms, { parent: "bandit", banditMinChildren: 2 })).toThrow(/draw function or rngState/)
      expect(selectParent(ms, { parent: "bandit", banditMinChildren: 2, rngState: 5 }).id).toBeDefined()
    } finally {
      Math.random = original
    }
  })

  test("bandit with an RNG state is deterministic and returns the advanced state", () => {
    const ms = [member("a", 0, [1], 2, 1), member("b", 1, [1], 3, 0), member("c", 2, [1], 4, 2)]
    const cfg = { parent: "bandit" as const, banditMinChildren: 2, rngState: 12345 }
    const first = selectParentWithState(ms, cfg)
    const again = selectParentWithState(ms, cfg)
    expect(again).toEqual(first)
    expect(first.rngState).not.toBe(12345)
    // Same state, same parent; across many states every member can win, and the state chains.
    const winners = new Set<string>()
    let state = 1
    for (let i = 0; i < 200; i++) {
      const r = selectParentWithState(ms, { ...cfg, rngState: state })
      winners.add(r.parent.id)
      state = r.rngState as number
    }
    expect(winners.size).toBeGreaterThan(1)
  })

  test("cold members leave the RNG state untouched, and nextUniform is pure and in [0, 1)", () => {
    const ms = [member("a", 0, [1], 0, 0), member("b", 1, [1], 5, 5)]
    const r = selectParentWithState(ms, { parent: "bandit", banditMinChildren: 2, rngState: 77 })
    expect(r.parent.id).toBe("a")
    expect(r.rngState).toBe(77)
    expect(nextUniform(9)).toEqual(nextUniform(9))
    const u = nextUniform(9)
    expect(u.value).toBeGreaterThanOrEqual(0)
    expect(u.value).toBeLessThan(1)
  })

  test("bandit is refused when max_rounds is below cap x min x 2", () => {
    expect(banditRefusal(19, 5, 2)).toContain("20")
    expect(banditRefusal(20, 5, 2)).toBeNull()
  })

  test("sampleBeta stays in (0, 1) and has the right mean", () => {
    const rand = rng(11)
    let sum = 0
    const n = 4000
    for (let i = 0; i < n; i++) {
      const x = sampleBeta(3, 1, rand)
      expect(x).toBeGreaterThan(0)
      expect(x).toBeLessThan(1)
      sum += x
    }
    expect(sum / n).toBeGreaterThan(0.72)
    expect(sum / n).toBeLessThan(0.78)
  })
})

describe("knee", () => {
  test("picks the member closest to the ideal point after normalizing each target", () => {
    const ms = [member("a", 0, [0, 100]), member("b", 1, [6, 60]), member("c", 2, [10, 0])]
    // normalized: a (0,1) b (0.6,0.6) c (1,0); distances to (1,1): 1, 0.566, 1
    expect(kneeMember(ms)?.id).toBe("b")
  })

  test("a target with zero range is omitted", () => {
    const ms = [member("a", 0, [5, 1]), member("b", 1, [5, 2]), member("c", 2, [5, 0])]
    expect(kneeMember(ms)?.id).toBe("b")
  })

  test("fixture: values near the float limits do not overflow the range", () => {
    const ms = [member("a", 0, [-1e308, 1]), member("b", 1, [0, 0]), member("c", 2, [1e308, -1])]
    expect(kneeMember(ms)?.id).toBe("b")
  })

  test("fixture: ties go to the oldest member", () => {
    const ms = [member("a", 0, [0, 10]), member("b", 1, [10, 0])]
    expect(kneeMember(ms)?.id).toBe("a")
    expect(kneeMember([member("x", 3, [1, 1]), member("y", 1, [1, 1])])?.id).toBe("y")
  })

  test("a single member is the knee, an empty frontier has none", () => {
    expect(kneeMember([member("a", 0, [1, 2])])?.id).toBe("a")
    expect(kneeMember([])).toBeUndefined()
  })
})

describe("frontier decision", () => {
  const cmp = (mean: number): Comparison => ({ n: 30, mean, sd: 0.1, se: 0.1 / Math.sqrt(30), df: 29, scale: 0 })
  const input = (means: Record<string, number>, extra: Partial<PolicyInput> = {}): PolicyInput => ({
    missingSlots: [],
    failedGates: [],
    guards: [],
    targets: Object.entries(means).map(([name, m]) => ({ name, splits: { all: cmp(m) }, minEffect: 0 })),
    stats: { alpha: 0.05, intervals: true },
    level: 0.95,
    requiredSplits: ["all"],
    rerunDone: false,
    ...extra,
  })

  test("one target up is enough to contend, even while another is down", () => {
    expect(decideFrontier(input({ speed: 0.5, quality: -0.5 })).action).toBe("contend")
  })

  test("no target up is a revert", () => {
    expect(decideFrontier(input({ speed: 0, quality: -0.5 })).action).toBe("revert")
  })

  test("a false gate is a revert even with a target up", () => {
    const d = decideFrontier(input({ speed: 0.5 }, { failedGates: [{ gate: "ok", split: "all" }] }))
    expect(d.action).toBe("revert")
  })

  test("missing slots ask for a rerun", () => {
    expect(decideFrontier(input({ speed: 0.5 }, { missingSlots: [{ case: "c1", rep: 0 }] })).action).toBe("rerun")
  })
})

describe("frontier redaction (review P2)", () => {
  test("a test-only gate failure with a train target down reads as not kept", () => {
    const cmp = (mean: number): Comparison => ({ n: 30, mean, sd: 0.1, se: 0.1 / Math.sqrt(30), df: 29, scale: 0 })
    const d = decideFrontier({
      missingSlots: [],
      failedGates: [{ gate: "g", split: "test" }],
      guards: [],
      targets: [{ name: "q", splits: { train: cmp(-0.5), test: cmp(0.5) }, minEffect: 0 }],
      stats: { alpha: 0.05, intervals: true },
      level: 0.95,
      requiredSplits: ["train", "test"],
      rerunDone: false,
    })
    expect(d.action).toBe("revert")
    expect(d.decision.reasons[0]?.redacted).toBe("not kept")
  })
})

describe("canonical summation: the result does not depend on the order of the targets", () => {
  const permutations = <T>(xs: readonly T[]): T[][] =>
    xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]))
  const pt = (id: string, seq: number, values: number[]): Point => ({ id, seq, values })

  test("P0: a tie between A and B evicts the newer one under every axis order", () => {
    const fixture = (axes: number[]) => {
      const order = (v: number[]) => axes.map((i) => v[i] as number)
      return [
        pt("e1", 0, order([0, 8, 20])),
        pt("e2", 1, order([8, 0, 15])),
        pt("B", 2, order([10, 12, 9])),
        pt("e3", 3, order([15, 20, 8])),
        pt("e4", 4, order([20, 14, 0])),
        pt("A", 5, order([9, 10, 10])),
      ]
    }
    for (const axes of permutations([0, 1, 2])) {
      const { evicted } = evictToCap(fixture(axes), 5)
      expect(evicted.map((p) => p.id)).toEqual(["A"])
    }
  })

  test("P1: an exact knee tie goes to the older member under every axis order", () => {
    const K = 2 ** 27
    const fixture = (axes: number[]) => {
      const order = (v: number[]) => axes.map((i) => v[i] as number)
      return [
        pt("x", 0, order([K, 0, 0])),
        pt("y", 1, order([0, K, 0])),
        pt("z", 2, order([0, 0, K])),
        pt("A", 3, order([K - 1, K - 1, K / 4])),
        pt("B", 4, order([K / 4, K - 1, K - 1])),
      ]
    }
    for (const axes of permutations([0, 1, 2])) expect(kneeMember(fixture(axes))?.id).toBe("A")
  })
})
