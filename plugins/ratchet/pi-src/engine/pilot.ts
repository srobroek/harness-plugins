/**
 * Pilot table (spec: Pilot). Pure: from two baseline measurements it reports the noise of each metric and,
 * per preset, the minimum detectable effect (after Holm), the time and the spend of one round and of a run.
 */

import { mdePaired, mdeWelch } from "./power.ts"
import type { MetricRole, PresetName, RigorKnobs } from "./rigor.ts"
import { armsPerRound, executionsPerRound } from "./rigor.ts"
import type { ResultRow } from "./rows.ts"
import { splitSizes } from "./split.ts"
import { maxMagnitude, mean, variance } from "./stats.ts"

export type PilotMetric = { name: string; role: MetricRole }

/** `scale` is the largest magnitude among the measured values; the comparison tolerance scales with it. */
export type NoiseStat = { mean: number; sd: number; n: number; scale: number }

export type PresetRow = {
  preset: PresetName
  ok: boolean
  /** Why the preset is refused, when `ok` is false: it cannot form an interval, or its knobs are invalid. */
  refusal?: string
  reps: number
  interleave: boolean
  executionsPerRound: number
  /** `mde`: the smallest change the gate detects with 80% power. `min_effect`: the point-estimate threshold of light. */
  kind: "mde" | "min_effect"
  /** Per target metric. NaN becomes null. */
  threshold: Record<string, number | null>
  roundSeconds: number
  roundUsd: number
  runSeconds: number
  runUsd: number
}

/** A preset to report: its knobs, or the reason its knobs are invalid, which refuses it without a measurement. */
export type PilotPreset = { name: PresetName; knobs: RigorKnobs } | { name: PresetName; invalid: string }

export type PilotTableInput = {
  /** The baseline measured twice: one array of rows per measurement. */
  runs: readonly (readonly ResultRow[])[]
  metrics: readonly PilotMetric[]
  caseCount: number
  /** Cases the held-out test split would hold for each preset that splits (0 when none). */
  presets: readonly PilotPreset[]
  maxRounds: number
  /** Batch mode runs one command launch per arm and rep for all cases; otherwise one per case, arm and rep. */
  batch: boolean
  /** Wall time of one command launch. In batch mode that is the whole batch. */
  wallPerExecutionS: number
  /** Spend of one result row, so a batch of N cases costs N rows. */
  usdPerExecution: number
}

/** Within-case spread of each metric, pooled over the cases and the two measurements. */
export function noiseSummary(runs: readonly (readonly ResultRow[])[]): Record<string, NoiseStat> {
  const byKey = new Map<string, number[]>()
  for (const rows of runs)
    for (const row of rows)
      for (const [metric, value] of Object.entries(row.metrics)) {
        const key = `${metric}\u0000${row.case}`
        byKey.set(key, [...(byKey.get(key) ?? []), value])
      }
  const perMetric = new Map<string, { values: number[][] }>()
  for (const [key, values] of byKey) {
    const metric = key.split("\u0000")[0] as string
    const entry = perMetric.get(metric) ?? { values: [] }
    entry.values.push(values)
    perMetric.set(metric, entry)
  }
  const out: Record<string, NoiseStat> = {}
  for (const [metric, { values }] of perMetric) {
    const all = values.flat()
    let ss = 0
    let df = 0
    for (const group of values)
      if (group.length > 1) {
        ss += variance(group) * (group.length - 1)
        df += group.length - 1
      }
    out[metric] = { mean: mean(all), sd: df > 0 ? Math.sqrt(ss / df) : Number.NaN, n: all.length, scale: maxMagnitude(all) }
  }
  return out
}

const finite = (x: number): number | null => (Number.isFinite(x) ? x : null)

export function pilotTable(input: PilotTableInput): PresetRow[] {
  const noise = noiseSummary(input.runs)
  const targets = input.metrics.filter((m) => m.role === "target")
  return input.presets.map((preset): PresetRow => {
    if ("invalid" in preset)
      return {
        preset: preset.name,
        ok: false,
        refusal: preset.invalid,
        reps: 0,
        interleave: false,
        executionsPerRound: 0,
        kind: "mde",
        threshold: Object.fromEntries(targets.map((t) => [t.name, null])),
        roundSeconds: 0,
        roundUsd: 0,
        runSeconds: 0,
        runUsd: 0,
      }
    const { name, knobs } = preset
    const arms = armsPerRound({ interleave: knobs.interleave, remeasureBaseline: knobs.baselineRemeasureEvery !== null, parentIsBaseline: false })
    const rows = executionsPerRound(knobs.reps, input.caseCount, arms)
    const executions = input.batch ? executionsPerRound(knobs.reps, 1, arms) : rows
    // The controller pins every arm to a commit, and the runner reads a pinned worktree one execution at a time,
    // so the launches of a round run one after another whatever `knobs.concurrency` says.
    const roundSeconds = executions * input.wallPerExecutionS
    const base = {
      preset: name,
      reps: knobs.reps,
      interleave: knobs.interleave,
      executionsPerRound: executions,
      roundSeconds,
      roundUsd: rows * input.usdPerExecution,
      runSeconds: roundSeconds * input.maxRounds,
      runUsd: rows * input.usdPerExecution * input.maxRounds,
    }
    if (!knobs.intervals) {
      const threshold: Record<string, number | null> = {}
      for (const t of targets) threshold[t.name] = finite(Math.abs(noise[t.name]?.mean ?? Number.NaN) * knobs.minEffectFraction)
      return { ...base, ok: true, kind: "min_effect", threshold }
    }
    const singleCase = input.caseCount === 1
    const samples = singleCase ? knobs.reps : input.caseCount
    if (samples < 2)
      return {
        ...base,
        ok: false,
        refusal: singleCase ? `${knobs.reps} rep cannot form an interval for one case` : "fewer than 2 cases cannot form an interval",
        kind: "mde",
        threshold: Object.fromEntries(targets.map((t) => [t.name, null])),
      }
    const alpha = 1 - knobs.level
    const threshold: Record<string, number | null> = {}
    for (const t of targets) {
      const sd = noise[t.name]?.sd ?? Number.NaN
      const scale = noise[t.name]?.scale ?? 0
      if (singleCase) {
        threshold[t.name] = finite(knobs.interleave ? mdePaired(sd * Math.SQRT2, knobs.reps, scale, alpha, { tests: targets.length }) : mdeWelch(sd, knobs.reps, sd, knobs.reps, scale, alpha, { tests: targets.length }))
      } else {
        // The gate pairs per-case means over the reps, so the per-case difference has variance 2 sd^2 / reps.
        const cases = knobs.split.enabled ? splitSizes(input.caseCount, knobs.split.testFraction).test : input.caseCount
        threshold[t.name] = finite(mdePaired((sd * Math.SQRT2) / Math.sqrt(knobs.reps), cases, scale, alpha, { tests: targets.length, splits: knobs.split.enabled ? 2 : 1 }))
      }
    }
    return { ...base, ok: true, kind: "mde", threshold }
  })
}
