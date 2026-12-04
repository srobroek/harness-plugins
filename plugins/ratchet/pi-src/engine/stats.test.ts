import { describe, expect, test } from "bun:test"
import {
  type Comparison,
  confidenceInterval,
  evaluateTargets,
  hasInterval,
  holm,
  lossUpperBound,
  mdeFromStandardError,
  mdePaired,
  mdeWelch,
  mean,
  orient,
  pairedCaseDifferences,
  pairedComparison,
  pImprovement,
  pRegression,
  regularizedBeta,
  tCdf,
  tQuantile,
  variance,
  welchComparison,
} from "./stats.ts"

/** Seeded generator (mulberry32) and Box-Muller normals, so simulations are repeatable. */
function rng(seed: number) {
  let a = seed >>> 0
  const uniform = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const normal = (mu = 0, sigma = 1) => {
    const u = 1 - uniform()
    const v = uniform()
    return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
  return { uniform, normal, sample: (n: number, mu = 0, sigma = 1) => Array.from({ length: n }, () => normal(mu, sigma)) }
}

describe("distribution functions against reference values", () => {
  test("regularizedBeta: closed forms", () => {
    expect(regularizedBeta(0.3, 1, 1)).toBeCloseTo(0.3, 12)
    expect(regularizedBeta(0.25, 2, 1)).toBeCloseTo(0.0625, 12)
    expect(regularizedBeta(0.5, 3, 3)).toBeCloseTo(0.5, 12)
    expect(regularizedBeta(0, 2, 2)).toBe(0)
    expect(regularizedBeta(1, 2, 2)).toBe(1)
  })

  test("tCdf: Cauchy (df 1) and df 2 closed forms", () => {
    for (const t of [-5, -1, 0.3, 2, 10]) {
      expect(tCdf(t, 1)).toBeCloseTo(0.5 + Math.atan(t) / Math.PI, 11)
      expect(tCdf(t, 2)).toBeCloseTo(0.5 + t / (2 * Math.sqrt(2 + t * t)), 11)
    }
  })

  test("tCdf: symmetry, limits and bad input", () => {
    expect(tCdf(0, 7)).toBe(0.5)
    expect(tCdf(1.3, 7) + tCdf(-1.3, 7)).toBeCloseTo(1, 12)
    expect(tCdf(Number.POSITIVE_INFINITY, 3)).toBe(1)
    expect(tCdf(Number.NEGATIVE_INFINITY, 3)).toBe(0)
    expect(tCdf(1, 0)).toBeNaN()
  })

  // Critical values from standard t tables (scipy.stats.t.ppf agrees to the digits shown).
  test.each([
    [0.975, 1, 12.7062047],
    [0.975, 2, 4.3026527],
    [0.975, 4, 2.7764451],
    [0.975, 9, 2.2621572],
    [0.975, 30, 2.0422725],
    [0.95, 10, 1.8124611],
    [0.95, 9, 1.8331129],
    [0.8, 9, 0.8834039],
    [0.8, 4, 0.9409646],
  ])("tQuantile(%f, df %f) = %f", (p, df, expected) => {
    expect(tQuantile(p, df)).toBeCloseTo(expected, 5)
  })

  test("tQuantile inverts tCdf, is antisymmetric and rejects bad input", () => {
    expect(tQuantile(0.5, 5)).toBe(0)
    expect(tQuantile(0.025, 4)).toBeCloseTo(-2.7764451, 5)
    expect(tCdf(tQuantile(0.9, 5.882353), 5.882353)).toBeCloseTo(0.9, 10)
    expect(tQuantile(0, 5)).toBeNaN()
    expect(tQuantile(1, 5)).toBeNaN()
    expect(tQuantile(0.9, 0)).toBeNaN()
  })
})

describe("samples and comparisons", () => {
  test("mean and variance", () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5)
    expect(mean([])).toBeNaN()
    expect(variance([1, 2, 3, 4])).toBeCloseTo(5 / 3, 12)
    expect(variance([1])).toBeNaN()
  })

  test("orient flips the sign for lower-is-better metrics", () => {
    expect(orient("higher", 2)).toBe(2)
    expect(orient("lower", 2)).toBe(-2)
  })

  test("pairedComparison: t interval for known data", () => {
    // diffs 1..5: mean 3, sd sqrt(2.5), se sqrt(0.5), df 4; 95% half width 2.7764451 * 0.7071068
    const c = pairedComparison([1, 2, 3, 4, 5])
    expect(c).toMatchObject({ n: 5, mean: 3, df: 4 })
    expect(c.se).toBeCloseTo(Math.sqrt(0.5), 12)
    const ci = confidenceInterval(c, 0.95)
    expect(ci.lower).toBeCloseTo(3 - 1.963, 3)
    expect(ci.upper).toBeCloseTo(3 + 1.963, 3)
  })

  test("welchComparison: Welch-Satterthwaite df and interval for known data", () => {
    // x = 2,4,6,8,10 (mean 6, var 10), y = 1..5 (mean 3, var 2.5): se^2 = 2 + 0.5, df = 6.25 / 1.0625
    const c = welchComparison("higher", [2, 4, 6, 8, 10], [1, 2, 3, 4, 5])
    expect(c.mean).toBe(3)
    expect(c.se).toBeCloseTo(Math.sqrt(2.5), 12)
    expect(c.df).toBeCloseTo(5.882353, 5)
    const ci = confidenceInterval(c, 0.95)
    const half = tQuantile(0.975, 5.882353) * Math.sqrt(2.5)
    expect(ci.lower).toBeCloseTo(3 - half, 4)
    expect(half).toBeCloseTo(3.8906, 2)
  })

  test("welchComparison orients lower-is-better and handles zero spread", () => {
    const c = welchComparison("lower", [1, 1, 1], [3, 3, 3])
    expect(c.mean).toBe(2)
    expect(c.se).toBe(0)
    expect(c.df).toBe(4)
  })

  test("fewer than 2 samples gives no interval", () => {
    expect(hasInterval(pairedComparison([1]))).toBe(false)
    expect(hasInterval(welchComparison("higher", [1], [1, 2]))).toBe(false)
    expect(confidenceInterval(pairedComparison([1]), 0.95).lower).toBeNaN()
    expect(pImprovement(pairedComparison([1]), 0)).toBeNaN()
    expect(pRegression(pairedComparison([1]))).toBeNaN()
  })

  test("pairedCaseDifferences orients, pairs by case and skips unmatched cases", () => {
    const cand = { b: { t: 8 }, a: { t: 10 }, c: { t: 1 } }
    const ref = { a: { t: 12 }, b: { t: 7 }, d: { t: 1 } }
    expect(pairedCaseDifferences("lower", "t", cand, ref)).toEqual([
      { caseId: "a", diff: 2 },
      { caseId: "b", diff: -1 },
    ])
    expect(pairedCaseDifferences("higher", "missing", cand, ref)).toEqual([])
  })
})

