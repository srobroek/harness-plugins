import { describe, expect, test } from "bun:test"
import { checkGuard, parseBudget, resolveBudget } from "./budget.ts"
import { decideRatchet, type GuardInput, gateFailures, type PolicyInput, redactedReasons } from "./policy-ratchet.ts"
import { type Comparison, pairedComparison } from "./stats.ts"
import { pairedOf } from "./test-helpers.ts"

const strong = pairedOf([5, 6, 5.5, 6.5, 5.2, 5.8])
const loss = pairedOf([-5, -6, -5.5, -6.5, -5.2, -5.8])
const noise = pairedOf([1, -1, 0.5, -0.5, 0.2, -0.2])

const base = (over: Partial<PolicyInput> = {}): PolicyInput => {
  const targets = over.targets ?? [{ name: "t", splits: { all: strong }, minEffect: 0 }]
  const keys = Object.keys(targets[0]?.splits ?? { all: 1 }) as PolicyInput["requiredSplits"][number][]
  return {
    missingSlots: [],
    failedGates: [],
    guards: [],
    targets,
    stats: { alpha: 0.05, intervals: true },
    requiredSplits: keys,
    level: 0.95,
    rerunDone: false,
    ...over,
  }
}

const guard = (splits: GuardInput["splits"], limit = 5): GuardInput => ({ name: "g", splits, limit })

