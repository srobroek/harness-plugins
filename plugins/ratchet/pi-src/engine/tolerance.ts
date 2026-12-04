/**
 * Comparison with a rounding tolerance. A budget, a minimum effect or a cap that a value equals up to
 * floating-point rounding counts as reached, not as exceeded: 100 to 129 requests is within a 29%
 * budget, 2.40 to 2.41 s is within a 0.01 s budget, and 70 to 70.7 is not a gain over a 1% minimum
 * effect. The rounding error of a difference comes from the measurements that produced it, so the
 * tolerance is 8 ULP of the largest magnitude involved: the original measurements (`scale`), the
 * compared value and the limit. It is not a relative snap on the difference, so a real difference
 * stays visible at any scale: one byte at 2^40 is 4096 units of the 8-ULP tolerance there.
 */

const ULPS = 8

/** The spacing of doubles at `x` (the exact power of two, not an `EPSILON` multiple). 0 for 0 or a non-finite `x`. */
export function ulp(x: number): number {
  const m = Math.abs(x)
  if (m === 0 || !Number.isFinite(m)) return 0
  const exponent = Math.max(Math.floor(Math.log2(m)), -1022)
  // `log2` can round across a power of two; step back when 2^exponent is above m.
  const e = 2 ** exponent > m ? exponent - 1 : exponent
  return 2 ** (Math.max(e, -1022) - 52)
}

/** The tolerance for comparing values whose magnitudes are `magnitudes` (8 ULP of the largest). */
export const toleranceFor = (...magnitudes: number[]): number =>
  ULPS * ulp(Math.max(0, ...magnitudes.map((m) => Math.abs(m))))

/**
 * `a` is at most `limit`, up to rounding. `scale` is the magnitude of the original measurements that
 * produced `a`. A non-finite operand compares as a plain `<=`.
 */
export function atMostWithin(a: number, limit: number, scale = 0): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(limit)) return a <= limit
  return a <= limit + toleranceFor(a, limit, scale)
}

/** `a` is above `cutoff` by more than rounding. The negation of `atMostWithin`. */
export const exceeds = (a: number, cutoff: number, scale = 0): boolean => !atMostWithin(a, cutoff, scale)

/** `a` has reached `cap`, up to rounding: `a >= cap` with the same tolerance. */
export function reaches(a: number, cap: number, scale = 0): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(cap)) return a >= cap
  return a >= cap - toleranceFor(a, cap, scale)
}
