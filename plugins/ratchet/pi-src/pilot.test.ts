import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateConfig } from "./config.ts"
import { pilotTable } from "./engine/pilot.ts"
import { resolveRigor } from "./engine/rigor.ts"
import type { ResultRow } from "./engine/rows.ts"
import { runPilot } from "./pilot.ts"

setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-pilot-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Fake harness: a noisy score from the rep, and optionally a model and usage per row. */
function harness(dir: string, withModel: boolean): string {
  const path = join(dir, "harness.sh")
  const model = withModel ? `,"model":"acme/unpriced","usage":{"input":1000,"output":100}` : ""
  writeFileSync(
    path,
    `#!/bin/sh
noise=$(( ($RATCHET_REP * 7 + 3) % 5 ))
printf '{"case":"%s","rep":%s,"metrics":{"score":%s}${model},"status":"ok"}\\n' "$RATCHET_CASE" "$RATCHET_REP" "$((10 + noise))" > "$RATCHET_OUT/results.jsonl"
`,
  )
  return `sh "${path}"`
}

/** Fake batch harness: reads the case ids from RATCHET_CASES_FILE, takes `delay` seconds per case and reports `wall_s` 0.1 per row. */
function batchHarness(dir: string, delay: string): string {
  const path = join(dir, "batch.sh")
  writeFileSync(
    path,
    `#!/bin/sh
while read -r id; do
  sleep ${delay}
  printf '{"case":"%s","rep":%s,"metrics":{"score":%s,"wall_s":0.1},"status":"ok"}\\n' "$id" "$RATCHET_REP" "$((10 + RATCHET_REP))" >> "$RATCHET_OUT/results.jsonl"
done < "$RATCHET_CASES_FILE"
`,
  )
  return `sh "${path}"`
}

const tenCases = Array.from({ length: 10 }, (_, i) => `c${i}`)

function config(dir: string, withModel: boolean, extra: Record<string, unknown> = {}) {
  const parsed = validateConfig({
    run: "p1",
    command: harness(dir, withModel),
    cases: ["default"],
    metrics: [{ name: "score", role: "target" }],
    change_paths: ["src/**"],
    rigor: "full",
    ...extra,
  })
  if (!parsed.ok) throw new Error(parsed.errors.join("; "))
  return parsed.config
}

describe("pilotTable", () => {
  const rows = (vals: number[]): ResultRow[] => vals.map((v, i) => ({ case: "default", rep: i, metrics: { score: v }, gates: {}, status: "ok" }))
  const presets = (["light", "medium", "full"] as const).map((name) => {
    const r = resolveRigor(name, {}, { metrics: [{ name: "score", role: "target" }], caseCount: 1, hasFinalCases: false })
    if (!r.ok) throw new Error("rigor")
    return { name, knobs: r.knobs }
  })
  const input = {
    runs: [rows([10, 12, 11]), rows([11, 13, 10])],
    metrics: [{ name: "score", role: "target" as const }],
    caseCount: 1,
    presets,
    maxRounds: 20,
    batch: false,
    wallPerExecutionS: 2,
    usdPerExecution: 0.01,
  }
  test("lists all three presets", () => {
    const table = pilotTable(input)
    expect(table.map((r) => r.preset)).toEqual(["light", "medium", "full"])
    expect(table[0]?.kind).toBe("min_effect")
    expect(table[1]?.threshold.score).toBeGreaterThan(0)
    expect(table[2]?.threshold.score).toBeGreaterThan(0)
  })
  test("the MDE falls with more reps", () => {
    const more = resolveRigor("full", { reps: 10 }, { metrics: [{ name: "score", role: "target" }], caseCount: 1, hasFinalCases: false })
    if (!more.ok) throw new Error("rigor")
    const five = pilotTable(input)[2]?.threshold.score as number
    const ten = pilotTable({ ...input, presets: [{ name: "full", knobs: more.knobs }] })[0]?.threshold.score as number
    expect(five).toBeGreaterThan(ten)
    expect(ten).toBeGreaterThan(0)
  })
  test("reports time and spend of a round and of a run", () => {
    const full = pilotTable(input)[2]
    expect(full?.executionsPerRound).toBe(5)
    expect(full?.roundSeconds).toBeCloseTo(10)
    expect(full?.runUsd).toBeCloseTo(0.05 * 20)
  })
  test("a batch of ten cases is one launch per rep and arm but ten rows of spend", () => {
    const cases = Array.from({ length: 10 }, (_, i) => `c${i}`)
    const rowsOf = (vals: number[]): ResultRow[] => cases.map((c, i) => ({ case: c, rep: 0, metrics: { score: (vals[i % vals.length] as number) + i }, gates: {}, status: "ok" }))
    const one = resolveRigor("medium", { reps: 1 }, { metrics: [{ name: "score", role: "target" }], caseCount: 10, hasFinalCases: false })
    if (!one.ok) throw new Error("rigor")
    const batchInput = { ...input, runs: [rowsOf([10, 12]), rowsOf([11, 13])], caseCount: 10, presets: [{ name: "medium" as const, knobs: { ...one.knobs, interleave: false, baselineRemeasureEvery: null } }] }
    const batched = pilotTable({ ...batchInput, batch: true })[0]
    const perCase = pilotTable({ ...batchInput, batch: false })[0]
    expect(batched?.executionsPerRound).toBe(1)
    expect(batched?.roundSeconds).toBeCloseTo(2)
    expect(batched?.roundUsd).toBeCloseTo(0.1)
    expect(perCase?.executionsPerRound).toBe(10)
    expect(perCase?.roundSeconds).toBeCloseTo(20)
    expect(perCase?.roundUsd).toBeCloseTo(0.1)
  })
  test("a round is as long as its launches run one after another, whatever the configured concurrency", () => {
    const light = resolveRigor("light", {}, { metrics: [{ name: "score", role: "target" }], caseCount: 1, hasFinalCases: false, concurrency: 4 })
    if (!light.ok) throw new Error("rigor")
    const knobs = { ...light.knobs, interleave: false, baselineRemeasureEvery: null }
    expect(knobs.concurrency).toBe(4)
    const row = pilotTable({ ...input, batch: true, wallPerExecutionS: 4, presets: [{ name: "light", knobs }] })[0]
    expect(row?.executionsPerRound).toBe(knobs.reps)
    expect(row?.roundSeconds).toBeCloseTo(knobs.reps * 4)
  })
  test("refuses a preset that cannot form an interval", () => {
    const one = resolveRigor("medium", { reps: 1 }, { metrics: [{ name: "score", role: "target" }], caseCount: 1, hasFinalCases: false })
    if (!one.ok) throw new Error("rigor")
    const row = pilotTable({ ...input, presets: [{ name: "medium", knobs: one.knobs }] })[0]
    expect(row?.ok).toBe(false)
    expect(row?.refusal).toContain("interval")
  })
})

