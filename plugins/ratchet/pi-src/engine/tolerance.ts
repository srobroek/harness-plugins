/**
 * Comparison with a rounding tolerance. A budget, a minimum effect or a cap that a value equals up to
 * floating-point rounding counts as reached, not as exceeded: 100 to 129 requests is within a 29%
 * budget, and 1.00 to 1.01 is not a gain over a 1% minimum effect. The tolerance is 4 ULP of the larger
 * magnitude of the two operands (`EPSILON` is one ULP at 1), not a relative snap, so a real difference
 * stays visible at any scale: one byte at 2^40 is 4096 ULP-sized steps, far above the tolerance.
 */

const ULPS = 4

/** The tolerance for comparing `a` with `b`. */
export const toleranceFor = (a: number, b: number): number => Number.EPSILON * ULPS * Math.max(Math.abs(a), Math.abs(b))

/** `a` is at most `limit`, up to rounding. A non-finite operand compares as a plain `<=`. */
export function atMostWithin(a: number, limit: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(limit)) return a <= limit
  return a <= limit + toleranceFor(a, limit)
}

/** `a` is above `cutoff` by more than rounding. The negation of `atMostWithin`. */
export const exceeds = (a: number, cutoff: number): boolean => !atMostWithin(a, cutoff)

/** `a` has reached `cap`, up to rounding: `a >= cap` with the same tolerance. */
export function reaches(a: number, cap: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(cap)) return a >= cap
  return a >= cap - toleranceFor(a, cap)
}
