import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type Decision, decideRatchet, gateFailures, redactedReasons } from "./policy-ratchet.ts"
import { missingSlots, parseErrorRows, parseResultRows, perCaseMeans, type ResultRow, type Slot } from "./rows.ts"
import { type Comparison, maxMagnitude, pairedCaseDifferences, pairedComparison, type SplitName } from "./stats.ts"

/**
 * Gate fixtures: recorded `results.jsonl` sets (10 cases, 3 reps; c1 to c6 are train, c7 to c10 are
 * test). The baseline is the reference. Target `score` (higher), guard `latency_s` (lower, absolute
 * budget 0.2), gate `schema_valid`. Each candidate reproduces one row of the ratchet policy table.
 * They were generated once with a seeded script and are checked in as literal data.
 */

const dir = join(import.meta.dir, "fixtures")
const cases = Array.from({ length: 10 }, (_, i) => `c${i + 1}`)
const splitOf = (c: string): SplitName => (cases.indexOf(c) < 6 ? "train" : "test")
const slots: Slot[] = cases.flatMap((c) => [0, 1, 2].map((rep) => ({ case: c, rep })))
const read = (file: string): string => {
  try {
    return readFileSync(join(dir, file), "utf8")
  } catch {
    return ""
  }
}

function load(name: string) {
  const results = parseResultRows(read(`${name}.results.jsonl`), slots)
  const errors = parseErrorRows(read(`${name}.errors.jsonl`), slots)
  expect(results.issues).toEqual([])
  expect(errors.issues).toEqual([])
  return { rows: results.rows, errors: errors.rows }
}

function gate(
  name: string,
  opts: {
    rerunDone?: boolean
    intervals?: boolean
    minEffect?: number
    /** Edit the scored rows before the gate sees them. */
    rows?: (rows: ResultRow[]) => ResultRow[]
  } = {},
): Decision {
  const loaded = load(name)
  const cand = { ...loaded, rows: opts.rows ? opts.rows(loaded.rows) : loaded.rows }
  const base = load("baseline")
  const candMeans = perCaseMeans(cand.rows)
  const baseMeans = perCaseMeans(base.rows)
  const splitComparison = (ds: { diff: number; magnitude: number }[]) =>
    pairedComparison(ds.map((d) => d.diff), maxMagnitude(ds.map((d) => d.magnitude)))
  const bySplit = (metric: string, direction: "higher" | "lower"): Record<SplitName, Comparison> => {
    const diffs = pairedCaseDifferences(direction, metric, candMeans, baseMeans)
    return {
      train: splitComparison(diffs.filter((d) => splitOf(d.caseId) === "train")),
      test: splitComparison(diffs.filter((d) => splitOf(d.caseId) === "test")),
    }
  }
  const failedGates = gateFailures(
    cand.rows.map((row) => ({ split: splitOf(row.case), row })),
    ["schema_valid"],
  )
  return decideRatchet({
    missingSlots: missingSlots(slots, cand.rows),
    failedGates,
    guards: [{ name: "latency_s", splits: bySplit("latency_s", "lower"), limit: 0.2 }],
    targets: [{ name: "score", splits: bySplit("score", "higher"), minEffect: opts.minEffect ?? 0 }],
    stats: { alpha: 0.05, intervals: opts.intervals ?? true },
    requiredSplits: ["train", "test"],
    level: 0.95,
    rerunDone: opts.rerunDone ?? false,
  })
}

