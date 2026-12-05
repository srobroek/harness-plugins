/**
 * Pilot (spec: Pilot). Runs the baseline twice on up to 5 cases with up to 3 reps, validates the rows,
 * measures the noise of each metric and reports per preset the MDE (after Holm), the time and the spend
 * of one round and of a full run. It fails the pilot when a spend limit is set and a model has no price.
 */

import type { RunConfig } from "./config.ts"
import { type PilotPreset, type PresetRow, pilotTable } from "./engine/pilot.ts"
import { PRESET_NAMES, type PresetName, type RigorKnobs, resolveRigor } from "./engine/rigor.ts"
import type { ResultRow, ResultRow as Row } from "./engine/rows.ts"
import { checkSpendLimitPriceable, type ModelPrice, totalSpend } from "./engine/spend.ts"
import { runMeasurement } from "./runner.ts"
import { type ApprovedInputs, checkoutApproved, type RunWorkspace, restoreBranch } from "./workspace.ts"

export const PILOT_MAX_CASES = 5
export const PILOT_MAX_REPS = 3

export type PilotOptions = {
  config: RunConfig
  /** The run worktree, at the baseline commit. */
  cwd: string
  /** Output directory of the pilot. */
  runDir: string
  registry?: (model: string) => ModelPrice | undefined
  signal?: AbortSignal
  /** The baseline commit both pilot arms are pinned to. */
  commit?: string
  /** The run workspace: the pilot checks the baseline commit out in it and returns to the branch after. Without it `cwd` is used as it is. */
  workspace?: RunWorkspace
  /** The approved frozen hashes and baseline, checked after the checkout and before every execution. */
  approved?: ApprovedInputs
  /** Receives the rows of every execution, so the pilot's spend counts toward the run's. */
  onSpend?: (rows: Row[]) => void
  /** The run's wall and spend caps: checked before every execution launches, like the worker does. */
  shouldStop?: () => boolean
}

export type PilotResult =
  | {
      ok: true
      table: PresetRow[]
      baselineMeans: Record<string, number>
      /** The knobs of each preset that is valid; a refused preview has none. */
      knobs: Partial<Record<PresetName, RigorKnobs>>
      issues: string[]
      wallPerExecutionS: number
      usdPerExecution: number
    }
  | { ok: false; errors: string[] }

/** Up to `max` cases, spread evenly over the list. */
export function pilotCases(cases: readonly string[], max = PILOT_MAX_CASES): string[] {
  if (cases.length <= max) return [...cases]
  return Array.from({ length: max }, (_, i) => cases[Math.floor((i * cases.length) / max)] as string)
}

export async function runPilot(opts: PilotOptions): Promise<PilotResult> {
  const { config } = opts
  const metricNames = config.metrics.map((m) => m.name)
  const knobs: Partial<Record<PresetName, RigorKnobs>> = {}
  const invalidPreviews: Partial<Record<PresetName, string>> = {}
  const errors: string[] = []
  for (const name of PRESET_NAMES) {
    const r = resolveRigor(name, config.overrides, {
      metrics: config.metrics,
      caseCount: config.cases.length,
      hasFinalCases: config.finalCases.length > 0,
      concurrency: config.concurrency,
    })
    if (r.ok) knobs[name] = r.knobs
    else if (name === config.preset) errors.push(...r.errors.map((e) => `${name}: ${e}`))
    else invalidPreviews[name] = r.errors.join("; ")
  }
  // Only the selected preset has to be valid: another one is a preview and is refused in the table.
  if (errors.length > 0) return { ok: false, errors }

  const commit = opts.commit ?? "baseline"
  const ws = opts.workspace
  const cases = pilotCases(config.cases)
  const reps = Math.min(PILOT_MAX_REPS, Math.max(...Object.values(knobs).map((k) => k.reps)))
  const measured = await runMeasurement({
    run: config.run,
    command: config.command,
    runDir: opts.runDir,
    arms: [
      { variant: "pilot1", cwd: opts.cwd, commit },
      { variant: "pilot2", cwd: opts.cwd, commit },
    ],
    checkout: (arm) => (ws ? checkoutApproved(ws, arm.commit, opts.approved) : undefined),
    onSpend: opts.onSpend,
    release: () => (ws ? restoreBranch(ws) : undefined),
    cases,
    reps,
    interleave: false,
    batch: config.batch,
    timeoutMs: config.timeoutMs,
    concurrency: config.concurrency,
    signal: opts.signal,
    shouldStop: opts.shouldStop,
  })
  const runs = [measured.results.pilot1 ?? [], measured.results.pilot2 ?? []]
  const rows: ResultRow[] = runs.flat()
  const issues = measured.issues.map((i) => `line ${i.line}: ${i.code} ${i.detail}`)
  const failed = [...(measured.errors.pilot1 ?? []), ...(measured.errors.pilot2 ?? [])]
  if (measured.stopped) errors.push("the pilot was stopped before every execution ran")
  if (rows.length === 0) errors.push("the pilot produced no scored row")
  if (failed.length > 0) errors.push(`${failed.length} pilot execution${failed.length === 1 ? "" : "s"} failed: ${[...new Set(failed.map((f) => f.class))].join(", ")}`)
  if (measured.issues.length > 0) errors.push(`row validation: ${issues.slice(0, 5).join("; ")}`)
  for (const m of config.metrics) {
    const seen = m.role === "gate" ? rows.some((r) => m.name in r.gates) : rows.some((r) => m.name in r.metrics)
    if (rows.length > 0 && !seen) errors.push(`metric ${m.name} never appears in the pilot rows`)
  }
  const book = { overrides: config.prices, registry: opts.registry }
  const spendCheck = checkSpendLimitPriceable(rows, book, config.stop.maxUsd)
  if (!spendCheck.ok)
    errors.push(`max_usd is set but no price covers: ${spendCheck.unpricedModels.join(", ")}. Add prices to the config or remove max_usd`)
  if (errors.length > 0) return { ok: false, errors }

  // A launch's own elapsed time: in batch mode one launch covers every case, and a row's `wall_s` is only what its command reported.
  const meanLaunchS = measured.launchSeconds.length > 0 ? measured.launchSeconds.reduce((a, b) => a + b, 0) / measured.launchSeconds.length : 0
  // A batch launch in the pilot runs only the sampled cases; a round's batch runs them all, so scale per case.
  const wallPerExecutionS = config.batch && cases.length > 0 ? (meanLaunchS * config.cases.length) / cases.length : meanLaunchS
  const usdPerExecution = rows.length > 0 ? totalSpend(rows, book).usd / rows.length : 0
  const table = pilotTable({
    runs,
    metrics: config.metrics,
    caseCount: config.cases.length,
    presets: PRESET_NAMES.map((name): PilotPreset => {
      const known = knobs[name]
      return known ? { name, knobs: known } : { name, invalid: invalidPreviews[name] ?? "invalid knobs" }
    }),
    maxRounds: config.stop.maxRounds,
    concurrency: config.concurrency,
    batch: config.batch,
    wallPerExecutionS,
    usdPerExecution,
  })
  const baselineMeans: Record<string, number> = {}
  for (const name of metricNames) {
    const values = rows.flatMap((r) => (r.metrics[name] === undefined ? [] : [r.metrics[name] as number]))
    if (values.length > 0) baselineMeans[name] = values.reduce((a, b) => a + b, 0) / values.length
  }
  return { ok: true, table, baselineMeans, knobs, issues, wallPerExecutionS, usdPerExecution }
}