describe("one-sided tests", () => {
  const c: Comparison = { n: 10, mean: 1, sd: 1, se: 1 / Math.sqrt(10), df: 9 }

  test("improvement p-value matches the t distribution", () => {
    // t = 1 / (1/sqrt 10) = 3.1623 with df 9: one-sided p about 0.0058
    expect(pImprovement(c, 0)).toBeCloseTo(1 - tCdf(Math.sqrt(10), 9), 12)
    expect(pImprovement(c, 0)).toBeGreaterThan(0.005)
    expect(pImprovement(c, 0)).toBeLessThan(0.0065)
  })

  test("a minimum effect raises the bar", () => {
    expect(pImprovement(c, 0.9)).toBeGreaterThan(pImprovement(c, 0))
    expect(pImprovement(c, 1)).toBeCloseTo(0.5, 12)
  })

  test("regression p-value is small for a clear loss and large for a gain", () => {
    expect(pRegression({ ...c, mean: -1 })).toBeLessThan(0.01)
    expect(pRegression(c)).toBeGreaterThan(0.99)
  })

  test("zero standard error decides by the sign alone", () => {
    const flat: Comparison = { n: 3, mean: 2, sd: 0, se: 0, df: 2 }
    expect(pImprovement(flat, 1)).toBe(0)
    expect(pImprovement(flat, 2)).toBe(1)
    expect(pRegression(flat)).toBe(1)
    expect(pRegression({ ...flat, mean: -1 })).toBe(0)
  })

  test("lossUpperBound is minus the lower bound of the gain", () => {
    const ci = confidenceInterval(c, 0.95)
    expect(lossUpperBound(c, 0.95)).toBeCloseTo(-ci.lower, 12)
    expect(lossUpperBound({ ...c, mean: -1 }, 0.95)).toBeGreaterThan(1)
  })
})

