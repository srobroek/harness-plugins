import { describe, expect, test } from "bun:test"
import {
  mdeFromStandardError,
  mdeJoint,
  mdePaired,
  mdeWelch,
  noncentralTSurvival,
  normalCdf,
  pairedPart,
  testPower,
  welchPart,
} from "./power.ts"
import { pairedComparison, pImprovement, tQuantile, welchComparison } from "./stats.ts"
import { pairedOf } from "./test-helpers.ts"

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
  return { sample: (n: number, mu = 0, sigma = 1) => Array.from({ length: n }, () => normal(mu, sigma)) }
}

/** P(T' <= t) by Simpson integration of Phi(t * sqrt(u / df) - ncp) over the chi-square(df) density of u. */
function nctByIntegration(t: number, df: number, ncp: number): number {
  const logDensity = (u: number) => (df / 2 - 1) * Math.log(u) - u / 2 - (df / 2) * Math.log(2) - lgamma(df / 2)
  const upper = df + 40 * Math.sqrt(2 * df) + 40
  const n = 200000
  const h = upper / n
  let sum = 0
  for (let i = 0; i <= n; i++) {
    const u = Math.max(i * h, 1e-300)
    const w = i === 0 || i === n ? 1 : i % 2 === 1 ? 4 : 2
    const f = i === 0 && df < 2 ? 0 : Math.exp(logDensity(u))
    sum += w * f * normalCdf(t * Math.sqrt(u / df) - ncp)
  }
  return (sum * h) / 3
}

function lgamma(x: number): number {
  // Stirling series, enough for x >= 0.5 after shifting up.
  let shift = 0
  let v = x
  while (v < 10) {
    shift += Math.log(v)
    v += 1
  }
  const series = (v - 0.5) * Math.log(v) - v + 0.5 * Math.log(2 * Math.PI) + 1 / (12 * v) - 1 / (360 * v ** 3)
  return series - shift
}

describe("normalCdf", () => {
  test("matches reference values", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 12)
    expect(normalCdf(1.96)).toBeCloseTo(0.9750021048517795, 10)
    expect(normalCdf(-3)).toBeCloseTo(0.0013498980316301, 12)
    expect(normalCdf(8)).toBeCloseTo(1, 12)
  })
})

describe("noncentralTSurvival", () => {
  test.each([
    [6.313752, 2, 2.5],
    [2.0, 5, 1],
    [1.8331, 9, 3],
    [3.1, 4.7, 2],
    [-1, 6, 0.5],
    [2.5, 12, -1],
  ])("t=%f df=%f ncp=%f agrees with numerical integration", (t, df, ncp) => {
    expect(noncentralTSurvival(t, df, ncp)).toBeCloseTo(1 - nctByIntegration(t, df, ncp), 5)
  })

  test("is stable where a series would underflow", () => {
    expect(noncentralTSurvival(63.6567, 1, 39)).toBeGreaterThan(0.4)
  })
})