describe("parseBudget and resolveBudget", () => {
  test("parses relative and absolute budgets", () => {
    expect(parseBudget("5%")).toEqual({ ok: true, budget: { kind: "relative", fraction: 0.05, percent: 5 } })
    expect(parseBudget(" 0.5 % ")).toEqual({ ok: true, budget: { kind: "relative", fraction: 0.005, percent: 0.5 } })
    expect(parseBudget("0.2")).toEqual({ ok: true, budget: { kind: "absolute", amount: 0.2 } })
    expect(parseBudget(3)).toEqual({ ok: true, budget: { kind: "absolute", amount: 3 } })
  })

  test("rejects bad budgets", () => {
    for (const bad of ["", "five", "-5%", "5 percent", -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(parseBudget(bad).ok).toBe(false)
  })

  test("rejects a string budget that overflows to Infinity, as it does the number", () => {
    const huge = "9".repeat(400)
    expect(parseBudget(huge).ok).toBe(false)
    expect(parseBudget(`${huge}%`).ok).toBe(false)
    expect(parseBudget(`${huge}.5`).ok).toBe(false)
  })

  test("rejects a relative budget whose scaled limit overflows", () => {
    const parsed = parseBudget("1000000%")
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(resolveBudget(parsed.budget, 1e305).ok).toBe(false)
    expect(resolveBudget({ kind: "absolute", amount: Number.POSITIVE_INFINITY }, 1).ok).toBe(false)
  })

  test("a relative budget scales by the absolute baseline mean", () => {
    expect(resolveBudget({ kind: "relative", fraction: 0.05, percent: 5 }, 200)).toEqual({ ok: true, limit: 10, scale: 200 })
    expect(resolveBudget({ kind: "relative", fraction: 0.05, percent: 5 }, -200)).toEqual({ ok: true, limit: 10, scale: 200 })
    expect(resolveBudget({ kind: "absolute", amount: 0.2 }, 0)).toEqual({ ok: true, limit: 0.2 })
  })

  test("a zero baseline mean refuses a relative budget", () => {
    const r = resolveBudget({ kind: "relative", fraction: 0.05, percent: 5 }, 0)
    expect(r.ok).toBe(false)
    expect(resolveBudget({ kind: "relative", fraction: 0.05, percent: 5 }, Number.NaN).ok).toBe(false)
  })
})

describe("checkGuard", () => {
  const pt = (gain: number): Comparison => pairedOf([gain])
  const off = { intervals: false, level: 0.95 }

  test("ten kept rounds that each lose 0.5% use the whole 5% budget", () => {
    const limit = resolveBudget({ kind: "relative", fraction: 0.05, percent: 5 }, 100)
    expect(limit.ok && limit.limit).toBe(5)
    let current = 100
    for (let round = 1; round <= 10; round++) {
      current -= 0.5
      const c = checkGuard({ all: pt(current - 100) }, 5, off)
      expect(c.ok && c.within).toBe(true)
      expect(c.ok && c.used).toBeCloseTo((round * 0.5) / 5, 12)
    }
    // The eleventh loss pushes the cumulative drift past the budget.
    const over = checkGuard({ all: pt(current - 0.5 - 100) }, 5, off)
    expect(over.ok && over.within).toBe(false)
  })

  test("with intervals the upper bound of the loss must fit, so noise can reject before the point loss reaches the budget", () => {
    const c = pairedOf([-3, -4, -2, -5, -1, -6])
    const ci = checkGuard({ all: c }, 4.5, { intervals: true, level: 0.95 })
    expect(ci.ok && ci.splits[0]?.loss).toBeCloseTo(3.5, 12)
    expect(ci.ok && ci.within).toBe(false)
    expect(ci.ok && (ci.splits[0]?.lossUpper ?? 0) > 4.5).toBe(true)
    expect(checkGuard({ all: c }, 4.5, off).ok).toBe(true)
    const pointOnly = checkGuard({ all: c }, 4.5, off)
    expect(pointOnly.ok && pointOnly.within).toBe(true)
  })

  test("holds on every split", () => {
    const c = checkGuard({ train: pt(-1), test: pt(-6) }, 5, off)
    expect(c.ok && c.within).toBe(false)
    expect(c.ok && c.splits.filter((s) => !s.within).map((s) => s.split)).toEqual(["test"])
  })

  test("a gain is within any budget, and a zero limit tolerates no loss", () => {
    const gain = checkGuard({ all: pt(2) }, 0, off)
    expect(gain.ok && gain.within).toBe(true)
    expect(gain.ok && gain.used).toBe(0)
    const lost = checkGuard({ all: pt(-0.1) }, 0, off)
    expect(lost.ok && lost.within).toBe(false)
    expect(lost.ok && lost.used).toBe(Number.POSITIVE_INFINITY)
  })

  test("is refused with intervals on and fewer than 2 samples", () => {
    expect(checkGuard({ all: pt(1) }, 5, { intervals: true, level: 0.95 })).toEqual({
      ok: false,
      reason: "insufficient_samples",
      splits: ["all"],
    })
  })
})

describe("decideRatchet: the rows of the policy table, in order", () => {
  test("1. an error-only slot reruns the missing slots", () => {
    const d = decideRatchet(base({ missingSlots: [{ case: "a", rep: 1 }] }))
    expect(d).toMatchObject({ action: "rerun", rerun: "resume", missingSlots: [{ case: "a", rep: 1 }] })
    expect(d.reasons[0]?.code).toBe("missing_slots")
  })

  test("1 beats every later row", () => {
    const d = decideRatchet(
      base({ missingSlots: [{ case: "a", rep: 0 }], failedGates: [{ gate: "g", split: "all" }], targets: [{ name: "t", splits: { all: loss }, minEffect: 0 }] }),
    )
    expect(d.action).toBe("rerun")
  })

  test("2. a configured gate missing from a scored slot reverts, even with a strong gain", () => {
    const failures = gateFailures(
      [
        { split: "all", row: { gates: { tests: true } } },
        { split: "all", row: { gates: {} } },
      ],
      ["tests"],
    )
    expect(failures).toEqual([{ gate: "tests", split: "all" }])
    const d = decideRatchet(base({ failedGates: failures }))
    expect(d.action).toBe("revert")
    expect(d.reasons[0]?.code).toBe("gate_false")
    expect(gateFailures([{ split: "test", row: { gates: { tests: true } } }], ["tests"])).toEqual([])
  })

  test("a split run without test evidence is refused, not kept", () => {
    const d = decideRatchet(
      base({
        requiredSplits: ["train", "test"],
        targets: [{ name: "t", splits: { train: strong }, minEffect: 0 }],
      }),
    )
    expect(d.action).toBe("refused")
    expect(d.reasons[0]?.code).toBe("insufficient_samples")
    expect(d.reasons[0]?.fromTest).toBe(true)
    expect(redactedReasons(d.reasons)).toEqual(["not kept"])
  })

  test("the redacted guard reason is the same with or without test evidence", () => {
    const short = pairedOf([1])
    const run = (testEvidence: boolean) =>
      decideRatchet(
        base({
          requiredSplits: ["train", "test"],
          targets: [{ name: "t", splits: { train: strong, test: strong }, minEffect: 0 }],
          guards: [guard(testEvidence ? { train: short, test: strong } : { train: short })],
        }),
      )
    const withTest = run(true)
    const without = run(false)
    expect(withTest.action).toBe("refused")
    expect(redactedReasons(withTest.reasons)).toEqual(redactedReasons(without.reasons))
  })

  test("an over-budget train guard keeps its redacted reason with or without a test comparison", () => {
    const run = (testEvidence: boolean) =>
      decideRatchet(
        base({
          requiredSplits: ["train", "test"],
          targets: [{ name: "t", splits: { train: strong, test: strong }, minEffect: 0 }],
          guards: [guard(testEvidence ? { train: loss, test: strong } : { train: loss })],
        }),
      )
    const withTest = run(true)
    const without = run(false)
    expect(withTest.action).toBe("revert")
    expect(without.action).toBe("refused")
    expect(redactedReasons(withTest.reasons)).toEqual(["guard over budget: g"])
    expect(redactedReasons(without.reasons)).toEqual(["guard over budget: g"])
  })

  test("a required split missing from a guard, or a guard with no comparison at all, is refused", () => {
    const missingTest = decideRatchet(
      base({
        requiredSplits: ["train", "test"],
        guards: [guard({ train: noise })],
        targets: [{ name: "t", splits: { train: strong, test: strong }, minEffect: 0 }],
      }),
    )
    expect(missingTest.action).toBe("refused")
    expect(missingTest.reasons[0]?.text).toContain("guard")
    expect(redactedReasons(missingTest.reasons)).toEqual(["not kept"])
    expect(decideRatchet(base({ guards: [guard({})] })).action).toBe("refused")
    expect(decideRatchet(base({ stats: { alpha: 0.05, intervals: false }, guards: [guard({})] })).action).toBe("refused")
  })

  test("a target with no comparison for a required split is refused without intervals too", () => {
    const d = decideRatchet(
      base({
        stats: { alpha: 0.05, intervals: false },
        requiredSplits: ["train", "test"],
        targets: [{ name: "t", splits: { train: strong }, minEffect: 0 }],
      }),
    )
    expect(d.action).toBe("refused")
  })

  test("2. a false gate reverts, even when a target improved", () => {
    const d = decideRatchet(base({ failedGates: [{ gate: "tests", split: "all" }, { gate: "tests", split: "all" }] }))
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "gate_false", text: "gate false: tests", fromTest: false })
  })

  test("3. a guard over budget reverts, even when a target improved", () => {
    const d = decideRatchet(base({ guards: [guard({ all: loss }, 1)] }))
    expect(d.action).toBe("revert")
    expect(d.reasons[0]?.code).toBe("guard_over_budget")
    expect(d.guards[0]?.check.ok && d.guards[0].check.within).toBe(false)
  })

  test("3. a guard within budget does not block a keep", () => {
    const d = decideRatchet(base({ guards: [guard({ all: noise }, 5)] }))
    expect(d.action).toBe("keep")
    expect(d.guards[0]?.check.ok && d.guards[0].check.within).toBe(true)
  })

  test("4. a target that is down reverts, even when another is up", () => {
    const d = decideRatchet(
      base({
        targets: [
          { name: "up", splits: { all: strong }, minEffect: 0 },
          { name: "down", splits: { all: loss }, minEffect: 0 },
        ],
      }),
    )
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "target_down", text: "target worse beyond noise: down" })
  })

  test("4. down on test only still reverts, and the reason is test-derived", () => {
    const d = decideRatchet(base({ targets: [{ name: "t", splits: { train: strong, test: loss }, minEffect: 0 }] }))
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "target_down", fromTest: true, redacted: "not kept" })
  })

  test("5. a target up reverts nothing: keep", () => {
    const d = decideRatchet(base())
    expect(d).toMatchObject({ action: "keep" })
    expect(d.reasons[0]?.code).toBe("target_up")
    expect(d.targets[0]?.verdict).toBe("up")
  })

  test("5. with a split, up on both splits keeps", () => {
    const d = decideRatchet(base({ targets: [{ name: "t", splits: { train: strong, test: strong }, minEffect: 0 }] }))
    expect(d.action).toBe("keep")
  })

  test("6. up on train only reverts as an overfit suspect", () => {
    const d = decideRatchet(base({ targets: [{ name: "t", splits: { train: strong, test: noise }, minEffect: 0 }] }))
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "overfit_suspect", fromTest: true, redacted: "not kept" })
  })

  test("7. up on test only reruns once with doubled reps", () => {
    const d = decideRatchet(base({ targets: [{ name: "t", splits: { train: noise, test: strong }, minEffect: 0 }] }))
    expect(d).toMatchObject({ action: "rerun", rerun: "double_reps" })
    expect(d.reasons[0]?.code).toBe("test_only_gain")
  })

  test("7. after the rerun, a gain on test only reverts", () => {
    const d = decideRatchet(
      base({ rerunDone: true, targets: [{ name: "t", splits: { train: noise, test: strong }, minEffect: 0 }] }),
    )
    expect(d.action).toBe("revert")
    expect(d.reasons[0]?.code).toBe("test_only_gain_persisted")
  })

  test("7. after the rerun, up on both splits keeps", () => {
    const d = decideRatchet(
      base({ rerunDone: true, targets: [{ name: "t", splits: { train: strong, test: strong }, minEffect: 0 }] }),
    )
    expect(d.action).toBe("keep")
  })

  test("8. otherwise revert: no change outside noise", () => {
    const d = decideRatchet(base({ targets: [{ name: "t", splits: { all: noise }, minEffect: 0 }] }))
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "no_change", fromTest: false })
  })

  test("8. in a split run the no-change revert is redacted, so it cannot be told from a test-only revert", () => {
    const d = decideRatchet(
      base({
        requiredSplits: ["train", "test"],
        targets: [{ name: "t", splits: { train: noise, test: noise }, minEffect: 0 }],
      }),
    )
    expect(d.action).toBe("revert")
    expect(d.reasons[0]).toMatchObject({ code: "no_change", fromTest: true, redacted: "not kept" })
  })

  test("a train-only target outranks a test-only target (row 6 before row 7)", () => {
    const d = decideRatchet(
      base({
        targets: [
          { name: "a", splits: { train: strong, test: noise }, minEffect: 0 },
          { name: "b", splits: { train: noise, test: strong }, minEffect: 0 },
        ],
      }),
    )
    expect(d.reasons[0]?.code).toBe("overfit_suspect")
  })
})