describe("holm", () => {
  test("adjusts and rejects in step-down order, keeping the input order", () => {
    const r = holm([0.01, 0.04, 0.03], 0.05)
    expect(r.adjusted[0]).toBeCloseTo(0.03, 12)
    expect(r.adjusted[1]).toBeCloseTo(0.06, 12)
    expect(r.adjusted[2]).toBeCloseTo(0.06, 12)
    expect(r.reject).toEqual([true, false, false])
  })

  test("adjusted values are monotone and capped at 1", () => {
    const r = holm([0.5, 0.001, 0.2], 0.05)
    expect(r.adjusted[1]).toBeCloseTo(0.003, 12)
    expect(r.adjusted[2]).toBeCloseTo(0.4, 12)
    expect(r.adjusted[0]).toBeCloseTo(0.5, 12)
    expect(holm([0.9, 0.8], 0.05).adjusted.every((a) => a <= 1)).toBe(true)
  })

  test("a single p-value is unchanged, and an empty list is empty", () => {
    expect(holm([0.03], 0.05)).toEqual({ adjusted: [0.03], reject: [true] })
    expect(holm([], 0.05)).toEqual({ adjusted: [], reject: [] })
  })
})

describe("minimum detectable effect", () => {
  test("paired: (t(0.95, 9) + t(0.8, 9)) * sd / sqrt(n)", () => {
    expect(mdePaired(1, 10, 0.05)).toBeCloseTo((1.8331129 + 0.8834039) / Math.sqrt(10), 5)
  })

  test("Holm over k targets uses alpha / k and raises the MDE", () => {
    const one = mdePaired(1, 10, 0.05, 1)
    const three = mdePaired(1, 10, 0.05, 3)
    expect(three).toBeCloseTo((tQuantile(1 - 0.05 / 3, 9) + 0.8834039) / Math.sqrt(10), 5)
    expect(three).toBeGreaterThan(one)
  })

  test("shrinks with n, scales with sd, and is NaN without an interval", () => {
    expect(mdePaired(1, 40, 0.05)).toBeLessThan(mdePaired(1, 10, 0.05))
    expect(mdePaired(2, 10, 0.05)).toBeCloseTo(2 * mdePaired(1, 10, 0.05), 10)
    expect(mdePaired(1, 1, 0.05)).toBeNaN()
    expect(mdeFromStandardError(1, 0, 0.05)).toBeNaN()
  })

  test("Welch uses the Satterthwaite df", () => {
    const se = Math.sqrt(10 / 5 + 2.5 / 5)
    expect(mdeWelch(Math.sqrt(10), 5, Math.sqrt(2.5), 5, 0.05)).toBeCloseTo(
      (tQuantile(0.95, 5.882353) + tQuantile(0.8, 5.882353)) * se,
      4,
    )
    expect(mdeWelch(1, 1, 1, 5, 0.05)).toBeNaN()
  })

  test("a design that targets the MDE detects it with about 80% power in simulation", () => {
    const n = 12
    const sd = 1
    const effect = mdePaired(sd, n, 0.05)
    const r = rng(7)
    let detected = 0
    const sims = 3000
    for (let i = 0; i < sims; i++) {
      const c = pairedComparison(r.sample(n, effect, sd))
      if (pImprovement(c, 0) <= 0.05) detected++
    }
    // The t quantile sum is the usual approximation to the non-central t, so allow a few points.
    expect(detected / sims).toBeGreaterThan(0.74)
    expect(detected / sims).toBeLessThan(0.86)
  })
})

