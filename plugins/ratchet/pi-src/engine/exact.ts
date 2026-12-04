/**
 * Exact rational arithmetic on doubles, for the ties that floating point cannot decide. A double is
 * `mantissa * 2^exponent`, so it converts to a fraction without rounding; sums, differences and
 * products of fractions are exact too. Used only when two scores of the float path are within
 * `NEAR_TIE` of each other, so the common case stays in floating point.
 */

/** Two float scores within this relative distance are recompared exactly. Far above the rounding error of a sum of a few terms. */
export const NEAR_TIE = 1e-9

/** `a` and `b` are within `NEAR_TIE` of each other, relative to the larger magnitude. */
export const nearlyEqual = (a: number, b: number): boolean =>
  a === b || Math.abs(a - b) <= NEAR_TIE * Math.max(Math.abs(a), Math.abs(b))

/** A fraction `n / d` with `d > 0`. */
export type Rat = { readonly n: bigint; readonly d: bigint }

const view = new DataView(new ArrayBuffer(8))

/** The exact fraction of a finite double. `undefined` for NaN and the infinities. */
export function ratOf(x: number): Rat | undefined {
  if (!Number.isFinite(x)) return undefined
  if (x === 0) return { n: 0n, d: 1n }
  view.setFloat64(0, x)
  const bits = view.getBigUint64(0)
  const negative = bits >> 63n === 1n
  const field = Number((bits >> 52n) & 0x7ffn)
  const fraction = bits & ((1n << 52n) - 1n)
  const mantissa = field === 0 ? fraction : fraction | (1n << 52n)
  const exponent = (field === 0 ? 1 : field) - 1075
  const magnitude = exponent >= 0 ? { n: mantissa << BigInt(exponent), d: 1n } : { n: mantissa, d: 1n << BigInt(-exponent) }
  return negative ? { n: -magnitude.n, d: magnitude.d } : magnitude
}

export const ZERO: Rat = { n: 0n, d: 1n }

export const add = (a: Rat, b: Rat): Rat => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d })
export const sub = (a: Rat, b: Rat): Rat => ({ n: a.n * b.d - b.n * a.d, d: a.d * b.d })
export const mul = (a: Rat, b: Rat): Rat => ({ n: a.n * b.n, d: a.d * b.d })

/** `a / b` for a nonzero `b`. */
export const div = (a: Rat, b: Rat): Rat => (b.n < 0n ? { n: -a.n * b.d, d: -a.d * b.n } : { n: a.n * b.d, d: a.d * b.n })

/** Sign of `a - b`, by cross-multiplication (the denominators are positive). */
export function compare(a: Rat, b: Rat): -1 | 0 | 1 {
  const l = a.n * b.d
  const r = b.n * a.d
  return l < r ? -1 : l > r ? 1 : 0
}

/** The exact fractions of `xs`, or `undefined` when any is not finite. */
export function ratsOf(xs: readonly number[]): Rat[] | undefined {
  const out: Rat[] = []
  for (const x of xs) {
    const r = ratOf(x)
    if (r === undefined) return undefined
    out.push(r)
  }
  return out
}
