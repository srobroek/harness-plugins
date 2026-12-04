/**
 * Guard budgets (spec: Metrics). A guard may get worse, but only within its budget measured against
 * the original baseline, so the drift over a whole run stays bounded.
 */

import { type Comparison, hasInterval, lossUpperBound } from "./stats.ts"

export type Budget = { kind: "relative"; fraction: number } | { kind: "absolute"; amount: number }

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
  if (relative) return { ok: true, budget: { kind: "relative", fraction: Number(relative[1]) / 100 } }
  if (/^(\d+(?:\.\d+)?|\.\d+)$/.test(text)) return { ok: true, budget: { kind: "absolute", amount: Number(text) } }
  return { ok: false, reason: `cannot read budget "${input}": use a percentage such as 5% or a number such as 0.2` }
}

export type ResolvedBudget = { ok: true; limit: number; scale?: number } | { ok: false; reason: string }

/**
 * Turn a budget into a limit in the metric's unit. A relative budget scales by the absolute value of
 * the baseline mean measured before approval, a fixed scale for the whole run. It is refused on a
 * baseline mean of 0 (and on a non-finite mean), where a percentage has no meaning.
 */
export function resolveBudget(budget: Budget, baselineMean: number): ResolvedBudget {
  if (budget.kind === "absolute") return { ok: true, limit: budget.amount }
  if (!Number.isFinite(baselineMean) || baselineMean === 0)
    return { ok: false, reason: "a relative budget needs a baseline mean other than 0; use an absolute budget" }
  const scale = Math.abs(baselineMean)
  return { ok: true, limit: budget.fraction * scale, scale }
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

export type GuardOptions = { intervals: boolean; level: number }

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
  if (options.intervals) {
    const short = entries.filter(([, c]) => !hasInterval(c)).map(([split]) => split)
    if (short.length > 0) return { ok: false, reason: "insufficient_samples", splits: short }
  }
  const checks = entries.map(([split, c]): GuardSplitCheck => {
    const loss = -c.mean
    const lossUpper = options.intervals ? lossUpperBound(c, options.level) : undefined
    const measured = lossUpper ?? loss
    return { split, loss, ...(lossUpper === undefined ? {} : { lossUpper }), measured, within: measured <= limit }
  })
  const used = checks.reduce((m, c) => {
    const ratio = limit === 0 ? (c.measured > 0 ? Number.POSITIVE_INFINITY : 0) : Math.max(0, c.measured) / limit
    return Math.max(m, ratio)
  }, 0)
  return { ok: true, limit, within: checks.every((c) => c.within), splits: checks, used }
}