describe("ratchet policy fixtures, one per row of the table", () => {
  test("row 1: a slot with only an error row reruns the missing slot", () => {
    const d = gate("error-only-slot")
    expect(d).toMatchObject({ action: "rerun", rerun: "resume", missingSlots: [{ case: "c2", rep: 1 }] })
  })

  test("row 2: a false gate in a test case reverts and the reason is redacted", () => {
    const d = gate("gate-false")
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "gate_false", text: "gate false: schema_valid", fromTest: true })
    expect(redactedReasons(d.reasons)).toEqual(["not kept"])
  })

  test("row 2: a strong gain cannot be kept when a scored row omits the configured gate", () => {
    expect(gate("keep").action).toBe("keep")
    const d = gate("keep", {
      rows: (rows) => rows.map((r) => (r.case === "c8" && r.rep === 0 ? { ...r, gates: {} } : r)),
    })
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "gate_false", text: "gate false: schema_valid", fromTest: true })
  })

  test("a train-only comparison cannot be kept in a split run", () => {
    const d = gate("keep", { rows: (rows) => rows.filter((r) => splitOf(r.case) === "train") })
    expect(d.action).not.toBe("keep")
  })

  test("row 3: latency over its budget reverts despite a better score", () => {
    const d = gate("guard-over-budget")
    expect(d.action).toBe("revert")
    expect(d.reasons[0]?.code).toBe("guard_over_budget")
    expect(d.targets).toEqual([])
  })

  test("row 3 (negative): latency within its budget does not block the keep", () => {
    const d = gate("guard-within-budget")
    expect(d.action).toBe("keep")
    const check = d.guards[0]?.check
    expect(check?.ok && check.within).toBe(true)
    expect(check?.ok && check.used).toBeGreaterThan(0.4)
    expect(check?.ok && check.used).toBeLessThan(1)
  })

  test("row 4: a score that is down on test reverts", () => {
    const d = gate("target-down")
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "target_down", fromTest: true })
    expect(d.targets[0]?.perSplit).toEqual({ train: "up", test: "down" })
  })

  test("row 5: a score that is up on train and test keeps", () => {
    const d = gate("keep")
    expect(d.action).toBe("keep")
    expect(d.targets[0]?.perSplit).toEqual({ train: "up", test: "up" })
    expect(d.targets[0]?.pAdjusted).toBeLessThan(0.05)
  })

  test("row 6: a score that is up on train only reverts as an overfit suspect", () => {
    const d = gate("overfit")
    expect(d.action).toBe("revert")
    expect(d.reasons[0]?.code).toBe("overfit_suspect")
  })

  test("row 7: a score that is up on test only reruns once, then reverts", () => {
    const first = gate("test-only")
    expect(first).toMatchObject({ action: "rerun", rerun: "double_reps" })
    const second = gate("test-only", { rerunDone: true })
    expect(second.action).toBe("revert")
    expect(second.reasons[0]?.code).toBe("test_only_gain_persisted")
  })

  test("row 8: a candidate drawn like the baseline reverts as no change", () => {
    const d = gate("no-change")
    expect(d.action).toBe("revert")
    expect(d.reasons[0]?.code).toBe("no_change")
  })

  test("the decision does not depend on the order of rows in the file", () => {
    const rows = read("keep.results.jsonl").trim().split("\n")
    const reversed = parseResultRows(rows.reverse().join("\n"), slots)
    const a = perCaseMeans(reversed.rows)
    const b = perCaseMeans(load("keep").rows)
    for (const c of cases) {
      expect(a[c]?.score).toBeCloseTo(b[c]?.score ?? Number.NaN, 12)
      expect(a[c]?.latency_s).toBeCloseTo(b[c]?.latency_s ?? Number.NaN, 12)
    }
  })
})

describe("ratchet policy on fixtures with intervals off", () => {
  test("keeps a clear gain from point estimates, with the guard on its point loss", () => {
    expect(gate("keep", { intervals: false, minEffect: 0.01 }).action).toBe("keep")
    expect(gate("guard-over-budget", { intervals: false, minEffect: 0.01 }).reasons[0]?.code).toBe("guard_over_budget")
  })

  test("a point gain on train only is an overfit suspect", () => {
    expect(gate("overfit", { intervals: false, minEffect: 0.01 }).reasons[0]?.code).toBe("overfit_suspect")
  })
})

describe("false-keep rate of the whole decision in simulation", () => {
  test("a candidate drawn from the baseline distribution is kept at or below alpha", () => {
    let a = 99
    const u = () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const normal = () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u())
    const sims = 3000
    let kept = 0
    for (let i = 0; i < sims; i++) {
      const d = decideRatchet({
        missingSlots: [],
        failedGates: [],
        guards: [],
        targets: [
          {
            name: "score",
            splits: {
              train: pairedComparison(Array.from({ length: 6 }, normal)),
              test: pairedComparison(Array.from({ length: 4 }, normal)),
            },
            minEffect: 0,
          },
        ],
        stats: { alpha: 0.05, intervals: true },
        requiredSplits: ["train", "test"],
        level: 0.95,
        rerunDone: true,
      })
      if (d.action === "keep") kept++
    }
    expect(kept / sims).toBeLessThanOrEqual(0.05)
  })
})