describe("decideRatchet: intervals off (light)", () => {
  const stats = { alpha: 0.05, intervals: false }
  const pt = (g: number) => pairedOf([g])

  test("keeps on a point gain above the minimum effect and reverts below it", () => {
    const keep = decideRatchet(base({ stats, targets: [{ name: "t", splits: { all: pt(0.02) }, minEffect: 0.01 }] }))
    expect(keep.action).toBe("keep")
    const flat = decideRatchet(base({ stats, targets: [{ name: "t", splits: { all: pt(0.005) }, minEffect: 0.01 }] }))
    expect(flat.action).toBe("revert")
  })

  test("guards use the point loss", () => {
    const d = decideRatchet(
      base({ stats, targets: [{ name: "t", splits: { all: pt(1) }, minEffect: 0 }], guards: [guard({ all: pt(-6) }, 5)] }),
    )
    expect(d.reasons[0]?.code).toBe("guard_over_budget")
  })
})

describe("decideRatchet: refusals and redaction", () => {
  test("is refused when a target comparison has fewer than 2 samples", () => {
    const d = decideRatchet(base({ targets: [{ name: "t", splits: { all: pairedOf([1]) }, minEffect: 0 }] }))
    expect(d.action).toBe("refused")
    expect(d.reasons[0]?.code).toBe("insufficient_samples")
  })

  test("is refused when a guard comparison has fewer than 2 samples", () => {
    const d = decideRatchet(base({ guards: [guard({ all: pairedOf([1]) })] }))
    expect(d.action).toBe("refused")
  })

  test("redactedReasons hides only test-derived text", () => {
    const d = decideRatchet(base({ targets: [{ name: "t", splits: { train: strong, test: noise }, minEffect: 0 }] }))
    expect(redactedReasons(d.reasons)).toEqual(["not kept"])
    const g = decideRatchet(base({ failedGates: [{ gate: "x", split: "train" }] }))
    expect(redactedReasons(g.reasons)).toEqual(["gate false: x"])
    const gt = decideRatchet(base({ failedGates: [{ gate: "x", split: "test" }] }))
    expect(redactedReasons(gt.reasons)).toEqual(["not kept"])
  })

  test("a guard that fails on the test split only is test-derived", () => {
    const d = decideRatchet(
      base({
        guards: [guard({ train: noise, test: loss }, 1)],
        targets: [{ name: "t", splits: { train: strong, test: strong }, minEffect: 0 }],
      }),
    )
    expect(d.reasons[0]).toMatchObject({ code: "guard_over_budget", fromTest: true })
  })
})
