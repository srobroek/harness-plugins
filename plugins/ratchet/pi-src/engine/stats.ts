/**
 * Gate statistics (spec: Gate > Statistics): oriented paired differences, Student-t and Welch
 * intervals, one-sided improvement and regression tests, Holm correction, per-split verdicts,
 * point-estimate verdicts when intervals are off, and the minimum detectable effect.
 *
 * Pure and dependency-free. Distribution functions are implemented here (regularized incomplete
 * beta by continued fraction), so tests can compare them with reference values.
 */

import { stableMean, stableSd } from "./numeric.ts"
import type { CaseMeans } from "./rows.ts"
import { atMostWithin, exceeds, toleranceFor } from "./tolerance.ts"

export type Direction = "higher" | "lower"

/** Estimate of a mean difference, oriented so that positive is better. `se` and `df` are NaN below 2 samples. */
export type Comparison = {
  n: number
  mean: number
  sd: number
  se: number
  df: number
  /**
   * Largest magnitude of the original measurements behind `mean` (baseline and candidate values). The
   * rounding tolerance of every comparison scales with it, not with the difference. Required: a
   * comparison without its measurement scale would take a one-ULP artifact for an effect.
   */
  scale: number
  /**
   * Rounding bound of `mean` and `sd`, when it is tighter than the one of `scale`: for paired samples,
   * the tolerance of the largest measurement among the pairs that changed (an unchanged pair has an
   * exact difference of 0, so a large unchanged case does not widen it).
   */
  rounding?: number
}

/** Largest magnitude of the given measurements, ignoring non-finite ones. */
export const maxMagnitude = (values: readonly number[]): number =>
  values.reduce((m, v) => (Number.isFinite(v) ? Math.max(m, Math.abs(v)) : m), 0)

export type Interval = { lower: number; upper: number }

export type Verdict = "up" | "down" | "flat"

// ---------------------------------------------------------------- distribution functions

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
]

export function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x)
  const z = x - 1
  let a = 0.99999999999980993
  const t = z + LANCZOS.length - 0.5
  LANCZOS.forEach((c, i) => {
    a += c / (z + i + 1)
  })
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a)
}

/** Continued fraction for the incomplete beta function (modified Lentz). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const tiny = 1e-300
  let c = 1
  let d = 1 - ((a + b) * x) / (a + 1)
  if (Math.abs(d) < tiny) d = tiny
  d = 1 / d
  let h = d
  for (let m = 1; m <= 500; m++) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < tiny) d = tiny
    c = 1 + aa / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1))
    d = 1 + aa * d
    if (Math.abs(d) < tiny) d = tiny
    c = 1 + aa / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    const delta = d * c
    h *= delta
    if (Math.abs(delta - 1) < 1e-15) break
  }
  return h
}

/** Regularized incomplete beta function I_x(a, b). */
export function regularizedBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(a, b, x)) / a
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b
}

/** Student-t cumulative distribution function. `df` may be fractional (Welch). */
export function tCdf(t: number, df: number): number {
  if (Number.isNaN(t) || Number.isNaN(df) || df <= 0) return Number.NaN
  if (t === Number.POSITIVE_INFINITY) return 1
  if (t === Number.NEGATIVE_INFINITY) return 0
  const tail = 0.5 * regularizedBeta(df / (df + t * t), df / 2, 0.5)
  return t > 0 ? 1 - tail : tail
}

