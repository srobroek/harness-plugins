/**
 * The `ratchet` policy (spec: Gate > `ratchet` policy). It maps the statistics, the guards, the gates
 * and the slot coverage of a candidate to one decision, checking the rows of the spec's table in order.
 */

import { checkGuard, type GuardCheck, type GuardOptions } from "./budget.ts"
import type { ResultRow, Slot } from "./rows.ts"
import {
  type Comparison,
  evaluateTargets,
  type GateStatsOptions,
  type SplitName,
  type TargetInput,
  type TargetVerdict,
} from "./stats.ts"

export type GateFailure = { gate: string; split: SplitName | "all" }

/**
 * Gate failures of the scored rows, each tagged with its split. A configured gate that a scored row
 * omits fails like a `false` one: the spec needs it `true` in every scored slot.
 */
export function gateFailures(
  scored: readonly { split: SplitName | "all"; row: Pick<ResultRow, "gates"> }[],
  required: readonly string[],
): GateFailure[] {
  const out: GateFailure[] = []
  for (const { split, row } of scored) {
    for (const [gate, ok] of Object.entries(row.gates)) if (!ok) out.push({ gate, split })
    for (const gate of required) if (!Object.hasOwn(row.gates, gate)) out.push({ gate, split })
  }
  return out
}

export type GuardInput = {
  name: string
  /** Oriented comparison of the candidate against the baseline (positive is better), per split. */
  splits: Partial<Record<SplitName | "all", Comparison>>
  /** The resolved budget in the metric's unit (see `resolveBudget`). */
  limit: number
}

export type PolicyInput = {
  /** Scheduled slots without a scored row (errors only, or nothing). */
  missingSlots: readonly Slot[]
  /** Gates that are false in a scored slot, with the split of the case. */
  failedGates: readonly GateFailure[]
  guards: readonly GuardInput[]
  /** Targets compared against the reference (the best, or the parent in frontier mode). */
  targets: readonly TargetInput[]
  stats: GateStatsOptions
  /**
   * Splits the run needs evidence from: `all` without a split, else `train` and `test`. Every target
   * and guard must have a comparison for each, or the gate is `refused`.
   */
  requiredSplits: readonly (SplitName | "all")[]
  /** Level of the guard bound, for example 0.95. Ignored when intervals are off. */
  level: number
  /** True once the test-only rerun has happened for this candidate. */
  rerunDone: boolean
  /** Frontier entry: a target that is `down` against the parent does not revert (default false). */
  allowDown?: boolean
}

export type ReasonCode =
  | "missing_slots"
  | "gate_false"
  | "guard_over_budget"
  | "target_down"
  | "target_up"
  | "overfit_suspect"
  | "test_only_gain"
  | "test_only_gain_persisted"
  | "no_change"
  | "insufficient_samples"

/** One reason. `fromTest` marks text that reveals the test split; show `redacted` to the analyzer. */
export type Reason = { code: ReasonCode; text: string; fromTest: boolean; redacted: string }

export type GuardReport = { name: string; check: GuardCheck }

export type Decision = {
  action: "keep" | "revert" | "rerun" | "refused"
  /** For a rerun: `resume` the missing slots, or `double_reps` for the test-only gain. */
  rerun?: "resume" | "double_reps"
  reasons: Reason[]
  targets: TargetVerdict[]
  guards: GuardReport[]
  missingSlots: Slot[]
}

const NOT_KEPT = "not kept"

const joinNames = (names: readonly string[]) => names.join(", ")

/**
 * `trainText` is what the train split alone would have said. A test-derived reason shows it, never
 * the full text, so the redacted reason is a function of train data only and cannot reveal whether
 * the test split also failed.
 */
const reason = (code: ReasonCode, text: string, fromTest: boolean, trainText?: string): Reason => ({
  code,
  text,
  fromTest,
  redacted: fromTest ? (trainText ?? NOT_KEPT) : text,
})

