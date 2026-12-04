/**
 * Minimum detectable effect (spec: Pilot): the smallest true gain that the gate detects with the
 * stated power. Power is solved with the non-central t distribution (AS 243, Lenth 1989), not with a
 * sum of central quantiles, which falls short of the stated power at small df.
 *
 * The gate's test is one-sided at `alpha / tests` (Holm's first step, the strictest) on
 * `(gain - minEffect) / se`. A true gain `d` gives that statistic the non-centrality
 * `(d - minEffect) / se`. A split gate needs every split to pass, so its power is the product of the
 * splits' powers at the same true gain. That product is conditional on the splits' measurements being
 * independent: the cases are disjoint, but shared measurement drift can correlate them, so it is an
 * estimate of the joint power, not a guarantee.
 *
 * The Welch comparison uses the Satterthwaite df for its df, and its standard error as `se`. The gate's
 * df is itself random, so a fixed-df power is only trusted from `MIN_WELCH_N` samples per arm; below
 * that the Welch MDE is declined (NaN). The approximation is checked against simulation in `power.test.ts`.
 *
 * Power is computed by conditioning on the chi distribution of the variance estimate, which stays
 * accurate at large non-centrality where the AS 243 series underflows.
 */

import { logGamma, regularizedBeta, tCdf, tQuantile } from "./stats.ts"

/** Regularized incomplete gamma, returning `[P, Q]` for shape `a` and `x >= 0`. */
function gammaPQ(a: number, x: number): [number, number] {
  if (x <= 0) return [0, 1]
  const front = Math.exp(-x + a * Math.log(x) - logGamma(a))
  if (x < a + 1) {
    let term = 1 / a
    let sum = term
    for (let n = 1; n < 1000; n++) {
      term *= x / (a + n)
      sum += term
      if (Math.abs(term) < Math.abs(sum) * 1e-16) break
    }
    const p = front * sum
    return [p, 1 - p]
  }
  const tiny = 1e-300
  let b = x + 1 - a
  let c = 1 / tiny
  let d = 1 / b
  let h = d
  for (let i = 1; i < 1000; i++) {
    const an = -i * (i - a)
    b += 2
    d = an * d + b
    if (Math.abs(d) < tiny) d = tiny
    c = b + an / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    const delta = d * c
    h *= delta
    if (Math.abs(delta - 1) < 1e-16) break
  }
  const q = front * h
  return [1 - q, q]
}

/** Standard normal cumulative distribution function. */
export function normalCdf(x: number): number {
  const [p, q] = gammaPQ(0.5, (x * x) / 2)
  return x >= 0 ? 0.5 * (1 + p) : 0.5 * q
}

/**
 * Cumulative distribution function of the non-central t distribution with `df` degrees of freedom
 * (may be fractional) and non-centrality `ncp`: algorithm AS 243 as in R's `pnt`.
 */
export function noncentralTCdf(t: number, df: number, ncp: number): number {
  if (Number.isNaN(t) || Number.isNaN(df) || Number.isNaN(ncp) || !(df > 0)) return Number.NaN
  if (ncp === 0) return tCdf(t, df)
  const negate = t < 0
  const tt = negate ? -t : t
  const del = negate ? -ncp : ncp
  let tnc = 0
  const x = (tt * tt) / (tt * tt + df)
  if (x > 0) {
    const lambda = del * del
    let p = 0.5 * Math.exp(-0.5 * lambda)
    let q = Math.sqrt(2 / Math.PI) * p * del
    let s = 0.5 - p
    const a0 = 0.5
    const b = 0.5 * df
    const rxb = (1 - x) ** b
    const albeta = 0.5 * Math.log(Math.PI) + logGamma(b) - logGamma(0.5 + b)
    let xodd = regularizedBeta(x, a0, b)
    let godd = 2 * rxb * Math.exp(a0 * Math.log(x) - albeta)
    tnc = b * x
    let xeven = tnc < Number.EPSILON ? tnc : 1 - rxb
    let geven = tnc * rxb
    tnc = p * xodd + q * xeven
    let a = a0
    for (let en = 1; en <= 10000; en++) {
      a += 1
      xodd -= godd
      xeven -= geven
      godd *= (x * (a + b - 1)) / a
      geven *= (x * (a + b - 0.5)) / (a + 0.5)
      p *= lambda / (2 * en)
      q *= lambda / (2 * en + 1)
      s -= p
      tnc += p * xodd + q * xeven
      if (Math.abs(2 * s * (xodd - godd)) < 1e-13) break
    }
  }
  tnc += normalCdf(-del)
  tnc = Math.min(tnc, 1)
  return negate ? 1 - tnc : tnc
}

/** One split's test: its standard error and degrees of freedom. */
export type MdePart = { se: number; df: number }

export type MdeOptions = {
  /** Number of targets sharing the alpha through Holm; the strictest step uses `alpha / tests`. */
  tests?: number
  /** Power of the gate, default 0.8. For several splits this is the joint power. */
  power?: number
  /** Smallest gain that counts, in the metric's unit, default 0. The MDE includes it. */
  minEffect?: number
}

/**
 * P(T > crit) for T non-central t with `df` and non-centrality `ncp`, by integrating the normal tail
 * over the chi density of the scale: `T = (Z + ncp) / S`, with `S = sqrt(V / df)` and `V ~ chi2(df)`.
 * Stable for any `ncp`; Simpson's rule on a fixed grid.
 */
