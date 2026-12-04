/**
 * From rows to the policy input (spec: Gate > Statistics). Pure: it builds the oriented comparisons of
 * a candidate against its reference and against the baseline, per split, and the gate failures and
 * missing slots, in the shape `decideRatchet` takes. A single case uses its reps as samples: paired by
 * rep when the arms were interleaved, Welch's unpaired comparison otherwise. Several cases use the
 * paired per-case means.
 */

import type { Decision, GateFailure, GuardInput, PolicyInput } from "./policy-ratchet.ts"
import type { GuardUse, TargetDelta } from "./report.ts"
import type { Direction, MetricRole } from "./rigor.ts"
import { failedGates as failedGateNames, missingSlots, perCaseMeans, type ResultRow, type Slot } from "./rows.ts"
import { type Comparison, confidenceInterval, hasInterval, maxMagnitude, mean, orient, pairedCaseDifferences, pairedComparison, type SplitName, type TargetInput, welchComparison } from "./stats.ts"

export type MetricSpec = { name: string; role: MetricRole; direction: Direction }

export type GateSettings = {
  metrics: readonly MetricSpec[]
  cases: readonly string[]
  split: { train: readonly string[]; test: readonly string[] } | null
  intervals: boolean
  level: number
  minEffectFraction: number
  /** The candidate and its reference ran interleaved, so their reps pair. */
  interleaved: boolean
  /** The candidate and the baseline rows ran interleaved in this round. Default: `interleaved`. */
  baselineInterleaved?: boolean
  /** Resolved guard limits in the metric's unit. */
  budgets: Readonly<Record<string, number>>
}

export type SplitKey = SplitName | "all"

const splitCases = (s: GateSettings): [SplitKey, readonly string[]][] =>
  s.split ? [["train", s.split.train], ["test", s.split.test]] : [["all", s.cases]]

/** Oriented comparison of `candidate` against `reference` for one metric over `cases`. */
export function comparisonFor(
  direction: Direction,
  metric: string,
  candidate: readonly ResultRow[],
  reference: readonly ResultRow[],
  cases: readonly string[],
  opts: { singleCase: boolean; interleaved: boolean },
): Comparison {
  const only = new Set(cases)
  const cand = candidate.filter((r) => only.has(r.case))
  const ref = reference.filter((r) => only.has(r.case))
  if (opts.singleCase) {
    const byRep = (rows: readonly ResultRow[]): Map<number, number> => new Map(rows.flatMap((r) => (r.metrics[metric] === undefined ? [] : [[r.rep, r.metrics[metric] as number] as const])))
    const c = byRep(cand)
    const r = byRep(ref)
    if (opts.interleaved) {
      const pairs = [...c.keys()]
        .filter((k) => r.has(k))
        .sort((x, y) => x - y)
        .map((k) => ({ diff: orient(direction, (c.get(k) as number) - (r.get(k) as number)), magnitude: maxMagnitude([c.get(k) as number, r.get(k) as number]) }))
      return pairedComparison(pairs)
    }
    return welchComparison(direction, [...c.values()], [...r.values()])
  }
  return pairedComparison(pairedCaseDifferences(direction, metric, perCaseMeans(cand), perCaseMeans(ref)))
}

const allMean = (rows: readonly ResultRow[], metric: string): number => mean(rows.flatMap((r) => (r.metrics[metric] === undefined ? [] : [r.metrics[metric] as number])))

export type GateRows = {
  candidate: readonly ResultRow[]
  /** The best (or the parent) the candidate is compared with. */
  reference: readonly ResultRow[]
  /** The baseline, re-measured in the round when the preset does that. */
  baseline: readonly ResultRow[]
  /** Slots the candidate and its arms were scheduled for. */
  scheduled: readonly Slot[]
}

