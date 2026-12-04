/**
 * Rigor presets (spec: Rigor). A preset sets every knob; the run config may override any knob.
 * Timing-like metric detection decides whether `full` interleaves.
 */

export type MetricRole = "target" | "guard" | "gate" | "track"

export type PresetName = "light" | "medium" | "full"

export const PRESET_NAMES: readonly PresetName[] = ["light", "medium", "full"]

export type Direction = "higher" | "lower"

/** Names ending in `_s` are timing-like, but `_per_s` and `_tps` are rates, so those are timing-like and higher is better. */
export function isTimingLike(name: string): boolean {
  return (
    name === "wall_s" ||
    name.endsWith("_ms") ||
    name.endsWith("_s") ||
    name.startsWith("latency_") ||
    name.endsWith("_per_s") ||
    name.endsWith("_tps")
  )
}

/**
 * Default direction of a metric. `lower` for `wall_s`, `latency_s`, `cost_usd` and names ending in
 * `_ms`, `_s`, `_bytes` or `_kb`; `higher` for everything else. Rates (`_per_s`, `_tps`) are the one
 * departure from the literal rule: they end in `_s` but a higher rate is better. The setup packet
 * shows every direction, so the user confirms it.
 */
export function defaultDirection(name: string): Direction {
  if (name.endsWith("_per_s") || name.endsWith("_tps")) return "higher"
  if (name === "wall_s" || name === "latency_s" || name === "cost_usd") return "lower"
  if (/(_ms|_s|_bytes|_kb)$/.test(name)) return "lower"
  return "higher"
}

export type RigorKnobs = {
  /** Reps per case per variant. */
  reps: number
  /** Whether the gate uses confidence intervals; off means point estimates and the minimum effect. */
  intervals: boolean
  /** Confidence level of the intervals, and `1 - level` is the test alpha. */
  level: number
  /** Minimum effect as a fraction of the baseline mean (0 for none). */
  minEffectFraction: number
  /** Held-out split: off, or the test fraction of the cases. */
  split: { enabled: boolean; testFraction: number; minCases: number; stratified: boolean }
  /** Measure the user's `final_cases` at finish. */
  finalHoldout: boolean
  /** Measure best and candidate in balanced serial blocks. */
  interleave: boolean
  /** Re-measure the baseline every N rounds; `null` never. */
  baselineRemeasureEvery: number | null
  concurrency: number
}

export type RigorOverrides = Partial<{
  reps: number
  intervals: boolean
  level: number
  minEffectFraction: number
  split: boolean
  testFraction: number
  finalHoldout: boolean
  interleave: boolean
  baselineRemeasureEvery: number | null
  concurrency: number
}>

export type RigorContext = {
  metrics: readonly { name: string; role: MetricRole }[]
  caseCount: number
  /** True when the user supplied `final_cases`. */
  hasFinalCases: boolean
  /** The config's concurrency, used unless interleaving forces 1. Default 1. */
  concurrency?: number
}

export type RigorResolution = { ok: true; knobs: RigorKnobs } | { ok: false; errors: string[] }

/** Whether a target or a guard is timing-like, which is what makes `full` interleave. */
export function hasTimingLikeMetric(metrics: RigorContext["metrics"]): boolean {
  return metrics.some((m) => (m.role === "target" || m.role === "guard") && isTimingLike(m.name))
}

/**
 * Resolve a preset and overrides into concrete knobs.
 *
 * - `light`: 1 rep, intervals off, minimum effect 1% of the baseline mean, no split, no interleave, never re-measure.
 * - `medium`: 3 reps, 95% intervals, no split, no interleave, re-measure the baseline every 3 rounds.
 * - `full`: 5 reps, 95% intervals, 40% stratified split when there are at least 10 cases, final holdout when supplied,
 *   interleave when a target or guard is timing-like, re-measure the baseline every round when interleaving,
 *   concurrency 1 when interleaving.
 *
 * An explicit override always wins over the preset's rule.
 */
