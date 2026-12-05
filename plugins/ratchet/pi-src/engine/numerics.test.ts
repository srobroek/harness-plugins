import { describe, expect, test } from "bun:test"
import { checkGuard, parseBudget, resolveBudget } from "./budget.ts"
import { stableMean, stableSd, stableSum } from "./numeric.ts"
import { decideRatchet, type PolicyInput } from "./policy-ratchet.ts"
import { mdeJoint, normalCdf, testPower } from "./power.ts"
import { perCaseMeans, type ResultRow } from "./rows.ts"
import { evaluateTargets, maxMagnitude, pairedCaseDifferences, pairedComparison, pImprovement, pRegression, welchComparison } from "./stats.ts"
import { pairedOf } from "./test-helpers.ts"
import { atMostWithin, exceeds, reaches, toleranceFor, ulp } from "./tolerance.ts"

const row = (c: string, rep: number, score: number): ResultRow => ({
  case: c,
  rep,
  metrics: { score },
  gates: {},
  status: "ok",
})

/** Small deterministic PRNG (mulberry32), so the property test is reproducible. */
function rng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffled<T>(xs: readonly T[], next: () => number): T[] {
  const out = [...xs]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[out[i], out[j]] = [out[j] as T, out[i] as T]
  }
  return out
}

describe("paired comparisons carry the measurement scale", () => {
  test("a one-ULP artifact on 0.3 is flat when the scale comes from the measurements", () => {
    const cand = { a: { score: 0.30000000000000004 }, b: { score: 0.30000000000000004 } }
    const base = { a: { score: 0.3 }, b: { score: 0.3 } }
    const pairs = pairedCaseDifferences("higher", "score", cand, base)
    const c = pairedComparison(pairs)
    expect(c.scale).toBe(0.30000000000000004)
    const r = evaluateTargets([{ name: "score", splits: { all: c }, minEffect: 0 }], { alpha: 0.05, intervals: true })
    expect(r.ok && r.targets[0]?.verdict).toBe("flat")
  })

  test("the zero-noise power check uses the same threshold rule as the gate", () => {
    const s = 0.30000000000000004
    expect(testPower({ se: 0, df: 5, scale: s }, 0.05, s - 0.3)).toBe(0)
    expect(testPower({ se: 0, df: 5, scale: s }, 0.05, 0.1)).toBe(1)
  })

  test("mdeJoint gives a zero-noise split the same threshold as testPower", () => {
    const zero = { se: 0, df: 5, scale: 1e6 }
    const noisy = { se: 1e-12, df: 5, scale: 1e6 }
    const mde = mdeJoint([zero, noisy], 0.05)
    expect(testPower(zero, 0.05, mde)).toBe(1)
    expect(testPower(noisy, 0.05, mde)).toBeGreaterThanOrEqual(0.79)
  })
})

const verdictOf = (baseline: ResultRow[], candidate: ResultRow[]) => {
  const diffs = pairedCaseDifferences("higher", "score", perCaseMeans(candidate), perCaseMeans(baseline))
  const stats = evaluateTargets(
    [{ name: "score", splits: { all: pairedComparison(diffs) }, minEffect: 0 }],
    { alpha: 0.05, intervals: true },
  )
  if (!stats.ok) throw new Error("refused")
  return stats.targets[0]?.verdict
}

