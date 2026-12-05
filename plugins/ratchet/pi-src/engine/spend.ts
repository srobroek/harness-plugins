/**
 * Spend pricing (spec: Spend). A row's own `cost_usd` wins. Otherwise the row's `model` and `usage`
 * are priced from the run config's `prices` or pi's model registry, in USD per million tokens.
 * Pure: the registry is passed in as a lookup function.
 */

import type { ResultRow } from "./rows.ts"

/** USD per million tokens, as in pi's `models.json` `cost.input` and `cost.output`. */
export type ModelPrice = { input: number; output: number }

export type PriceBook = {
  /** Prices from the run config (`prices`); they win over the registry. */
  overrides?: Readonly<Record<string, ModelPrice>>
  /** Lookup in pi's model registry; undefined when the model has no price. */
  registry?: (model: string) => ModelPrice | undefined
}

export type RowPrice =
  | { kind: "reported"; usd: number }
  | { kind: "priced"; usd: number; model: string }
  | { kind: "none"; usd: 0 }
  | { kind: "unpriced"; model: string; reason: "no_price" | "no_usage" | "no_model" }

/**
 * Spend is the Neumaier-compensated sum of the raw per-row doubles (0.1 + 0.7 is 0.8). Rows are never
 * rounded: thousands of sub-nano-USD costs would otherwise drift past a cap the true total is under.
 */
export function compensatedSum(values: Iterable<number>): number {
  const running = new RunningSum()
  for (const v of values) running.add(v)
  return running.total()
}

/** The same Neumaier sum, kept as values arrive, so a total costs no pass over the values already added. */
export class RunningSum {
  private sum = 0
  private compensation = 0

  add(v: number): void {
    const t = this.sum + v
    this.compensation += Math.abs(this.sum) >= Math.abs(v) ? this.sum - t + v : v - t + this.sum
    this.sum = t
  }

  total(): number {
    return this.sum + this.compensation
  }

  /** The total as if `extra` were added as well; the sum itself stays as it is. */
  totalWith(extra: number): number {
    const t = this.sum + extra
    return t + (this.compensation + (Math.abs(this.sum) >= Math.abs(extra) ? this.sum - t + extra : extra - t + this.sum))
  }
}

const isPrice = (p: ModelPrice | undefined): p is ModelPrice =>
  p !== undefined && Number.isFinite(p.input) && Number.isFinite(p.output) && p.input >= 0 && p.output >= 0

/**
 * Price one row.
 *
 * - `cost_usd` as a number: `reported`.
 * - `model` with `usage`: `priced` from the overrides, else the registry; `unpriced` when neither has a price.
 * - `model` without `usage`: `unpriced` (`no_usage`), because the cost cannot be derived.
 * - `usage` without `model`: `unpriced` (`no_model`).
 * - Nothing about cost: `none`, which costs 0 (a benchmark script).
 */
export function priceRow(
  row: Pick<ResultRow, "model" | "usage" | "cost_usd">,
  book: PriceBook,
): RowPrice {
  if (typeof row.cost_usd === "number") return { kind: "reported", usd: row.cost_usd }
  const model = row.model
  if (model === undefined) {
    return row.usage === undefined ? { kind: "none", usd: 0 } : { kind: "unpriced", model: "(none)", reason: "no_model" }
  }
  if (row.usage === undefined) return { kind: "unpriced", model, reason: "no_usage" }
  const own = book.overrides !== undefined && Object.hasOwn(book.overrides, model) ? book.overrides[model] : undefined
  const price = own ?? book.registry?.(model)
  if (!isPrice(price)) return { kind: "unpriced", model, reason: "no_price" }
  const usd = ((row.usage.input ?? 0) * price.input + (row.usage.output ?? 0) * price.output) / 1_000_000
  return { kind: "priced", usd, model }
}

export type SpendTotal = {
  /** The total rounded to whole nano-USD, for reports only. */
  usd: number
  /** The unrounded total. Compare this, never `usd`, to a cap. */
  exactUsd: number
  /** Models that could not be priced, sorted and unique. */
  unpricedModels: string[]
  reported: number
  priced: number
  unpriced: number
}

/** Add the spend of rows. Unpriced rows add nothing and are listed by model. */
export function totalSpend(rows: readonly Pick<ResultRow, "model" | "usage" | "cost_usd">[], book: PriceBook): SpendTotal {
  const total: SpendTotal = { usd: 0, exactUsd: 0, unpricedModels: [], reported: 0, priced: 0, unpriced: 0 }
  const costs: number[] = []
  const models = new Set<string>()
  for (const row of rows) {
    const p = priceRow(row, book)
    if (p.kind === "reported") total.reported += 1
    else if (p.kind === "priced") total.priced += 1
    else if (p.kind === "unpriced") {
      total.unpriced += 1
      models.add(p.model)
    }
    if (p.kind !== "unpriced") costs.push(p.usd)
  }
  total.exactUsd = compensatedSum(costs)
  total.usd = Math.round(total.exactUsd * 1e9) / 1e9
  total.unpricedModels = [...models].sort()
  return total
}

export type SpendCheck = { ok: true } | { ok: false; unpricedModels: string[] }

/**
 * The pilot check: with `max_usd` set, every model in the pilot rows needs a price. The setup packet
 * names the models, and the user adds a price or removes the limit. Without a limit, always ok.
 */
export function checkSpendLimitPriceable(
  rows: readonly Pick<ResultRow, "model" | "usage" | "cost_usd">[],
  book: PriceBook,
  maxUsd: number | null,
): SpendCheck {
  if (maxUsd === null) return { ok: true }
  const { unpricedModels } = totalSpend(rows, book)
  return unpricedModels.length === 0 ? { ok: true } : { ok: false, unpricedModels }
}
