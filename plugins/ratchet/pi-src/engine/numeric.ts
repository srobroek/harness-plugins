/**
 * Numeric helpers shared by the engine: order-independent, compensated summation and scale-safe
 * spread. Everything that averages measurements goes through here, so that the same multiset of
 * values gives the same bits in any order.
 */

/** Neumaier (improved Kahan) sum of the values, taken in ascending order so input order cannot matter. */
export function stableSum(xs: readonly number[]): number {
  const sorted = [...xs].sort((a, b) => a - b)
  let sum = 0
  let comp = 0
  for (const x of sorted) {
    const t = sum + x
    if (!Number.isFinite(t)) return sorted.reduce((acc, v) => acc + v, 0)
    comp += Math.abs(sum) >= Math.abs(x) ? sum - t + x : x - t + sum
    sum = t
  }
  return sum + comp
}

/** Order-independent mean; NaN for an empty list. */
export function stableMean(xs: readonly number[]): number {
  return xs.length === 0 ? Number.NaN : stableSum(xs) / xs.length
}

/**
 * Sample standard deviation (n - 1 denominator), from deviations normalized by the largest one, so
 * squaring cannot underflow or overflow. NaN below 2 samples; 0 when every value is equal.
 */
export function stableSd(xs: readonly number[]): number {
  if (xs.length < 2) return Number.NaN
  const m = stableMean(xs)
  const devs = xs.map((x) => x - m)
  const scale = Math.max(...devs.map(Math.abs))
  if (scale === 0) return 0
  if (!Number.isFinite(scale)) return Number.NaN
  const ss = stableSum(devs.map((d) => (d / scale) ** 2))
  return scale * Math.sqrt(ss / (xs.length - 1))
}

/** Relative size below which a difference of two measurements is rounding noise, not a gain. */
export const RELATIVE_EPSILON = 1e-12

/** `a - b`, or exactly 0 when the difference is within `RELATIVE_EPSILON` of the larger magnitude. */
export function snapDifference(a: number, b: number): number {
  const d = a - b
  return Math.abs(d) <= RELATIVE_EPSILON * Math.max(Math.abs(a), Math.abs(b)) ? 0 : d
}