/** The first failing check in the policy's order, judged on the non-test splits alone. */
function trainReasonText(input: PolicyInput): string | undefined {
  const trainGates = [...new Set(input.failedGates.filter((g) => g.split !== "test").map((g) => g.gate))].sort()
  if (trainGates.length > 0) return `gate false: ${joinNames(trainGates)}`
  // Train data only: a missing or short test comparison must not change what this text says.
  const trainSplits = input.requiredSplits?.filter((s) => s !== "test")
  const guardOptions: GuardOptions = { intervals: input.stats.intervals, level: input.level, requiredSplits: trainSplits }
  const overTrain = input.guards.flatMap((g) => {
    const { test: _test, ...nonTest } = g.splits
    const check = checkGuard(nonTest, g.limit, guardOptions)
    return check.ok && check.splits.some((s) => s.split !== "test" && !s.within) ? [g.name] : []
  })
  if (overTrain.length > 0) return `guard over budget: ${joinNames(overTrain)}`
  // Train data only, as for the guards: a test comparison or a required test split must not change this text.
  const trainTargets = input.targets.map((t) => {
    const { test: _test, ...nonTest } = t.splits
    return { ...t, splits: nonTest }
  })
  const stats = evaluateTargets(trainTargets, { ...input.stats, requiredSplits: trainSplits })
  if (!stats.ok) return undefined
  const down = stats.targets.filter((t) => t.perSplit.train === "down" || t.perSplit.all === "down")
  // A frontier entry allows a trade-off, so a down target is not the reason it was rejected.
  return down.length > 0 && !input.allowDown ? `target worse beyond noise: ${joinNames(down.map((t) => t.name))}` : undefined
}

/** The reason text to show a reader that must not learn test results. */
export const redactedReasons = (reasons: readonly Reason[]): string[] => reasons.map((r) => r.redacted)


/**
 * Decide the fate of a candidate. Checks run in the order of the spec's table; the first row that
 * applies decides:
 *
 * 1. A slot only has errors: `rerun` (resume the missing slots).
 * 2. A gate is false in any scored slot: `revert`.
 * 3. A guard's loss against the baseline exceeds its budget (on train and on test): `revert`.
 * 4. A target is `down` on train or test: `revert`.
 * 5. A target is `up` (on both splits when there is one): `keep`.
 * 6. Split: a target is `up` on train only: `revert` (overfit suspect).
 * 7. Split: a target is `up` on test only: `rerun` once with doubled reps, then `revert`.
 * 8. Otherwise `revert`.
 *
 * With intervals on and too few samples, the gate is `refused` instead of guessing.
 */