describe("evaluateTargets with intervals", () => {
  const opts = { alpha: 0.05, intervals: true }
  const strong = pairedComparison([5, 6, 5.5, 6.5, 5.2, 5.8])
  const loss = pairedComparison([-5, -6, -5.5, -6.5, -5.2, -5.8])
  const noise = pairedComparison([1, -1, 0.5, -0.5, 0.2, -0.2])

  test("up, down and flat on a single comparison", () => {
    const r = evaluateTargets(
      [
        { name: "u", splits: { all: strong }, minEffect: 0 },
        { name: "d", splits: { all: loss }, minEffect: 0 },
        { name: "f", splits: { all: noise }, minEffect: 0 },
      ],
      opts,
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.targets.map((t) => t.verdict)).toEqual(["up", "down", "flat"])
    expect(r.targets[0]?.perSplit).toEqual({ all: "up" })
  })

  test("a minimum effect turns a small gain into flat", () => {
    const r = evaluateTargets([{ name: "u", splits: { all: strong }, minEffect: 100 }], opts)
    expect(r.ok && r.targets[0]?.verdict).toBe("flat")
  })

  test("with a split, up needs both splits and the p-value is the larger one", () => {
    const r = evaluateTargets([{ name: "t", splits: { train: strong, test: noise }, minEffect: 0 }], opts)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const [t] = r.targets
    expect(t?.verdict).toBe("flat")
    expect(t?.perSplit).toEqual({ train: "up", test: "flat" })
    expect(t?.pImprovement).toBeCloseTo(pImprovement(noise, 0), 12)
  })

  test("down on either split makes the target down", () => {
    const r = evaluateTargets([{ name: "t", splits: { train: strong, test: loss }, minEffect: 0 }], opts)
    expect(r.ok && r.targets[0]?.verdict).toBe("down")
    expect(r.ok && r.targets[0]?.perSplit).toEqual({ train: "up", test: "down" })
  })

  test("Holm over targets: a borderline target is not up once another target is tested", () => {
    const borderline = pairedComparison([1.8, -0.2, 1.5, -0.3, 1.2, 0.4, 1.0, 0.1])
    const p = pImprovement(borderline, 0)
    expect(p).toBeLessThan(0.05)
    expect(p).toBeGreaterThan(0.0125)
    const alone = evaluateTargets([{ name: "b", splits: { all: borderline }, minEffect: 0 }], opts)
    expect(alone.ok && alone.targets[0]?.verdict).toBe("up")
    const withOthers = evaluateTargets(
      [
        { name: "b", splits: { all: borderline }, minEffect: 0 },
        { name: "n1", splits: { all: noise }, minEffect: 0 },
        { name: "n2", splits: { all: noise }, minEffect: 0 },
        { name: "n3", splits: { all: noise }, minEffect: 0 },
      ],
      opts,
    )
    expect(withOthers.ok && withOthers.targets[0]?.verdict).toBe("flat")
    expect(withOthers.ok && withOthers.targets[0]?.pAdjusted).toBeCloseTo(Math.min(1, 4 * p), 12)
  })

  test("regression tests are not Holm corrected, so more targets never hide a down", () => {
    const r = evaluateTargets(
      [
        { name: "d", splits: { all: loss }, minEffect: 0 },
        ...[1, 2, 3, 4, 5].map((i) => ({ name: `f${i}`, splits: { all: noise }, minEffect: 0 })),
      ],
      opts,
    )
    expect(r.ok && r.targets[0]?.verdict).toBe("down")
  })

  test("refuses with the missing slots when a comparison has fewer than 2 samples", () => {
    const r = evaluateTargets(
      [
        { name: "a", splits: { train: strong, test: pairedComparison([1]) }, minEffect: 0 },
        { name: "b", splits: { train: strong, test: strong }, minEffect: 0 },
      ],
      opts,
    )
    expect(r).toEqual({ ok: false, reason: "insufficient_samples", missing: [{ target: "a", split: "test", n: 1 }] })
  })
})

