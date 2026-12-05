import { describe, expect, test } from "bun:test"
import {
  armsPerRound,
  defaultDirection,
  executionsPerRound,
  hasTimingLikeMetric,
  isTimingLike,
  type RigorContext,
  type RigorKnobs,
  remeasuresBaselineInRound,
  resolveRigor,
} from "./rigor.ts"
import { checkSpendLimitPriceable, type PriceBook, priceRow, totalSpend } from "./spend.ts"
import {
  activeElapsedMs,
  DEFAULT_STOP,
  evaluateStop,
  formatDuration,
  parseDuration,
  type StopState,
} from "./stop.ts"

const benchCtx: RigorContext = {
  metrics: [
    { name: "wall_s", role: "target" },
    { name: "tests_ok", role: "gate" },
  ],
  caseCount: 1,
  hasFinalCases: false,
}
const llmCtx: RigorContext = {
  metrics: [
    { name: "pass", role: "target" },
    { name: "cost_usd", role: "guard" },
  ],
  caseCount: 40,
  hasFinalCases: true,
  concurrency: 4,
}

function knobs(preset: "light" | "medium" | "full", overrides = {}, ctx = benchCtx): RigorKnobs {
  const r = resolveRigor(preset, overrides, ctx)
  if (!r.ok) throw new Error(r.errors.join("; "))
  return r.knobs
}

describe("timing-like metrics and default directions", () => {
  test.each(["wall_s", "latency_s", "build_ms", "latency_p99", "tokens_per_s", "x_tps", "foo_s"])("%s is timing-like", (n) => {
    expect(isTimingLike(n)).toBe(true)
  })

  test.each(["pass", "cost_usd", "bundle_kb", "rss_mb", "coverage"])("%s is not timing-like", (n) => {
    expect(isTimingLike(n)).toBe(false)
  })

  test("defaults to lower for the spec's names and suffixes", () => {
    for (const n of ["wall_s", "latency_s", "cost_usd", "p99_ms", "build_s", "size_bytes", "bundle_kb"])
      expect(defaultDirection(n)).toBe("lower")
  })

  test("defaults to higher for everything else, including _tps", () => {
    for (const n of ["pass", "coverage", "mutation_score", "x_tps"]) expect(defaultDirection(n)).toBe("higher")
  })

  test("_per_s ends in _s, so the spec's suffix rule makes it lower", () => {
    for (const n of ["tokens_per_s", "req_per_s"]) expect(defaultDirection(n)).toBe("lower")
  })

  test("only a target or guard makes the run timing-like", () => {
    expect(hasTimingLikeMetric([{ name: "wall_s", role: "track" }])).toBe(false)
    expect(hasTimingLikeMetric([{ name: "wall_s", role: "guard" }])).toBe(true)
  })
})

describe("rigor presets", () => {
  test("light: one rep, intervals off, 1% minimum effect, no split, no interleave", () => {
    const k = knobs("light", {}, llmCtx)
    expect(k).toMatchObject({
      reps: 1,
      intervals: false,
      minEffectFraction: 0.01,
      interleave: false,
      baselineRemeasureEvery: null,
      finalHoldout: false,
      concurrency: 4,
    })
    expect(k.split.enabled).toBe(false)
  })

  test("medium: 3 reps, 95%, no split, no interleave, re-measure every 3 rounds", () => {
    const k = knobs("medium", {}, llmCtx)
    expect(k).toMatchObject({ reps: 3, intervals: true, level: 0.95, minEffectFraction: 0, interleave: false })
    expect(k.baselineRemeasureEvery).toBe(3)
    expect(k.split.enabled).toBe(false)
    expect(k.finalHoldout).toBe(false)
    expect(k.concurrency).toBe(4)
  })

  test("full on an LLM flow with a cost guard: split on, final holdout, no interleave", () => {
    const k = knobs("full", {}, llmCtx)
    expect(k).toMatchObject({ reps: 5, intervals: true, interleave: false, finalHoldout: true, concurrency: 4 })
    expect(k.baselineRemeasureEvery).toBeNull()
    expect(k.split).toMatchObject({ enabled: true, testFraction: 0.4, stratified: true })
  })

  test("full with a latency guard interleaves, re-measures every round and runs serially", () => {
    const ctx: RigorContext = { ...llmCtx, metrics: [...llmCtx.metrics, { name: "latency_s", role: "guard" }] }
    const k = knobs("full", {}, ctx)
    expect(k).toMatchObject({ interleave: true, baselineRemeasureEvery: 1, concurrency: 1 })
  })

  test("full on a single-case benchmark interleaves and has no split", () => {
    const k = knobs("full")
    expect(k).toMatchObject({ interleave: true, baselineRemeasureEvery: 1, concurrency: 1 })
    expect(k.split.enabled).toBe(false)
    expect(k.finalHoldout).toBe(false)
  })

  test("the split needs at least 10 cases", () => {
    expect(knobs("full", {}, { ...llmCtx, caseCount: 9 }).split.enabled).toBe(false)
    expect(knobs("full", {}, { ...llmCtx, caseCount: 10 }).split.enabled).toBe(true)
  })
})