export function resolveRigor(
  preset: PresetName,
  overrides: RigorOverrides,
  context: RigorContext,
): RigorResolution {
  const timing = hasTimingLikeMetric(context.metrics)
  const base: RigorKnobs = {
    reps: preset === "light" ? 1 : preset === "medium" ? 3 : 5,
    intervals: preset !== "light",
    level: 0.95,
    minEffectFraction: preset === "light" ? 0.01 : 0,
    split: {
      enabled: preset === "full" && context.caseCount >= 10,
      testFraction: 0.4,
      minCases: 10,
      stratified: true,
    },
    finalHoldout: preset === "full" && context.hasFinalCases,
    interleave: preset === "full" && timing,
    baselineRemeasureEvery: preset === "medium" ? 3 : null,
    concurrency: context.concurrency ?? 1,
  }
  if (preset === "full" && base.interleave) {
    base.baselineRemeasureEvery = 1
    base.concurrency = 1
  }

  const knobs: RigorKnobs = { ...base, split: { ...base.split } }
  if (overrides.reps !== undefined) knobs.reps = overrides.reps
  if (overrides.intervals !== undefined) knobs.intervals = overrides.intervals
  if (overrides.level !== undefined) knobs.level = overrides.level
  if (overrides.minEffectFraction !== undefined) knobs.minEffectFraction = overrides.minEffectFraction
  if (overrides.testFraction !== undefined) knobs.split.testFraction = overrides.testFraction
  if (overrides.split !== undefined) knobs.split.enabled = overrides.split && context.caseCount >= knobs.split.minCases
  if (overrides.finalHoldout !== undefined) knobs.finalHoldout = overrides.finalHoldout && context.hasFinalCases
  if (overrides.interleave !== undefined) {
    knobs.interleave = overrides.interleave
    if (preset === "full") {
      knobs.baselineRemeasureEvery = overrides.interleave ? 1 : null
      knobs.concurrency = overrides.interleave ? 1 : (context.concurrency ?? 1)
    }
  }
  if (overrides.baselineRemeasureEvery !== undefined) knobs.baselineRemeasureEvery = overrides.baselineRemeasureEvery
  if (overrides.concurrency !== undefined) knobs.concurrency = overrides.concurrency

  const errors: string[] = []
  if (!Number.isInteger(knobs.reps) || knobs.reps < 1) errors.push("reps must be an integer of at least 1")
  if (!(knobs.level > 0 && knobs.level < 1)) errors.push("level must be between 0 and 1")
  if (!(knobs.minEffectFraction >= 0)) errors.push("minEffectFraction must not be negative")
  if (!(knobs.split.testFraction > 0 && knobs.split.testFraction < 1)) errors.push("testFraction must be between 0 and 1")
  if (!Number.isInteger(knobs.concurrency) || knobs.concurrency < 1) errors.push("concurrency must be an integer of at least 1")
  if (knobs.baselineRemeasureEvery !== null && (!Number.isInteger(knobs.baselineRemeasureEvery) || knobs.baselineRemeasureEvery < 1))
    errors.push("baselineRemeasureEvery must be null or an integer of at least 1")
  return errors.length > 0 ? { ok: false, errors } : { ok: true, knobs }
}

/**
 * Arms measured in one round: 1 without interleaving; with it, best and candidate, plus the baseline
 * when this round re-measures it and the parent is not the baseline (then they are the same arm).
 */
export function armsPerRound(opts: { interleave: boolean; remeasureBaseline: boolean; parentIsBaseline: boolean }): number {
  if (!opts.interleave) return 1
  return 2 + (opts.remeasureBaseline && !opts.parentIsBaseline ? 1 : 0)
}

/** Whether the baseline is re-measured in round `round` (1-based). */
export function remeasuresBaselineInRound(knobs: Pick<RigorKnobs, "baselineRemeasureEvery">, round: number): boolean {
  return knobs.baselineRemeasureEvery !== null && round % knobs.baselineRemeasureEvery === 0
}

/** Executions of one round: reps x cases x arms. */
export function executionsPerRound(reps: number, caseCount: number, arms: number): number {
  return reps * caseCount * arms
}