export function decideRatchet(input: PolicyInput): Decision {
  const base = { targets: [] as TargetVerdict[], guards: [] as GuardReport[], missingSlots: [...input.missingSlots] }

  if (input.missingSlots.length > 0) {
    const n = input.missingSlots.length
    return {
      ...base,
      action: "rerun",
      rerun: "resume",
      reasons: [reason("missing_slots", `${n} scheduled slot${n === 1 ? " has" : "s have"} no scored row`, false)],
    }
  }

  if (input.failedGates.length > 0) {
    const names = [...new Set(input.failedGates.map((g) => g.gate))].sort()
    const fromTest = input.failedGates.some((g) => g.split === "test")
    return {
      ...base,
      action: "revert",
      reasons: [reason("gate_false", `gate false: ${joinNames(names)}`, fromTest, trainReasonText(input))],
    }
  }

  const guardOptions: GuardOptions = {
    intervals: input.stats.intervals,
    level: input.level,
    requiredSplits: input.requiredSplits,
  }
  const guards: GuardReport[] = input.guards.map((g) => ({
    name: g.name,
    check: checkGuard(g.splits, g.limit, guardOptions),
  }))
  const short = guards.filter((g) => !g.check.ok).map((g) => g.name)
  if (short.length > 0) {
    // Missing test evidence is test-derived: the redacted text names only guards short on a non-test split.
    const shortOnTrain = guards.flatMap((g) => (!g.check.ok && (g.check.splits.length === 0 || g.check.splits.some((s) => s !== "test")) ? [g.name] : []))
    const fromTest = guards.some((g) => !g.check.ok && g.check.splits.includes("test"))
    return {
      ...base,
      guards,
      action: "refused",
      reasons: [
        reason(
          "insufficient_samples",
          `too few samples for a guard interval: ${joinNames(short)}`,
          fromTest,
          shortOnTrain.length > 0 ? `too few samples for a guard interval: ${joinNames(shortOnTrain)}` : trainReasonText(input),
        ),
      ],
    }
  }
  const over = guards.flatMap((g) =>
    g.check.ok && !g.check.within ? [{ name: g.name, splits: g.check.splits.filter((s) => !s.within) }] : [],
  )
  if (over.length > 0) {
    const fromTest = over.some((o) => o.splits.some((s) => s.split === "test"))
    return {
      ...base,
      guards,
      action: "revert",
      reasons: [reason("guard_over_budget", `guard over budget: ${joinNames(over.map((o) => o.name))}`, fromTest, trainReasonText(input))],
    }
  }

  const stats = evaluateTargets(input.targets, { ...input.stats, requiredSplits: input.requiredSplits })
  if (!stats.ok) {
    const names = [...new Set(stats.missing.map((m) => m.target))]
    const trainNames = [...new Set(stats.missing.filter((m) => m.split !== "test").map((m) => m.target))]
    const fromTest = stats.missing.some((m) => m.split === "test")
    return {
      ...base,
      guards,
      action: "refused",
      reasons: [
        reason(
          "insufficient_samples",
          `too few samples for a target interval: ${joinNames(names)}`,
          fromTest,
          trainNames.length > 0 ? `too few samples for a target interval: ${joinNames(trainNames)}` : undefined,
        ),
      ],
    }
  }
  const withStats = { ...base, guards, targets: stats.targets }

  const down = stats.targets.filter((t) => t.verdict === "down")
  if (down.length > 0 && !input.allowDown) {
    const fromTest = down.some((t) => t.perSplit.test === "down")
    return {
      ...withStats,
      action: "revert",
      reasons: [reason("target_down", `target worse beyond noise: ${joinNames(down.map((t) => t.name))}`, fromTest, trainReasonText(input))],
    }
  }

  const up = stats.targets.filter((t) => t.verdict === "up")
  if (up.length > 0) {
    return {
      ...withStats,
      action: "keep",
      reasons: [reason("target_up", `target improved: ${joinNames(up.map((t) => t.name))}`, false)],
    }
  }

  const trainOnly = stats.targets.filter((t) => t.perSplit.train === "up" && t.perSplit.test !== "up")
  if (trainOnly.length > 0) {
    return {
      ...withStats,
      action: "revert",
      reasons: [
        reason("overfit_suspect", `improved on train only: ${joinNames(trainOnly.map((t) => t.name))}`, true),
      ],
    }
  }

  const testOnly = stats.targets.filter((t) => t.perSplit.test === "up" && t.perSplit.train !== "up")
  if (testOnly.length > 0) {
    const names = joinNames(testOnly.map((t) => t.name))
    if (input.rerunDone) {
      return {
        ...withStats,
        action: "revert",
        reasons: [reason("test_only_gain_persisted", `improved on test only after a rerun: ${names}`, true)],
      }
    }
    return {
      ...withStats,
      action: "rerun",
      rerun: "double_reps",
      reasons: [reason("test_only_gain", `improved on test only: ${names}`, true)],
    }
  }

  // In a split run this revert is itself test-derived: a test-only gain never reaches it.
  return {
    ...withStats,
    action: "revert",
    reasons: [reason("no_change", "no change outside noise", input.requiredSplits.includes("test"))],
  }
}