describe("rigor overrides", () => {
  test("any knob can be overridden", () => {
    const k = knobs("medium", { reps: 7, level: 0.9, minEffectFraction: 0.02, concurrency: 2, baselineRemeasureEvery: null }, llmCtx)
    expect(k).toMatchObject({ reps: 7, level: 0.9, minEffectFraction: 0.02, concurrency: 2, baselineRemeasureEvery: null })
  })

  test("interleave: false on full saves runs and lifts the serial rule", () => {
    const k = knobs("full", { interleave: false }, { ...benchCtx, concurrency: 3 })
    expect(k).toMatchObject({ interleave: false, baselineRemeasureEvery: null, concurrency: 3 })
  })

  test("interleave: true on medium interleaves without changing the other medium knobs", () => {
    const k = knobs("medium", { interleave: true })
    expect(k).toMatchObject({ interleave: true, baselineRemeasureEvery: 3 })
  })

  test("an explicit concurrency wins over the interleaving rule", () => {
    expect(knobs("full", { concurrency: 2 }).concurrency).toBe(2)
  })

  test("split and holdout overrides respect the case count and the supplied cases", () => {
    expect(knobs("medium", { split: true }, llmCtx).split.enabled).toBe(true)
    expect(knobs("medium", { split: true }, benchCtx).split.enabled).toBe(false)
    expect(knobs("full", { split: false }, llmCtx).split.enabled).toBe(false)
    expect(knobs("medium", { finalHoldout: true }, llmCtx).finalHoldout).toBe(true)
    expect(knobs("full", { finalHoldout: true }, benchCtx).finalHoldout).toBe(false)
    expect(knobs("full", { testFraction: 0.25 }, llmCtx).split.testFraction).toBe(0.25)
  })

  test.each([0.01, 0.15, 0.99])("a testFraction of %p that leaves a split side under 2 cases is refused with the actual counts", (testFraction) => {
    const r = resolveRigor("full", { testFraction }, { metrics: [{ name: "score", role: "target" }], caseCount: 10, hasFinalCases: false })
    expect(r.ok).toBe(false)
    const message = !r.ok ? r.errors.join() : ""
    expect(message).toContain("testFraction")
    expect(message).toMatch(/\d+ train and \d+ test/)
  })

  test("a testFraction that leaves 2 cases on each side is accepted", () => {
    expect(resolveRigor("full", { testFraction: 0.2 }, { metrics: [{ name: "score", role: "target" }], caseCount: 10, hasFinalCases: false }).ok).toBe(true)
    expect(resolveRigor("full", { testFraction: 0.8 }, { metrics: [{ name: "score", role: "target" }], caseCount: 10, hasFinalCases: false }).ok).toBe(true)
  })

  test("intervals can be switched on for light", () => {
    expect(knobs("light", { intervals: true }).intervals).toBe(true)
  })

  test("invalid knobs are reported together", () => {
    const r = resolveRigor("full", { reps: 0, level: 1, testFraction: 1, concurrency: 0, baselineRemeasureEvery: 0 }, benchCtx)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.errors).toHaveLength(5)
  })
})