describe("runPilot", () => {
  test("runs the baseline twice and returns the table for every preset", async () => {
    const dir = mkdtempSync(join(root, "a-"))
    mkdirSync(join(dir, "wt"))
    const result = await runPilot({ config: config(dir, false), cwd: join(dir, "wt"), runDir: join(dir, "run") })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.table.map((r) => r.preset)).toEqual(["light", "medium", "full"])
    expect(result.baselineMeans.score).toBeGreaterThan(9)
  })
  test("an unpriced model under max_usd fails the pilot and names the model", async () => {
    const dir = mkdtempSync(join(root, "b-"))
    mkdirSync(join(dir, "wt"))
    const result = await runPilot({ config: config(dir, true, { stop: { max_usd: 5 } }), cwd: join(dir, "wt"), runDir: join(dir, "run") })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.join(" ")).toContain("acme/unpriced")
  })
  test("a preview preset that cannot split is refused without aborting the pilot", async () => {
    const dir = mkdtempSync(join(root, "c-"))
    mkdirSync(join(dir, "wt"))
    const result = await runPilot({
      config: config(dir, false, { rigor: "light", cases: tenCases, overrides: { testFraction: 0.01 } }),
      cwd: join(dir, "wt"),
      runDir: join(dir, "run"),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const byPreset = Object.fromEntries(result.table.map((r) => [r.preset, r]))
    expect(byPreset.light?.ok).toBe(true)
    expect(byPreset.medium?.ok).toBe(true)
    expect(byPreset.full?.ok).toBe(false)
    expect(byPreset.full?.refusal).toContain("testFraction 0.01")
    expect(result.knobs.full).toBeUndefined()
  })
  test("the selected preset must be valid: an invalid one aborts the pilot before any measurement", async () => {
    const dir = mkdtempSync(join(root, "d-"))
    mkdirSync(join(dir, "wt"))
    const result = await runPilot({
      config: config(dir, false, { rigor: "full", cases: tenCases, overrides: { testFraction: 0.01 } }),
      cwd: join(dir, "wt"),
      runDir: join(dir, "run"),
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.join(" ")).toContain("full: testFraction 0.01")
    expect(existsSync(join(dir, "run"))).toBe(false)
  })
  test("the time estimate is the elapsed time of a launch, not the wall_s its rows report", async () => {
    const dir = mkdtempSync(join(root, "e-"))
    mkdirSync(join(dir, "wt"))
    const cases = ["a", "b", "c", "d", "e"]
    const result = await runPilot({
      config: config(dir, false, { rigor: "light", batch: true, cases, overrides: { reps: 1 }, command: batchHarness(dir, "0.2") }),
      cwd: join(dir, "wt"),
      runDir: join(dir, "run"),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Five cases of 0.2 s in one launch: the rows say 0.1 s each, the launch took at least 1 s.
    expect(result.wallPerExecutionS).toBeGreaterThanOrEqual(1)
    expect(result.table.find((r) => r.preset === "light")?.roundSeconds).toBeGreaterThanOrEqual(1)
  })

  test("a batch estimate scales the sampled launch to every case", async () => {
    const dir = mkdtempSync(join(root, "s-"))
    mkdirSync(join(dir, "wt"))
    const cases = Array.from({ length: 20 }, (_, i) => `c${i}`)
    const result = await runPilot({
      config: config(dir, false, { rigor: "light", batch: true, cases, overrides: { reps: 1 }, command: batchHarness(dir, "0.2") }),
      cwd: join(dir, "wt"),
      runDir: join(dir, "run"),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // The pilot runs 5 of the 20 cases at 0.2 s each (at least 1 s); a full batch takes at least 4 s.
    expect(result.wallPerExecutionS).toBeGreaterThanOrEqual(4)
  })
})