/** Student-t quantile: the t with `tCdf(t, df) = p`, by bracketing and bisection. */
export function tQuantile(p: number, df: number): number {
  if (!(p > 0 && p < 1) || !(df > 0)) return Number.NaN
  if (p === 0.5) return 0
  if (p < 0.5) return -tQuantile(1 - p, df)
  let lo = 0
  let hi = 1
  while (tCdf(hi, df) < p && hi < 1e12) hi *= 2
  for (let i = 0; i < 200 && hi - lo > 1e-13 * Math.max(1, hi); i++) {
    const mid = (lo + hi) / 2
    if (tCdf(mid, df) < p) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

// ---------------------------------------------------------------- samples and comparisons

export function mean(xs: readonly number[]): number {
  return stableMean(xs)
}

/** Sample variance (n - 1 denominator); NaN below 2 samples. */
export function variance(xs: readonly number[]): number {
  return stableSd(xs) ** 2
}

/** Orient a raw difference (candidate minus reference) so that positive is better. */
export function orient(direction: Direction, rawDifference: number): number {
  // `0 - x`, not `-x`: an unchanged value must orient to +0, not -0.
  return direction === "higher" ? rawDifference : 0 - rawDifference
}

/** Whether the comparison can carry an interval or a test (at least 2 samples). */
export const hasInterval = (c: Comparison): boolean => Number.isFinite(c.se) && Number.isFinite(c.df)

/** One oriented paired difference and the largest magnitude of the two measurements it came from. */
export type PairedDifference = { diff: number; magnitude: number }

/**
 * Mean oriented difference of paired samples, with a Student-t standard error. The comparison's
 * `scale` is derived from the original measurements of the pairs, so it cannot be left out.
 */
export function pairedComparison(pairs: readonly PairedDifference[]): Comparison {
  const orientedDiffs = pairs.map((p) => p.diff)
  const scale = maxMagnitude(pairs.map((p) => p.magnitude))
  const n = orientedDiffs.length
  const m = mean(orientedDiffs)
  const sd = stableSd(orientedDiffs)
  const rounding = toleranceFor(maxMagnitude(pairs.filter((p) => p.diff !== 0).map((p) => p.magnitude)))
  if (n < 2) return { n, mean: m, sd: Number.NaN, se: Number.NaN, df: Number.NaN, scale, rounding }
  return { n, mean: m, sd, se: sd / Math.sqrt(n), df: n - 1, scale, rounding }
}

/**
 * Welch's unpaired comparison of candidate and reference samples. The difference is oriented by
 * `direction`, so positive is better. `df` is the Welch-Satterthwaite value. With 0 spread in both
 * arms `df` falls back to nA + nB - 2.
 */
export function welchComparison(
  direction: Direction,
  candidate: readonly number[],
  reference: readonly number[],
): Comparison {
  const nA = candidate.length
  const nB = reference.length
  const meanA = stableMean(candidate)
  const meanB = stableMean(reference)
  const diff = orient(direction, meanA - meanB)
  const scaleOf = maxMagnitude([meanA, meanB])
  if (nA < 2 || nB < 2)
    return { n: Math.min(nA, nB), mean: diff, sd: Number.NaN, se: Number.NaN, df: Number.NaN, scale: scaleOf }
  // Standard errors of the arms, then everything relative to the larger one: no squaring underflows.
  const seA = stableSd(candidate) / Math.sqrt(nA)
  const seB = stableSd(reference) / Math.sqrt(nB)
  const scale = Math.max(seA, seB)
  const n = Math.min(nA, nB)
  if (scale === 0) {
    return { n, mean: diff, sd: 0, se: 0, df: nA + nB - 2, scale: scaleOf }
  }
  if (!Number.isFinite(scale)) return { n, mean: diff, sd: Number.NaN, se: Number.NaN, df: Number.NaN, scale: scaleOf }
  const qA = (seA / scale) ** 2
  const qB = (seB / scale) ** 2
  const se = scale * Math.sqrt(qA + qB)
  const df = (qA + qB) ** 2 / (qA ** 2 / (nA - 1) + qB ** 2 / (nB - 1))
  return { n, mean: diff, sd: se, se, df, scale: scaleOf }
}

/**
 * Oriented per-case differences of one metric, candidate against reference, over the cases that both
 * variants measured. Cases are sorted by id so results do not depend on object order.
 */
export function pairedCaseDifferences(
  direction: Direction,
  metric: string,
  candidate: CaseMeans,
  reference: CaseMeans,
): (PairedDifference & { caseId: string })[] {
  const out: (PairedDifference & { caseId: string })[] = []
  for (const caseId of Object.keys(candidate).sort()) {
    const a = Object.hasOwn(candidate, caseId) ? candidate[caseId]?.[metric] : undefined
    const b = Object.hasOwn(reference, caseId) ? reference[caseId]?.[metric] : undefined
    if (a === undefined || b === undefined) continue
    out.push({ caseId, diff: orient(direction, a - b), magnitude: maxMagnitude([a, b]) })
  }
  return out
}

/** Two-sided Student-t interval of the mean difference at `level` (for example 0.95). */
export function confidenceInterval(c: Comparison, level: number): Interval {
  if (!hasInterval(c)) return { lower: Number.NaN, upper: Number.NaN }
  const half = tQuantile(1 - (1 - level) / 2, c.df) * c.se
  return { lower: c.mean - half, upper: c.mean + half }
}

/** The one-sided bound used by guards: the upper bound of the loss is minus the lower bound of the gain. */
export function lossUpperBound(c: Comparison, level: number): number {
  return -confidenceInterval(c, level).lower
}

// ---------------------------------------------------------------- tests

/**
 * A comparison whose distance to `threshold` and whose spread are both rounding: gains that are all 0.7
 * in decimal (70 to 70.7, 30 to 30.7, 110 to 110.7) against a 0.7 minimum effect. Their t statistic
 * would be rounding divided by rounding. The tie only ever counts as "not above the bound", so it can
 * refuse a keep but never cause one; regressions are always tested on the measured spread.
 */
function roundingTie(c: Comparison, threshold: number): boolean {
  const tol = Math.max(c.rounding ?? toleranceFor(c.scale), toleranceFor(threshold))
  return Math.abs(c.mean - threshold) <= tol && c.se * Math.sqrt(c.n) <= tol
}

/**
 * One-sided p-value of H0 "gain <= threshold" against "gain > threshold". With zero standard error,
 * or a tie in rounding only, the answer is 0 above the threshold and 1 at or below it. NaN without an interval.
 */
export function pImprovement(c: Comparison, threshold: number): number {
  if (!hasInterval(c)) return Number.NaN
  if (c.se === 0) return exceeds(c.mean, threshold, c.scale) ? 0 : 1
  // A tie in rounding is at the bound, never above it, whatever the floating-point midpoint says.
  if (roundingTie(c, threshold)) return 1
  return 1 - tCdf((c.mean - threshold) / c.se, c.df)
}

/** One-sided p-value of H0 "loss <= 0" against "loss > 0", that is "gain >= 0" against "gain < 0". Rounding never hides a loss: any measured spread is tested. */
export function pRegression(c: Comparison): number {
  if (!hasInterval(c)) return Number.NaN
  if (c.se === 0) return exceeds(-c.mean, 0, c.scale) ? 0 : 1
  return tCdf(c.mean / c.se, c.df)
}

export type HolmResult = { adjusted: number[]; reject: boolean[] }

/**
 * Holm step-down correction. `adjusted[i]` is the Holm-adjusted p-value of `p[i]`, and `reject[i]`
 * is whether it is at or below `alpha`. The input order is preserved.
 */
export function holm(p: readonly number[], alpha: number): HolmResult {
  const order = p.map((value, i) => ({ value, i })).sort((a, b) => a.value - b.value || a.i - b.i)
  const adjusted: number[] = new Array(p.length).fill(Number.NaN)
  let running = 0
  order.forEach(({ value, i }, rank) => {
    running = Math.max(running, Math.min(1, (p.length - rank) * value))
    adjusted[i] = running
  })
  return { adjusted, reject: adjusted.map((a) => atMostWithin(a, alpha)) }
}

// ---------------------------------------------------------------- target verdicts

export type SplitName = "train" | "test"

export type TargetInput = {
  name: string
  /** Oriented comparison of candidate against reference, per split. Without a split, only `all`. */
  splits: Partial<Record<SplitName | "all", Comparison>>
  /** Smallest gain that counts, in the metric's unit. */
  minEffect: number
}

export type TargetVerdict = {
  name: string
  /** Overall verdict: `down` on any split wins, then `up` on every split, else `flat`. */
  verdict: Verdict
  /** Each split's own verdict, with its own Holm correction for `up`. */
  perSplit: Partial<Record<SplitName | "all", Verdict>>
  /** The larger improvement p-value over the splits (intervals on), else NaN. */
  pImprovement: number
  /** Holm-adjusted `pImprovement` across the targets (intervals on), else NaN. */
  pAdjusted: number
}

export type GateStatsOptions = {
  alpha: number
  intervals: boolean
  /**
   * Splits that every target must have a comparison for (`all`, or `train` and `test`). An absent
   * required split refuses the gate. Without it, only the supplied splits are checked.
   */
  requiredSplits?: readonly (SplitName | "all")[]
}

export type GateStats =
  | { ok: true; targets: TargetVerdict[] }
  | { ok: false; reason: "insufficient_samples"; missing: { target: string; split: string; n: number }[] }

/** Comparisons the gate cannot use: a required split that is absent, or (intervals on) one below 2 samples. */
function missingComparisons(
  targets: readonly TargetInput[],
  options: GateStatsOptions,
): { target: string; split: string; n: number }[] {
  const missing: { target: string; split: string; n: number }[] = []
  for (const t of targets) {
    for (const split of options.requiredSplits ?? [])
      if (t.splits[split] === undefined) missing.push({ target: t.name, split, n: 0 })
    for (const [split, c] of Object.entries(t.splits)) {
      if (c === undefined) continue
      // An empty or non-finite comparison is no evidence, with intervals on or off.
      if (c.n < 1 || !Number.isFinite(c.mean) || (options.intervals && !hasInterval(c)))
        missing.push({ target: t.name, split, n: c.n })
    }
  }
  return missing
}

/**
 * Verdicts for the targets (spec Gate > Statistics, items 4 to 7).
 *
 * Intervals on: the improvement p-value of a target is the larger of its split p-values, Holm
 * corrected across targets at `alpha`. Regression tests use `alpha` without correction on each split.
 * Per-split `up` uses each split's own p-values with their own Holm correction.
 *
 * Intervals off: `up` when the gain exceeds `minEffect`, `down` when the loss exceeds it, per split;
 * `up` overall needs `up` on every split.
 *
 * With intervals on and any comparison below 2 samples, the result is a refusal naming the slots.
 */
export function evaluateTargets(targets: readonly TargetInput[], options: GateStatsOptions): GateStats {
  const { alpha, intervals } = options
  const missing = missingComparisons(targets, options)
  if (missing.length > 0) return { ok: false, reason: "insufficient_samples", missing }

  const splitNames = [...new Set(targets.flatMap((t) => Object.keys(t.splits)))].sort() as (SplitName | "all")[]
  const perSplitUp = new Map<string, boolean>()
  const perSplitDown = new Map<string, boolean>()
  const pBySplit = new Map<string, number[]>()

  for (const split of splitNames) {
    const ps = targets.map((t) => {
      const c = t.splits[split]
      return c === undefined ? 1 : intervals ? pImprovement(c, t.minEffect) : Number.NaN
    })
    pBySplit.set(split, ps)
    const rejected = intervals ? holm(ps, alpha).reject : []
    targets.forEach((t, i) => {
      const c = t.splits[split]
      const key = `${t.name}\u0000${split}`
      if (c === undefined) return
      if (intervals) {
        perSplitUp.set(key, rejected[i] === true)
        perSplitDown.set(key, atMostWithin(pRegression(c), alpha))
      } else {
        perSplitUp.set(key, exceeds(c.mean, t.minEffect, c.scale))
        perSplitDown.set(key, exceeds(-c.mean, t.minEffect, c.scale))
      }
    })
  }

  const combined = targets.map((t, i) => {
    const ps = Object.keys(t.splits).map((split) => pBySplit.get(split)?.[i] ?? Number.NaN)
    return intervals && ps.length > 0 ? Math.max(...ps) : Number.NaN
  })
  const overall = intervals ? holm(combined, alpha) : { adjusted: combined.map(() => Number.NaN), reject: [] }

  const out = targets.map((t, i): TargetVerdict => {
    const splits = Object.keys(t.splits) as (SplitName | "all")[]
    const perSplit: Partial<Record<SplitName | "all", Verdict>> = {}
    for (const split of splits) {
      const key = `${t.name}\u0000${split}`
      perSplit[split] = perSplitDown.get(key) ? "down" : perSplitUp.get(key) ? "up" : "flat"
    }
    const anyDown = splits.some((s) => perSplitDown.get(`${t.name}\u0000${s}`))
    const up = intervals ? overall.reject[i] === true : splits.length > 0 && splits.every((s) => perSplitUp.get(`${t.name}\u0000${s}`))
    return {
      name: t.name,
      verdict: anyDown ? "down" : up ? "up" : "flat",
      perSplit,
      pImprovement: combined[i] ?? Number.NaN,
      pAdjusted: overall.adjusted[i] ?? Number.NaN,
    }
  })
  return { ok: true, targets: out }
}