describe("round cost helpers", () => {
  test("arms: 1 without interleaving, 2 with it, 3 with a baseline arm unless the parent is the baseline", () => {
    expect(armsPerRound({ interleave: false, remeasureBaseline: false, parentIsBaseline: false })).toBe(1)
    expect(armsPerRound({ interleave: true, remeasureBaseline: false, parentIsBaseline: false })).toBe(2)
    expect(armsPerRound({ interleave: true, remeasureBaseline: true, parentIsBaseline: false })).toBe(3)
    expect(armsPerRound({ interleave: true, remeasureBaseline: true, parentIsBaseline: true })).toBe(2)
  })

  test("a scheduled baseline remeasure costs an arm without interleaving (medium: every third round)", () => {
    expect(armsPerRound({ interleave: false, remeasureBaseline: true, parentIsBaseline: false })).toBe(2)
    // Without interleaving the parent is not measured, so the baseline arm is still needed.
    expect(armsPerRound({ interleave: false, remeasureBaseline: true, parentIsBaseline: true })).toBe(2)
  })

  test("executions: reps x cases x arms (15 per case for full with three arms)", () => {
    expect(executionsPerRound(5, 1, 3)).toBe(15)
    expect(executionsPerRound(3, 20, 1)).toBe(60)
  })

  test("baseline re-measure schedule", () => {
    expect(remeasuresBaselineInRound({ baselineRemeasureEvery: null }, 3)).toBe(false)
    expect(remeasuresBaselineInRound({ baselineRemeasureEvery: 3 }, 3)).toBe(true)
    expect(remeasuresBaselineInRound({ baselineRemeasureEvery: 3 }, 4)).toBe(false)
    expect(remeasuresBaselineInRound({ baselineRemeasureEvery: 1 }, 4)).toBe(true)
  })
})