describe("evaluateTargets with intervals off", () => {
  const opts = { alpha: 0.05, intervals: false }
  const point = (m: number): Comparison => pairedComparison([m])

  test("verdicts come from the point estimate and the minimum effect", () => {
    const r = evaluateTargets(
      [
        { name: "u", splits: { all: point(0.02) }, minEffect: 0.01 },
        { name: "d", splits: { all: point(-0.02) }, minEffect: 0.01 },
        { name: "f", splits: { all: point(0.005) }, minEffect: 0.01 },
        { name: "f2", splits: { all: point(-0.005) }, minEffect: 0.01 },
      ],
      opts,
    )
    expect(r.ok && r.targets.map((t) => t.verdict)).toEqual(["up", "down", "flat", "flat"])
    expect(r.ok && r.targets[0]?.pImprovement).toBeNaN()
  })

  test("a gain exactly at the minimum effect is flat", () => {
    const r = evaluateTargets([{ name: "e", splits: { all: point(0.01) }, minEffect: 0.01 }], opts)
    expect(r.ok && r.targets[0]?.verdict).toBe("flat")
  })

  test("with a split, up needs both", () => {
    const r = evaluateTargets([{ name: "s", splits: { train: point(1), test: point(0) }, minEffect: 0.5 }], opts)
    expect(r.ok && r.targets[0]?.verdict).toBe("flat")
    expect(r.ok && r.targets[0]?.perSplit).toEqual({ train: "up", test: "flat" })
  })
})

describe("properties in simulation", () => {
  const alpha = 0.05

  test("a candidate drawn from the baseline distribution is kept at or below alpha (paired, one target)", () => {
    const r = rng(11)
    const sims = 4000
    let kept = 0
    for (let i = 0; i < sims; i++) {
      const diffs = Array.from({ length: 8 }, () => r.normal(10, 2) - r.normal(10, 2))
      const res = evaluateTargets([{ name: "t", splits: { all: pairedComparison(diffs) }, minEffect: 0 }], { alpha, intervals: true })
      if (res.ok && res.targets[0]?.verdict === "up") kept++
    }
    expect(kept / sims).toBeLessThanOrEqual(alpha + 0.015)
  })

  test("a null candidate is kept at or below alpha across three targets and two splits (Holm)", () => {
    const r = rng(23)
    const sims = 3000
    let kept = 0
    for (let i = 0; i < sims; i++) {
      const targets = ["a", "b", "c"].map((name) => ({
        name,
        splits: {
          train: pairedComparison(r.sample(10)),
          test: pairedComparison(r.sample(6)),
        },
        minEffect: 0,
      }))
      const res = evaluateTargets(targets, { alpha, intervals: true })
      if (res.ok && res.targets.some((t) => t.verdict === "up")) kept++
    }
    expect(kept / sims).toBeLessThanOrEqual(alpha + 0.015)
  })

  test("a null candidate is kept at or below alpha with Welch reps of one case", () => {
    const r = rng(31)
    const sims = 4000
    let kept = 0
    for (let i = 0; i < sims; i++) {
      const c = welchComparison("higher", r.sample(5, 100, 5), r.sample(5, 100, 5))
      if (pImprovement(c, 0) <= alpha) kept++
    }
    expect(kept / sims).toBeLessThanOrEqual(alpha + 0.015)
  })

  test("the regression test flags a null candidate as down at about alpha, not more", () => {
    const r = rng(41)
    const sims = 4000
    let down = 0
    for (let i = 0; i < sims; i++) if (pRegression(pairedComparison(r.sample(8))) <= alpha) down++
    expect(down / sims).toBeLessThanOrEqual(alpha + 0.015)
    expect(down / sims).toBeGreaterThan(alpha - 0.02)
  })

  test("interval width shrinks as n grows", () => {
    const r = rng(53)
    const meanWidth = (n: number) => {
      let total = 0
      const sims = 400
      for (let i = 0; i < sims; i++) {
        const ci = confidenceInterval(pairedComparison(r.sample(n, 0, 3)), 0.95)
        total += ci.upper - ci.lower
      }
      return total / sims
    }
    const widths = [3, 6, 12, 24, 48].map(meanWidth)
    for (let i = 1; i < widths.length; i++) expect(widths[i] as number).toBeLessThan(widths[i - 1] as number)
  })

  test("a 95% interval covers the true mean about 95% of the time", () => {
    const r = rng(67)
    const sims = 3000
    let covered = 0
    for (let i = 0; i < sims; i++) {
      const ci = confidenceInterval(pairedComparison(r.sample(6, 2, 1)), 0.95)
      if (ci.lower <= 2 && 2 <= ci.upper) covered++
    }
    expect(covered / sims).toBeGreaterThan(0.93)
    expect(covered / sims).toBeLessThan(0.97)
  })
})