/** Slots that were scheduled but have no scored row in any of the arms' rows given. */
export function missingForRows(scheduled: readonly Slot[], rows: readonly ResultRow[], metrics: readonly string[] = []): Slot[] {
  const missing = missingSlots(scheduled, rows)
  if (metrics.length === 0) return missing
  // A scored row that lacks a configured target or guard value leaves its slot unmeasured too.
  const incomplete = new Set(rows.filter((r) => metrics.some((m) => typeof r.metrics[m] !== "number" || !Number.isFinite(r.metrics[m]))).map((r) => `${r.case}\u0000${r.rep}`))
  const seen = new Set(missing.map((m) => `${m.case}\u0000${m.rep}`))
  return [...missing, ...scheduled.filter((m) => incomplete.has(`${m.case}\u0000${m.rep}`) && !seen.has(`${m.case}\u0000${m.rep}`))]
}

/**
 * Gate failures of the scored candidate rows. Every configured gate must be `true` in every row: a
 * `false` value and a missing or non-boolean value both fail (spec: Gate). `failedGates` of the engine
 * names the gates; the rows give the split of each failure.
 */
export function gateFailures(rows: readonly ResultRow[], s: GateSettings): GateFailure[] {
  const testSet = new Set(s.split?.test ?? [])
  const required = s.metrics.filter((m) => m.role === "gate").map((m) => m.name)
  const out: GateFailure[] = []
  for (const row of rows) {
    const split = s.split ? (testSet.has(row.case) ? "test" : "train") : "all"
    const failed = new Set(failedGateNames([row], required))
    // `failedGates` treats a non-true value of an unlisted gate as a failure too; a configured gate must be exactly `true`.
    for (const name of required) if (row.gates[name] !== true) failed.add(name)
    for (const gate of failed) out.push({ gate, split })
  }
  return out
}

export function buildPolicyInput(s: GateSettings, rows: GateRows, missing: readonly Slot[], rerunDone: boolean): PolicyInput {
  const singleCase = s.cases.length === 1
  const opts = { singleCase, interleaved: s.interleaved }
  const baselineOpts = { singleCase, interleaved: s.baselineInterleaved ?? s.interleaved }
  const targets: TargetInput[] = s.metrics
    .filter((m) => m.role === "target")
    .map((m) => {
      const minEffect = s.minEffectFraction * Math.abs(allMean(rows.baseline, m.name))
      const splits: TargetInput["splits"] = {}
      for (const [key, cases] of splitCases(s)) splits[key] = comparisonFor(m.direction, m.name, rows.candidate, rows.reference, cases, opts)
      return { name: m.name, splits, minEffect: Number.isFinite(minEffect) ? minEffect : 0 }
    })
  const guards: GuardInput[] = s.metrics
    .filter((m) => m.role === "guard")
    .map((m) => {
      const splits: GuardInput["splits"] = {}
      for (const [key, cases] of splitCases(s)) splits[key] = comparisonFor(m.direction, m.name, rows.candidate, rows.baseline, cases, baselineOpts)
      return { name: m.name, splits, limit: s.budgets[m.name] ?? Number.POSITIVE_INFINITY }
    })
  return {
    missingSlots: missing,
    failedGates: gateFailures(rows.candidate, s),
    guards,
    targets,
    stats: { alpha: 1 - s.level, intervals: s.intervals },
    requiredSplits: splitCases(s).map(([key]) => key),
    level: s.level,
    rerunDone,
  }
}

/** Target deltas for the round record: on the test split when there is one, else on all cases. */
export function targetDeltas(s: GateSettings, decision: Decision, input: PolicyInput): TargetDelta[] {
  return input.targets.map((t) => {
    const c = t.splits.test ?? t.splits.all ?? Object.values(t.splits)[0]
    const verdict = decision.targets.find((v) => v.name === t.name)?.verdict ?? "flat"
    if (!c) return { name: t.name, verdict, delta: Number.NaN, lower: null, upper: null }
    const ci = s.intervals && hasInterval(c) ? confidenceInterval(c, s.level) : null
    return { name: t.name, verdict, delta: c.mean, lower: ci?.lower ?? null, upper: ci?.upper ?? null }
  })
}

export function guardUses(decision: Decision, limits: Readonly<Record<string, number>>): GuardUse[] {
  return decision.guards.flatMap((g) => (g.check.ok ? [{ name: g.name, used: Number.isFinite(g.check.used) ? g.check.used : 9.99, limit: limits[g.name] ?? 0 }] : []))
}
