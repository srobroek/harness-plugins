/**
 * Guard budgets (spec: Metrics). A guard may get worse, but only within its budget measured against
 * the original baseline, so the drift over a whole run stays bounded.
 */

import { type Comparison, hasInterval, lossUpperBound } from "./stats.ts"
import { atMostWithin } from "./tolerance.ts"

export type Budget = { kind: "relative"; fraction: number; /** The percentage as written, so the limit is `scale * percent / 100` and not a product with a rounded fraction. */ percent: number } | { kind: "absolute"; amount: number }

export type BudgetParse = { ok: true; budget: Budget } | { ok: false; reason: string }

/** Parse `"5%"` (relative) or `0.2` / `"0.2"` (absolute, in the metric's unit). Budgets are non-negative. */
export function parseBudget(input: string | number): BudgetParse {
  if (typeof input === "number") {
    return Number.isFinite(input) && input >= 0
      ? { ok: true, budget: { kind: "absolute", amount: input } }
      : { ok: false, reason: "a budget must be a non-negative finite number" }
  }
  const text = input.trim()
  const relative = /^(\d+(?:\.\d+)?|\.\d+)\s*%$/.exec(text)
  if (relative) {
    const percent = Number(relative[1])
    const fraction = percent / 100
    if (Number.isFinite(fraction)) return { ok: true, budget: { kind: "relative", fraction, percent } }
    return { ok: false, reason: `budget "${input}" is not a finite number` }
  }
  if (/^(\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
    const amount = Number(text)
    if (Number.isFinite(amount)) return { ok: true, budget: { kind: "absolute", amount } }
    return { ok: false, reason: `budget "${input}" is not a finite number` }
  }
  return { ok: false, reason: `cannot read budget "${input}": use a percentage such as 5% or a number such as 0.2` }
}

export type ResolvedBudget = { ok: true; limit: number; scale?: number } | { ok: false; reason: string }

/**
 * Turn a budget into a limit in the metric's unit. A relative budget scales by the absolute value of
 * the baseline mean measured before approval, a fixed scale for the whole run. It is refused on a
 * baseline mean of 0 (and on a non-finite mean), where a percentage has no meaning.
 */
export function resolveBudget(budget: Budget, baselineMean: number): ResolvedBudget {
  if (budget.kind === "absolute")
    return Number.isFinite(budget.amount) && budget.amount >= 0
      ? { ok: true, limit: budget.amount }
      : { ok: false, reason: "a budget must be a non-negative finite number" }
  if (!Number.isFinite(baselineMean) || baselineMean === 0)
    return { ok: false, reason: "a relative budget needs a baseline mean other than 0; use an absolute budget" }
  const scale = Math.abs(baselineMean)
  const limit = (scale * budget.percent) / 100
  if (!Number.isFinite(limit)) return { ok: false, reason: "the relative budget scaled by the baseline mean is not finite" }
  return { ok: true, limit, scale }
}

export type GuardSplitCheck = {
  split: string
  /** Point loss against the baseline; positive is worse. */
  loss: number
  /** Upper confidence bound of the loss, when intervals are on. */
  lossUpper?: number
  /** The value that was held to the limit: the bound with intervals, else the point loss. */
  measured: number
  within: boolean
}

export type GuardCheck =
  | {
      ok: true
      limit: number
      within: boolean
      splits: GuardSplitCheck[]
      /** Largest `measured / limit` over the splits; 0 for a zero limit with no loss, Infinity for a loss over a zero limit. */
      used: number
    }
  | { ok: false; reason: "insufficient_samples"; splits: string[] }

export type GuardOptions = {
  intervals: boolean
  level: number
  /** Splits the guard must have a comparison for. An absent one, or no comparison at all, is refused. */
  requiredSplits?: readonly string[]
}

/**
 * Check one guard against its limit on every split. `splits` holds the oriented comparison of the
 * candidate against the baseline (positive is better), so the loss is minus the mean. With intervals
 * on, the upper confidence bound of the loss must not exceed the limit; with them off, the point
 * loss must not. The guard is within budget only when every split is.
 */
export function checkGuard(
  splits: Partial<Record<string, Comparison>>,
  limit: number,
  options: GuardOptions,
): GuardCheck {
  const entries = Object.entries(splits).filter((e): e is [string, Comparison] => e[1] !== undefined)
  const absent = (options.requiredSplits ?? []).filter((split) => splits[split] === undefined)
  if (entries.length === 0 && absent.length === 0) return { ok: false, reason: "insufficient_samples", splits: [] }
  // An empty or non-finite comparison is missing evidence, never a regression. Every shortfall is
  // collected, so whether a train split is short never depends on the evidence of the test split.
  const unusable = entries.filter(([, c]) => c.n === 0 || !Number.isFinite(c.mean)).map(([split]) => split)
  const short = options.intervals
    ? entries.filter(([split, c]) => !unusable.includes(split) && !hasInterval(c)).map(([split]) => split)
    : []
  const missing = [...new Set([...absent, ...unusable, ...short])]
  if (missing.length > 0) return { ok: false, reason: "insufficient_samples", splits: missing }
  const checks = entries.map(([split, c]): GuardSplitCheck => {
    const loss = -c.mean
    const lossUpper = options.intervals ? lossUpperBound(c, options.level) : undefined
    const measured = lossUpper ?? loss
    // A paired comparison carries the rounding of the pairs that changed: a large unchanged case does not widen the tolerance.
    const within = c.rounding !== undefined ? measured - limit <= c.rounding : atMostWithin(measured, limit, c.scale)
    return { split, loss, ...(lossUpper === undefined ? {} : { lossUpper }), measured, within }
  })
  const used = checks.reduce((m, c) => {
    const ratio = limit === 0 ? (!c.within ? Number.POSITIVE_INFINITY : 0) : Math.max(0, c.measured) / limit
    return Math.max(m, ratio)
  }, 0)
  return { ok: true, limit, within: checks.every((c) => c.within), splits: checks, used }
}