describe("stop rules", () => {
  const idle: StopState = {
    mode: "ratchet",
    revertsInRow: 0,
    roundsWithoutNewMember: 0,
    roundsAttempted: 0,
    elapsedMs: 0,
    spentUsd: 0,
    unpricedModels: [],
  }
  const rules = (s: Partial<StopState>, c = DEFAULT_STOP) => evaluateStop({ ...idle, ...s }, c).fired.map((f) => f.rule)

  test("defaults: plateau 3, 20 rounds, 8h, no USD limit", () => {
    expect(DEFAULT_STOP).toEqual({ plateau: 3, maxRounds: 20, maxWallMs: 28_800_000, maxUsd: null })
    expect(evaluateStop(idle, DEFAULT_STOP)).toEqual({ stop: false, fired: [], overshootUsd: 0 })
  })

  test("plateau fires at N reverts in a row, not before", () => {
    expect(rules({ revertsInRow: 2 })).toEqual([])
    expect(rules({ revertsInRow: 3 })).toEqual(["plateau"])
  })

  test("frontier plateau counts rounds without a new member and ignores reverts", () => {
    expect(rules({ mode: "frontier", revertsInRow: 9, roundsWithoutNewMember: 2 })).toEqual([])
    expect(rules({ mode: "frontier", roundsWithoutNewMember: 3 })).toEqual(["plateau"])
    expect(rules({ revertsInRow: 0, roundsWithoutNewMember: 9 })).toEqual([])
  })

  test("max_rounds fires at the limit", () => {
    expect(rules({ roundsAttempted: 19 })).toEqual([])
    expect(rules({ roundsAttempted: 20 })).toEqual(["max_rounds"])
  })

  test("max_rounds lets round N finish but blocks round N + 1", () => {
    const twenty = { ...idle, roundsAttempted: 20 }
    // Round 20 is active and counted: its executions may continue.
    expect(evaluateStop(twenty, DEFAULT_STOP, { roundActive: true }).fired).toEqual([])
    // Round 20 is done and round 21 asks to start: blocked.
    expect(evaluateStop(twenty, DEFAULT_STOP).fired.map((f) => f.rule)).toEqual(["max_rounds"])
    // An active round beyond the limit still stops.
    expect(evaluateStop({ ...idle, roundsAttempted: 21 }, DEFAULT_STOP, { roundActive: true }).stop).toBe(true)
  })

  test("max_usd fires on decimal spend that sums to the cap", () => {
    const c = { ...DEFAULT_STOP, maxUsd: 0.8 }
    const total = totalSpend([{ cost_usd: 0.1 }, { cost_usd: 0.7 }], {})
    expect(total.usd).toBe(0.8)
    const spent = total.exactUsd
    expect(evaluateStop({ ...idle, spentUsd: spent }, c).fired.map((f) => f.rule)).toEqual(["max_usd"])
    // A caller that summed floats itself (0.7999999999999999) is still caught.
    expect(0.1 + 0.7).not.toBe(0.8)
    const r = evaluateStop({ ...idle, spentUsd: 0.1 + 0.7 }, c)
    expect(r.fired.map((f) => f.rule)).toEqual(["max_usd"])
    expect(r.overshootUsd).toBe(0)
  })

  test("many sub-nano-USD rows are summed unrounded: 2,005 x $0.0000049875 does not stop a $0.01 cap", () => {
    const rows = Array.from({ length: 2005 }, () => ({ cost_usd: 0.0000049875 }))
    const spent = totalSpend(rows, {}).exactUsd
    expect(spent).toBeCloseTo(0.0099999375, 15)
    expect(evaluateStop({ ...idle, spentUsd: spent }, { ...DEFAULT_STOP, maxUsd: 0.01 }).stop).toBe(false)
    expect(evaluateStop({ ...idle, spentUsd: totalSpend([...rows, ...rows.slice(0, 2)], {}).exactUsd }, { ...DEFAULT_STOP, maxUsd: 0.01 }).stop).toBe(true)
  })

  test("max_wall fires at the limit", () => {
    expect(rules({ elapsedMs: 28_799_999 })).toEqual([])
    expect(rules({ elapsedMs: 28_800_000 })).toEqual(["max_wall"])
  })

  test("max_usd fires at the limit and reports the overshoot", () => {
    const c = { ...DEFAULT_STOP, maxUsd: 10 }
    expect(evaluateStop({ ...idle, spentUsd: 9.99 }, c).fired).toEqual([])
    const r = evaluateStop({ ...idle, spentUsd: 10.5 }, c)
    expect(r.fired.map((f) => f.rule)).toEqual(["max_usd"])
    expect(r.overshootUsd).toBeCloseTo(0.5, 12)
    expect(evaluateStop({ ...idle, spentUsd: 1e9 }, DEFAULT_STOP).stop).toBe(false)
  })

  test("an unpriced model stops a run with a USD limit only", () => {
    expect(rules({ unpricedModels: ["x/y"] }, { ...DEFAULT_STOP, maxUsd: 5 })).toEqual(["unpriced_model"])
    expect(rules({ unpricedModels: ["x/y"] })).toEqual([])
  })

  test("several rules can fire together", () => {
    expect(rules({ revertsInRow: 3, roundsAttempted: 20 })).toEqual(["plateau", "max_rounds"])
  })

  test("active elapsed time excludes finished and running pauses", () => {
    expect(activeElapsedMs({ startedAtMs: 1000, nowMs: 11_000, pausedMs: 0, pausedSinceMs: null })).toBe(10_000)
    expect(activeElapsedMs({ startedAtMs: 1000, nowMs: 11_000, pausedMs: 3000, pausedSinceMs: null })).toBe(7000)
    expect(activeElapsedMs({ startedAtMs: 1000, nowMs: 11_000, pausedMs: 3000, pausedSinceMs: 9000 })).toBe(5000)
    expect(activeElapsedMs({ startedAtMs: 1000, nowMs: 2000, pausedMs: 5000, pausedSinceMs: null })).toBe(0)
  })

  test("durations parse and format", () => {
    expect(parseDuration("8h")).toBe(28_800_000)
    expect(parseDuration("1h30m")).toBe(5_400_000)
    expect(parseDuration("90s")).toBe(90_000)
    expect(parseDuration("8")).toBeUndefined()
    expect(parseDuration("")).toBeUndefined()
    expect(formatDuration(5_400_000)).toBe("1h30m")
    expect(formatDuration(0)).toBe("0s")
  })
})