describe("order-independent numerics", () => {
  test("stableSum is compensated and order independent", () => {
    expect(stableSum([1e16, 1, -1e16])).toBe(1)
    expect(stableMean([0.1, 0.2, 0.3])).toBe(stableMean([0.3, 0.2, 0.1]))
    expect(stableMean([])).toBeNaN()
  })

  test("stableSd survives squares that underflow", () => {
    expect(stableSd([1e-200, 2e-200]) / 1e-200).toBeCloseTo(Math.SQRT1_2, 12)
    expect(stableSd([5, 5, 5])).toBe(0)
  })

  test("P0: reordered identical reps give exactly equal means and a flat verdict", () => {
    const reps = [0.1, 0.2, 0.3]
    const make = (order: number[]) =>
      ["a", "b"].flatMap((c) => order.map((i) => row(c, i, reps[i] as number)))
    const baseline = make([2, 1, 0])
    const candidate = make([0, 1, 2])
    expect(perCaseMeans(baseline)).toEqual(perCaseMeans(candidate))
    expect(verdictOf(baseline, candidate)).toBe("flat")
  })

  test("property: identical multisets in any order are flat", () => {
    const next = rng(12345)
    for (let trial = 0; trial < 200; trial++) {
      const cases = 2 + Math.floor(next() * 5)
      const reps = 1 + Math.floor(next() * 6)
      const magnitude = 10 ** Math.floor(next() * 12 - 6)
      const rows: ResultRow[] = []
      for (let c = 0; c < cases; c++)
        for (let r = 0; r < reps; r++) rows.push(row(`c${c}`, r, (next() - 0.5) * magnitude))
      expect(verdictOf(shuffled(rows, next), shuffled(rows, next))).toBe("flat")
    }
  })

  test("differences are exact: a one-byte loss at 2^40 is a loss, in paired and Welch comparisons", () => {
    const big = 1_099_511_627_776
    const d = pairedCaseDifferences("lower", "bytes", { a: { bytes: big + 1 } }, { a: { bytes: big } })
    expect(d[0]?.diff).toBe(-1)
    const paired = pairedOf([-1, -1, -1])
    expect(paired.mean).toBe(-1)
    const welch = welchComparison("lower", [big + 1, big + 1, big + 1], [big, big, big])
    expect(welch.mean).toBe(-1)
    expect(welch.se).toBe(0)
  })

  test("constant samples average to the value itself, with exactly zero variance", () => {
    expect(stableMean([0.1, 0.1, 0.1])).toBe(0.1)
    expect(stableSd([0.1, 0.1, 0.1])).toBe(0)
    const c = welchComparison("higher", [0.1, 0.1, 0.1], [0.1, 0.1, 0.1])
    expect(c.mean).toBe(0)
    expect(c.se).toBe(0)
  })

  test("identical readings of an unchanged guard do not cost budget; the target gain is kept", () => {
    const guardCmp = welchComparison("lower", [0.1, 0.1, 0.1], [0.1, 0.1, 0.1])
    const d = decideRatchet({
      missingSlots: [],
      failedGates: [],
      guards: [{ name: "g", splits: { all: guardCmp }, limit: 0 }],
      targets: [{ name: "t", splits: { all: pairedOf([5, 6, 5.5, 6.5, 5.2, 5.8]) }, minEffect: 0 }],
      stats: { alpha: 0.05, intervals: true },
      requiredSplits: ["all"],
      level: 0.95,
      rerunDone: false,
    })
    expect(d.action).toBe("keep")
  })

  test("a zero-budget guard sees a one-byte regression and reverts", () => {
    const guardCmp = welchComparison("lower", [1_099_511_627_777, 1_099_511_627_777], [1_099_511_627_776, 1_099_511_627_776])
    const d = decideRatchet({
      missingSlots: [],
      failedGates: [],
      guards: [{ name: "g", splits: { all: guardCmp }, limit: 0 }],
      targets: [{ name: "t", splits: { all: pairedOf([5, 6, 5.5, 6.5, 5.2, 5.8]) }, minEffect: 0 }],
      stats: { alpha: 0.05, intervals: true },
      requiredSplits: ["all"],
      level: 0.95,
      rerunDone: false,
    })
    expect(d.action).toBe("revert")
  })

  test("missing guard evidence is refused, with intervals off as well", () => {
    for (const intervals of [false, true]) {
      const d = decideRatchet({
        missingSlots: [],
        failedGates: [],
        guards: [{ name: "g", splits: { all: pairedOf([]) }, limit: 5 }],
        targets: [{ name: "t", splits: { all: pairedOf([5, 6, 5.5, 6.5, 5.2, 5.8]) }, minEffect: 0 }],
        stats: { alpha: 0.05, intervals },
        requiredSplits: ["all"],
        level: 0.95,
        rerunDone: false,
      })
      expect(d.action).toBe("refused")
    }
    expect(checkGuard({ all: pairedOf([Number.NaN, 1]) }, 5, { intervals: false, level: 0.95 }).ok).toBe(false)
  })
})

