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
  if (xs.length === 0) return Number.NaN
  // Repeated values average to exactly themselves: summing and dividing would add rounding noise.
  const first = xs[0] as number
  if (xs.every((x) => x === first)) return first
  return stableSum(xs) / xs.length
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
