import { describe, expect, test } from "bun:test"
import { buildPolicyInput, comparisonFor, type GateSettings, gateFailures } from "./gate-input.ts"
import { decideRatchet } from "./policy-ratchet.ts"
import type { ResultRow } from "./rows.ts"

const row = (c: string, rep: number, metrics: Record<string, number>, gates: Record<string, boolean> = {}): ResultRow => ({ case: c, rep, metrics, gates, status: "ok" }) as unknown as ResultRow

const settings = (over: Partial<GateSettings> = {}): GateSettings => ({
  metrics: [
    { name: "score", role: "target", direction: "higher" },
    { name: "tests", role: "gate", direction: "higher" },
  ],
  cases: ["a"],
  split: null,
  intervals: false,
  level: 0.95,
  minEffectFraction: 0,
  interleaved: false,
  budgets: {},
  ...over,
})

describe("gateFailures: every configured gate must be true in every scored candidate row", () => {
  test("a gate omitted from a row fails, a false gate fails, a true gate passes", () => {
    const s = settings()
    expect(gateFailures([row("a", 0, { score: 1 }, { tests: true })], s)).toEqual([])
    expect(gateFailures([row("a", 0, { score: 1 }, {})], s)).toEqual([{ gate: "tests", split: "all" }])
    expect(gateFailures([row("a", 0, { score: 1 }, { tests: false })], s)).toEqual([{ gate: "tests", split: "all" }])
  })
  test("a row that omits the gate in one of three reps is enough to fail", () => {
    const rows = [row("a", 0, { score: 1 }, { tests: true }), row("a", 1, { score: 1 }, {}), row("a", 2, { score: 1 }, { tests: true })]
    expect(gateFailures(rows, settings())).toHaveLength(1)
  })
  test("the split of a failure follows the case", () => {
    const s = settings({ cases: ["a", "b"], split: { train: ["a"], test: ["b"] } })
    expect(gateFailures([row("b", 0, { score: 1 }, {})], s)).toEqual([{ gate: "tests", split: "test" }])
  })
  test("a candidate that drops the gate and improves the target is reverted, not kept", () => {
    const candidate = [0, 1, 2].map((r) => row("a", r, { score: 10 + r }, {}))
    const reference = [0, 1, 2].map((r) => row("a", r, { score: 1 + r }, { tests: true }))
    const input = buildPolicyInput(settings(), { candidate, reference, baseline: reference, scheduled: [] }, [], false)
    const d = decideRatchet(input)
    expect(d.action).toBe("revert")
  })
})

describe("pairing is tracked per comparison", () => {
  test("guard comparison against a non-interleaved baseline is unpaired while the target comparison is paired", () => {
    const cand = [0, 1, 2, 3, 4, 5].map((r) => row("a", r, { cost: 10 + r }))
    const ref = [0, 1, 2, 3, 4, 5].map((r) => row("a", r, { cost: 10 + r }))
    const paired = comparisonFor("lower", "cost", cand, ref, ["a"], { singleCase: true, interleaved: true })
    const welch = comparisonFor("lower", "cost", cand, ref, ["a"], { singleCase: true, interleaved: false })
    expect(Math.abs(paired.mean)).toBe(0)
    expect(JSON.stringify(paired)).not.toBe(JSON.stringify(welch))
    const s = settings({
      metrics: [
        { name: "cost", role: "target", direction: "lower" },
        { name: "wall", role: "guard", direction: "lower" },
      ],
      interleaved: true,
      baselineInterleaved: false,
      budgets: { wall: 1 },
    })
    const withWall = (rows: ResultRow[]) => rows.map((r) => ({ ...r, metrics: { ...r.metrics, wall: r.rep } }))
    const input = buildPolicyInput(s, { candidate: withWall(cand), reference: withWall(ref), baseline: withWall(ref), scheduled: [] }, [], false)
    const guard = input.guards[0]?.splits.all
    const target = input.targets[0]?.splits.all
    expect(JSON.stringify(guard)).toBe(JSON.stringify(welch === undefined ? "" : comparisonFor("lower", "wall", withWall(cand), withWall(ref), ["a"], { singleCase: true, interleaved: false })))
    expect(JSON.stringify(target)).toBe(JSON.stringify(comparisonFor("lower", "cost", cand, ref, ["a"], { singleCase: true, interleaved: true })))
  })
})