describe("minimum detectable effect at true 80% power", () => {
  test("two pairs: the central-quantile sum gives about 77% power, the MDE gives 80%", () => {
    const part = pairedPart(1, 2, 0)
    const central = (tQuantile(0.95, 1) + tQuantile(0.8, 1)) * part.se
    expect(testPower(part, 0.05, central)).toBeLessThan(0.79)
    const mde = mdePaired(1, 2, 0, 0.05)
    expect(mde).toBeGreaterThan(central)
    expect(testPower(part, 0.05, mde)).toBeCloseTo(0.8, 6)
  })

  test("large df approaches the normal-theory value", () => {
    expect(mdePaired(1, 2000, 0, 0.05)).toBeCloseTo((1.6448536 + 0.8416212) / Math.sqrt(2000), 3)
  })

  test("Holm over k targets uses alpha / k and raises the MDE", () => {
    expect(mdePaired(1, 10, 0, 0.05, { tests: 3 })).toBeGreaterThan(mdePaired(1, 10, 0, 0.05))
    const part = pairedPart(1, 10, 0)
    expect(testPower(part, 0.05, mdePaired(1, 10, 0, 0.05, { tests: 3 }), { tests: 3 })).toBeCloseTo(0.8, 6)
  })

  test("a minimum effect shifts the MDE by exactly that amount", () => {
    expect(mdePaired(1, 8, 0, 0.05, { minEffect: 0.5 })).toBeCloseTo(mdePaired(1, 8, 0, 0.05) + 0.5, 8)
  })

  test("a split gate needs both tests to pass, so its MDE is larger and its joint power is 80%", () => {
    const one = mdePaired(1, 6, 0, 0.05)
    const two = mdePaired(1, 6, 0, 0.05, { splits: 2 })
    expect(two).toBeGreaterThan(one)
    const parts = [pairedPart(1, 6, 0), pairedPart(1, 6, 0)]
    const joint = parts.reduce((acc, p) => acc * testPower(p, 0.05, two), 1)
    expect(joint).toBeCloseTo(0.8, 6)
  })

  test("splits of different size solve the product of their own powers", () => {
    const parts = [pairedPart(1, 6, 0), pairedPart(1.5, 4, 0)]
    const gain = mdeJoint(parts, 0.05)
    expect(parts.reduce((acc, p) => acc * testPower(p, 0.05, gain), 1)).toBeCloseTo(0.8, 6)
  })

  test("shrinks with n, scales with sd, and is NaN without an interval", () => {
    expect(mdePaired(1, 40, 0, 0.05)).toBeLessThan(mdePaired(1, 10, 0, 0.05))
    expect(mdePaired(2, 10, 0, 0.05)).toBeCloseTo(2 * mdePaired(1, 10, 0, 0.05), 8)
    expect(mdePaired(1, 1, 0, 0.05)).toBeNaN()
    expect(mdeFromStandardError(1, 0, 0, 0.05)).toBeNaN()
    expect(mdeJoint([], 0.05)).toBeNaN()
  })

  test("zero spread detects anything above the minimum effect", () => {
    expect(mdeFromStandardError(0, 5, 0, 0.05, { minEffect: 0.3 })).toBe(0.3)
  })

  test("a paired design that targets the MDE detects it about 80% of the time in simulation", () => {
    const n = 2
    const effect = mdePaired(1, n, 0, 0.05)
    const r = rng(7)
    const sims = 4000
    let detected = 0
    for (let i = 0; i < sims; i++) if (pImprovement(pairedOf(r.sample(n, effect, 1)), 0) <= 0.05) detected++
    expect(detected / sims).toBeGreaterThan(0.77)
    expect(detected / sims).toBeLessThan(0.83)
  })

  test("Welch uses the lower-bound df min(n) - 1 and a scale-safe standard error", () => {
    expect(welchPart(2, 5, 1, 8, 0).df).toBe(4)
    expect(welchPart(2, 5, 1, 8, 0).se).toBeCloseTo(Math.sqrt(4 / 5 + 1 / 8), 12)
    expect(welchPart(1, 1, 1, 5, 0).se).toBeNaN()
    expect(mdeWelch(1, 1, 1, 5, 0, 0.05)).toBeNaN()
  })

  test("Welch MDE is conservative with unequal arms: simulated power is at least 80%", () => {
    const [sdA, nA, sdB, nB] = [2, 5, 1, 8]
    const effect = mdeWelch(sdA, nA, sdB, nB, 0, 0.05)
    const r = rng(19)
    const sims = 4000
    let detected = 0
    for (let i = 0; i < sims; i++) {
      const c = welchComparison("higher", r.sample(nA, effect, sdA), r.sample(nB, 0, sdB))
      if (pImprovement(c, 0) <= 0.05) detected++
    }
    expect(detected / sims).toBeGreaterThanOrEqual(0.8)
  })

  test("Welch MDE keeps 80% power for equal 5v5 arms under Holm over 100 targets", () => {
    const effect = mdeWelch(1, 5, 1, 5, 0, 0.05, { tests: 100 })
    const r = rng(23)
    const sims = 20000
    let detected = 0
    for (let i = 0; i < sims; i++) {
      const c = welchComparison("higher", r.sample(5, effect, 1), r.sample(5, 0, 1))
      if (pImprovement(c, 0) <= 0.05 / 100) detected++
    }
    expect(detected / sims).toBeGreaterThanOrEqual(0.8)
  })

  test("Welch MDE works at 2 samples per arm and declines below", () => {
    expect(mdeWelch(1, 2, 1, 2, 0, 0.05)).toBeGreaterThan(0)
    expect(mdeWelch(1, 1, 1, 2, 0, 0.05)).toBeNaN()
  })

  test("Welch MDE is scale invariant at extreme magnitudes", () => {
    const unit = mdeWelch(1, 5, 2, 6, 0, 0.05)
    for (const k of [1e-100, 1e-200, 1e150]) expect(mdeWelch(k, 5, 2 * k, 6, 0, 0.05) / k).toBeCloseTo(unit, 8)
  })

  test("stays correct at large non-centrality (Holm over 10 targets, two pairs)", () => {
    const mde = mdePaired(1, 2, 0, 0.05, { tests: 10 })
    expect(mde).toBeGreaterThan(39 / Math.SQRT2)
    const r = rng(11)
    const sims = 20000
    let detected = 0
    const crit = tQuantile(1 - 0.005, 1)
    for (let i = 0; i < sims; i++) {
      const c = pairedOf(r.sample(2, mde, 1))
      if ((c.mean / c.se) > crit) detected++
    }
    expect(detected / sims).toBeGreaterThan(0.77)
    expect(detected / sims).toBeLessThan(0.83)
  })

  test("the MDE scales exactly with the metric's unit", () => {
    for (const k of [1e-14, 1e-6, 1e9]) expect(mdeFromStandardError(k, 5, 0, 0.05) / k).toBeCloseTo(mdeFromStandardError(1, 5, 0, 0.05), 8)
  })
})