describe("scale-safe spread and power", () => {
  test("P1: tiny nonzero variance is not read as zero noise", () => {
    const c = pairedOf([1e-200, 2e-200])
    expect(c.se / 1e-200).toBeCloseTo(0.5, 10)
    const p = pImprovement(c, 0)
    expect(p).toBeGreaterThan(0.09)
    expect(p).toBeLessThan(0.11)
    const scaled = pImprovement(pairedOf([1, 2]), 0)
    expect(p).toBeCloseTo(scaled, 10)
  })

  test("Welch standard error is scale safe", () => {
    const a = welchComparison("higher", [2e-200, 3e-200, 4e-200], [1e-200, 1.5e-200, 1.2e-200])
    const b = welchComparison("higher", [2, 3, 4], [1, 1.5, 1.2])
    expect(a.df).toBeCloseTo(b.df, 8)
    expect(a.se / 1e-200).toBeCloseTo(b.se, 8)
  })

  test("normalCdf returns the tail limits for huge arguments", () => {
    expect(normalCdf(1e200)).toBe(1)
    expect(normalCdf(-1e200)).toBe(0)
    expect(normalCdf(Number.POSITIVE_INFINITY)).toBe(1)
    expect(normalCdf(Number.NaN)).toBeNaN()
  })

  test("P1: a vastly narrower split does not collapse the joint MDE", () => {
    const alone = mdeJoint([{ se: 1, df: 4, scale: 0 }], 0.05)
    const joint = mdeJoint(
      [
        { se: 1, df: 4, scale: 0 },
        { se: 1e-200, df: 4, scale: 0 },
      ],
      0.05,
    )
    expect(Number.isFinite(joint)).toBe(true)
    expect(joint).toBeGreaterThan(alone * 0.99)
    expect(joint).toBeLessThan(alone * 1.5)
  })
})

describe("redacted reasons are a function of train data only", () => {
  const strong = pairedOf([5, 6, 5.5, 6.5, 5.2, 5.8])
  const input = (failedGates: PolicyInput["failedGates"]): PolicyInput => ({
    missingSlots: [],
    failedGates,
    guards: [],
    targets: [{ name: "t", splits: { train: strong, test: strong }, minEffect: 0 }],
    stats: { alpha: 0.05, intervals: true },
    requiredSplits: ["train", "test"],
    level: 0.95,
    rerunDone: false,
  })

  test("P2: the same train gate failure reads the same whether or not test also fails", () => {
    const trainOnly = decideRatchet(input([{ gate: "x", split: "train" }]))
    const both = decideRatchet(
      input([
        { gate: "x", split: "train" },
        { gate: "y", split: "test" },
      ]),
    )
    expect(trainOnly.reasons[0]?.redacted).toBe("gate false: x")
    expect(both.reasons[0]?.redacted).toBe("gate false: x")
    expect(both.reasons[0]?.text).toBe("gate false: x, y")
  })

  test("a test-only gate failure stays redacted", () => {
    expect(decideRatchet(input([{ gate: "y", split: "test" }])).reasons[0]?.redacted).toBe("not kept")
  })

  test("P2: the train guard reason does not change when the test guard comparison is missing", () => {
    const over = pairedOf([-5, -6, -5.5, -6.5, -5.2, -5.8])
    const run = (testCmp: typeof strong | undefined) =>
      decideRatchet({
        ...input([{ gate: "y", split: "test" }]),
        guards: [{ name: "g", splits: { train: over, ...(testCmp ? { test: testCmp } : {}) }, limit: 1 }],
      }).reasons[0]?.redacted
    expect(run(over)).toBe("guard over budget: g")
    expect(run(undefined)).toBe("guard over budget: g")
  })
})