describe("spend pricing", () => {
  const book: PriceBook = {
    registry: (m) => (m === "anthropic/sonnet" ? { input: 3, output: 15 } : undefined),
    overrides: { "local/custom": { input: 1, output: 2 }, "anthropic/sonnet": { input: 30, output: 150 } },
  }
  const registryOnly: PriceBook = { registry: book.registry }

  test("a reported cost_usd wins, even over a priceable model", () => {
    expect(priceRow({ cost_usd: 0.25, model: "anthropic/sonnet", usage: { input: 1e6 } }, registryOnly)).toEqual({
      kind: "reported",
      usd: 0.25,
    })
    expect(priceRow({ cost_usd: 0 }, registryOnly)).toEqual({ kind: "reported", usd: 0 })
  })

  test("a null cost_usd falls through to registry pricing in USD per million tokens", () => {
    const p = priceRow({ cost_usd: null, model: "anthropic/sonnet", usage: { input: 2_000_000, output: 100_000 } }, registryOnly)
    expect(p).toEqual({ kind: "priced", usd: 2 * 3 + 0.1 * 15, model: "anthropic/sonnet" })
  })

  test("a config override prices a model the registry lacks, and wins over the registry", () => {
    expect(priceRow({ model: "local/custom", usage: { input: 1_000_000, output: 500_000 } }, book)).toMatchObject({
      kind: "priced",
      usd: 2,
    })
    expect(priceRow({ model: "anthropic/sonnet", usage: { input: 1_000_000 } }, book)).toMatchObject({ usd: 30 })
  })

  test("an unpriced model, a model without usage and usage without a model are unpriced", () => {
    expect(priceRow({ model: "x/unknown", usage: { input: 1 } }, registryOnly)).toEqual({
      kind: "unpriced",
      model: "x/unknown",
      reason: "no_price",
    })
    expect(priceRow({ model: "anthropic/sonnet" }, registryOnly)).toMatchObject({ kind: "unpriced", reason: "no_usage" })
    expect(priceRow({ usage: { input: 1 } }, registryOnly)).toMatchObject({ kind: "unpriced", reason: "no_model" })
  })

  test("a row with no cost information costs nothing", () => {
    expect(priceRow({}, registryOnly)).toEqual({ kind: "none", usd: 0 })
  })

  test("a malformed price counts as unpriced", () => {
    const bad: PriceBook = { registry: () => ({ input: Number.NaN, output: 1 }) }
    expect(priceRow({ model: "m", usage: { input: 1 } }, bad).kind).toBe("unpriced")
  })

  test("totalSpend adds rows and lists unpriced models once", () => {
    const rows = [
      { cost_usd: 1 },
      { model: "anthropic/sonnet", usage: { input: 1_000_000 } },
      { model: "x/unknown", usage: { input: 5 } },
      { model: "x/unknown", usage: { input: 7 } },
      {},
    ]
    expect(totalSpend(rows, registryOnly)).toEqual({
      usd: 4,
      exactUsd: 4,
      unpricedModels: ["x/unknown"],
      reported: 1,
      priced: 1,
      unpriced: 2,
    })
  })

  test("the pilot check fails only with a limit and an unpriced model", () => {
    const rows = [{ model: "x/unknown", usage: { input: 1 } }]
    expect(checkSpendLimitPriceable(rows, registryOnly, null)).toEqual({ ok: true })
    expect(checkSpendLimitPriceable(rows, registryOnly, 5)).toEqual({ ok: false, unpricedModels: ["x/unknown"] })
    expect(checkSpendLimitPriceable(rows, { overrides: { "x/unknown": { input: 1, output: 1 } } }, 5)).toEqual({ ok: true })
  })
})