export function noncentralTSurvival(crit: number, df: number, ncp: number): number {
  if (!(df > 0) || Number.isNaN(crit) || Number.isNaN(ncp)) return Number.NaN
  const root = Math.sqrt(df)
  const hi = root + 14
  const steps = 4000
  const h = hi / steps
  const logNorm = -((df / 2 - 1) * Math.LN2 + logGamma(df / 2))
  // The chi density of x times P(Z > crit * x / sqrt(df) - ncp).
  const f = (x: number) => {
    const tail = 1 - normalCdf((crit * x) / root - ncp)
    if (x <= 0) return df === 1 ? Math.exp(logNorm) * tail : 0
    return Math.exp(logNorm + (df - 1) * Math.log(x) - (x * x) / 2) * tail
  }
  let sum = f(0) + f(hi)
  for (let i = 1; i < steps; i++) sum += f(i * h) * (i % 2 === 0 ? 2 : 4)
  return Math.min(1, Math.max(0, (sum * h) / 3))
}

/** Probability that one split's one-sided test passes when the true gain is `gain`. */
export function testPower(part: MdePart, alpha: number, gain: number, options: MdeOptions = {}): number {
  const { tests = 1, minEffect = 0 } = options
  if (part.se === 0) return gain > minEffect ? 1 : 0
  const crit = tQuantile(1 - alpha / tests, part.df)
  return noncentralTSurvival(crit, part.df, (gain - minEffect) / part.se)
}

/**
 * Smallest true gain at which the gate passes with probability `power`, when every split in `parts`
 * must pass. NaN when a part has no positive df or a negative se.
 */
export function mdeJoint(parts: readonly MdePart[], alpha: number, options: MdeOptions = {}): number {
  const { power = 0.8, minEffect = 0 } = options
  if (parts.length === 0 || parts.some((p) => !(p.df > 0) || !(p.se >= 0))) return Number.NaN
  const widest = Math.max(...parts.map((p) => p.se))
  if (widest === 0) return minEffect
  // Solve in units of the widest standard error, so the answer does not depend on the metric's unit.
  const norm = parts.map((p) => ({ se: p.se / widest, df: p.df }))
  const crit = norm.map((p) => tQuantile(1 - alpha / (options.tests ?? 1), p.df))
  const joint = (x: number) =>
    norm.reduce(
      (acc, p, i) => acc * (p.se === 0 ? (x > 0 ? 1 : 0) : noncentralTSurvival(crit[i] as number, p.df, x / p.se)),
      1,
    )
  let lo = 0
  let hi = 1
  for (let i = 0; i < 80 && joint(hi) < power; i++) {
    lo = hi
    hi *= 2
  }
  for (let i = 0; i < 200 && hi - lo > 1e-12 * Math.max(1, hi); i++) {
    const mid = (lo + hi) / 2
    if (joint(mid) < power) lo = mid
    else hi = mid
  }
  return minEffect + ((lo + hi) / 2) * widest
}

/** MDE from one standard error and df, repeated over `splits` identical splits that must all pass. */
export function mdeFromStandardError(
  se: number,
  df: number,
  alpha: number,
  options: MdeOptions & { splits?: number } = {},
): number {
  return mdeJoint(Array.from({ length: options.splits ?? 1 }, () => ({ se, df })), alpha, options)
}

/** The test of a paired comparison: `sd` of the per-case differences over `n` pairs. NaN below 2 pairs. */
export function pairedPart(sd: number, n: number): MdePart {
  return n < 2 ? { se: Number.NaN, df: Number.NaN } : { se: sd / Math.sqrt(n), df: n - 1 }
}

/** Smallest arm size for which a fixed-df Welch power is trusted (the gate's df is random). */
export const MIN_WELCH_N = 5

/**
 * The test of a Welch comparison of two arms: Satterthwaite df. NaN below `MIN_WELCH_N` per arm, where
 * the gate's sample-dependent df and cutoff make a fixed-df 80% MDE overstate the power.
 */
export function welchPart(sdCandidate: number, nCandidate: number, sdReference: number, nReference: number): MdePart {
  if (nCandidate < MIN_WELCH_N || nReference < MIN_WELCH_N) return { se: Number.NaN, df: Number.NaN }
  const qA = sdCandidate ** 2 / nCandidate
  const qB = sdReference ** 2 / nReference
  const df =
    qA + qB === 0
      ? nCandidate + nReference - 2
      : (qA + qB) ** 2 / (qA ** 2 / (nCandidate - 1) + qB ** 2 / (nReference - 1))
  return { se: Math.sqrt(qA + qB), df }
}

/** MDE of a paired comparison at the given power. */
export function mdePaired(sd: number, n: number, alpha: number, options: MdeOptions & { splits?: number } = {}): number {
  const { se, df } = pairedPart(sd, n)
  return mdeFromStandardError(se, df, alpha, options)
}

/** MDE of a Welch comparison of two arms with the given standard deviations and sizes. */
export function mdeWelch(
  sdCandidate: number,
  nCandidate: number,
  sdReference: number,
  nReference: number,
  alpha: number,
  options: MdeOptions & { splits?: number } = {},
): number {
  const { se, df } = welchPart(sdCandidate, nCandidate, sdReference, nReference)
  return mdeFromStandardError(se, df, alpha, options)
}