describe("rounding tolerance at a budget or a minimum effect", () => {
  const limitOf = (text: string, base: number): number => {
    const b = parseBudget(text)
    if (!b.ok) throw new Error(b.reason)
    const r = resolveBudget(b.budget, base)
    if (!r.ok) throw new Error(r.reason)
    return r.limit
  }
  test("P0: 100 to 129 requests is within a 29% budget", () => {
    const limit = limitOf("29%", 100)
    expect(limit).toBe(29)
    const c = checkGuard({ all: welchComparison("lower", [129, 129, 129], [100, 100, 100]) }, limit, { intervals: false, level: 0.95 })
    expect(c.ok && c.within).toBe(true)
    const over = checkGuard({ all: welchComparison("lower", [129.01, 129.01, 129.01], [100, 100, 100]) }, limit, { intervals: false, level: 0.95 })
    expect(over.ok && over.within).toBe(false)
  })

  test("P0: 1.00 s to 1.05 s is within an absolute 0.05 s budget", () => {
    const c = checkGuard({ all: welchComparison("lower", [1.05, 1.05, 1.05], [1, 1, 1]) }, 0.05, { intervals: false, level: 0.95 })
    expect(c.ok && c.within).toBe(true)
    const over = checkGuard({ all: welchComparison("lower", [1.0501, 1.0501, 1.0501], [1, 1, 1]) }, 0.05, { intervals: false, level: 0.95 })
    expect(over.ok && over.within).toBe(false)
  })

  test("P0: one byte at 2^40 still exceeds a zero budget", () => {
    const big = 1_099_511_627_776
    const c = checkGuard({ all: welchComparison("lower", [big + 1, big + 1, big + 1], [big, big, big]) }, 0, { intervals: false, level: 0.95 })
    expect(c.ok && c.within).toBe(false)
  })

  test("P0: 1.00 to 1.01 is flat at a 1% minimum effect, and 1.00 to 1.0101 is up", () => {
    const verdict = (candidate: number) => {
      const cmp = welchComparison("higher", [candidate, candidate, candidate], [1, 1, 1])
      const r = evaluateTargets([{ name: "t", splits: { all: cmp }, minEffect: 0.01 * 1 }], { alpha: 0.05, intervals: false })
      return r.ok ? r.targets[0]?.verdict : "refused"
    }
    expect(verdict(1.01)).toBe("flat")
    expect(verdict(1.0101)).toBe("up")
    expect(verdict(0.99)).toBe("flat")
    expect(verdict(0.9899)).toBe("down")
  })

  test("P0: the tolerance scales with the original measurements, not with the difference", () => {
    const guard = (candidate: number, baseline: number, limit: number) => {
      const c = checkGuard({ all: welchComparison("lower", [candidate, candidate, candidate], [baseline, baseline, baseline]) }, limit, {
        intervals: false,
        level: 0.95,
      })
      return c.ok && c.within
    }
    expect(guard(2.41, 2.4, 0.01)).toBe(true)
    expect(guard(2.4101, 2.4, 0.01)).toBe(false)
    expect(guard(129, 100, 29)).toBe(true)
    const flat = (candidate: number) => {
      const cmp = welchComparison("higher", [candidate, candidate, candidate], [70, 70, 70])
      const r = evaluateTargets([{ name: "t", splits: { all: cmp }, minEffect: 0.01 * 70 }], { alpha: 0.05, intervals: false })
      return r.ok ? r.targets[0]?.verdict : "refused"
    }
    expect(flat(70.7)).toBe("flat")
    expect(flat(70.71)).toBe("up")
  })

  test("726b.1: paired gains that are all 0.7 in decimal are flat at a 1% minimum effect with intervals on", () => {
    const reference: Record<string, { score: number }> = {}
    const candidate: Record<string, { score: number }> = {}
    const base = [70, 70, 70, 70, 70, 70, 70, 70, 30, 110]
    base.forEach((b, i) => {
      reference[`c${i}`] = { score: b }
      candidate[`c${i}`] = { score: b + 0.7 }
    })
    const verdict = (gain: number) => {
      for (const [i, b] of base.entries()) candidate[`c${i}`] = { score: b + gain }
      const cmp = pairedComparison(pairedCaseDifferences("higher", "score", candidate, reference))
      const r = evaluateTargets([{ name: "t", splits: { all: cmp }, minEffect: 0.01 * 70 }], { alpha: 0.05, intervals: true })
      return r.ok ? r.targets[0]?.verdict : "refused"
    }
    expect(verdict(0.7)).toBe("flat")
    expect(verdict(0.71)).toBe("up")
  })

  test("726b.1: a real spread is kept: three cases from 1 to 2 beside one unchanged case at 2^50 are still a regression", () => {
    const big = 2 ** 50
    const cmp = pairedComparison(pairedCaseDifferences("lower", "m", { a: { m: 2 }, b: { m: 2 }, c: { m: 2 }, d: { m: big } }, { a: { m: 1 }, b: { m: 1 }, c: { m: 1 }, d: { m: big } }))
    expect(cmp.sd).toBeGreaterThan(0)
    expect(pRegression(cmp)).toBeLessThan(0.05)
    expect(welchComparison("higher", [70.7, 70.70001, 70.7], [70, 70, 70]).se).toBeGreaterThan(0)
  })

  test("726b.1: a changed large case cannot hide a regression either, paired or Welch", () => {
    const big = 2 ** 50
    const paired = pairedComparison(pairedCaseDifferences("lower", "m", { a: { m: 2 }, b: { m: 2 }, c: { m: 2 }, d: { m: big + 2 } }, { a: { m: 1 }, b: { m: 1 }, c: { m: 1 }, d: { m: big } }))
    expect(pRegression(paired)).toBeLessThan(0.05)
    const welch = welchComparison("lower", [big + 1, big + 1, big + 1, big + 2], [big, big, big, big])
    expect(pRegression(welch)).toBeLessThan(0.05)
  })

  test("726b.1: a tie at a floating-point midpoint is never above the bound", () => {
    const c = { n: 2, mean: 2 + 2 * Number.EPSILON, sd: Math.SQRT2, se: 1, df: 1, scale: 1, rounding: 2 }
    expect(pImprovement(c, Number.EPSILON)).toBe(1)
  })

  test("726b.1: a zero-budget guard is not passed by the rounding of a large unchanged case", () => {
    const big = 2 ** 50
    const cmp = pairedComparison(pairedCaseDifferences("lower", "m", { a: { m: 2 }, b: { m: 2 }, c: { m: 2 }, d: { m: big } }, { a: { m: 1 }, b: { m: 1 }, c: { m: 1 }, d: { m: big } }))
    expect(cmp.rounding).toBeLessThan(1e-9)
    expect(cmp.scale).toBe(big)
  })

  test("paired comparisons carry the largest measurement magnitude", () => {
    const diffs = pairedCaseDifferences("lower", "m", { a: { m: 2.41 }, b: { m: 9 } }, { a: { m: 2.4 }, b: { m: 9 } })
    expect(maxMagnitude(diffs.map((d) => d.magnitude))).toBe(9)
    expect(pairedOf(diffs.map((d) => d.diff), 9).scale).toBe(9)
  })

  test("the tolerance is 8 real ULP of the largest magnitude", () => {
    expect(ulp(1)).toBe(Number.EPSILON)
    expect(ulp(1.9999)).toBe(Number.EPSILON)
    expect(ulp(2)).toBe(2 * Number.EPSILON)
    expect(ulp(0)).toBe(0)
    expect(toleranceFor(2 ** 40, 0)).toBe(8 * 2 ** -12)
  })

  test("the helpers: within up to 8 ULP of the larger operand, and no wider", () => {
    expect(atMostWithin(28.999999999999996, 29)).toBe(true)
    expect(exceeds(0.010000000000000009, 0.01)).toBe(false)
    expect(exceeds(0.0101, 0.01)).toBe(true)
    expect(exceeds(1, 0)).toBe(true)
    expect(exceeds(1_099_511_627_777, 1_099_511_627_776)).toBe(true)
    expect(atMostWithin(Number.POSITIVE_INFINITY, 5)).toBe(false)
    expect(reaches(29.999999999999996, 30)).toBe(true)
    expect(reaches(29.9, 30)).toBe(false)
  })

  test("P2: the redacted target reason does not change when the test comparison is omitted", () => {
    const worse = pairedOf([-5, -6, -5.5, -6.5, -5.2, -5.8])
    const strong = pairedOf([5, 6, 5.5, 6.5, 5.2, 5.8])
    const run = (testCmp: typeof strong | undefined) =>
      decideRatchet({
        missingSlots: [],
        failedGates: [{ gate: "y", split: "test" }],
        guards: [],
        targets: [{ name: "t", splits: { train: worse, ...(testCmp ? { test: testCmp } : {}) }, minEffect: 0 }],
        stats: { alpha: 0.05, intervals: true },
        requiredSplits: ["train", "test"],
        level: 0.95,
        rerunDone: false,
      }).reasons[0]?.redacted
    expect(run(strong)).toBe("target worse beyond noise: t")
    expect(run(undefined)).toBe("target worse beyond noise: t")
  })
})
