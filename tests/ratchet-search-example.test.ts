/**
 * The ratchet-search example: its config is valid, its expected checksums match the reference, and its
 * harness runs once per case through the runner (no model) with the gate holding. A fast-but-wrong
 * change must fail the gate.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { referenceChecksum } from "../examples/ratchet-search/reference.mjs"
import { ALL_WORKLOADS, HOLDOUT, WORKLOADS } from "../examples/ratchet-search/workloads.mjs"
import { validateConfig } from "../plugins/ratchet/pi-src/config.ts"
import { resolveRigor } from "../plugins/ratchet/pi-src/engine/rigor.ts"
import { runMeasurement } from "../plugins/ratchet/pi-src/runner.ts"

const example = resolve(import.meta.dir, "..", "examples", "ratchet-search")
let tmp: string
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "ratchet-search-"))
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const raw = () => JSON.parse(readFileSync(join(example, "ratchet.config.json"), "utf8"))

describe("ratchet-search example", () => {
  test("the run config validates and splits 12 cases", () => {
    const parsed = validateConfig(raw())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const c = parsed.config
    expect(c.cases).toHaveLength(12)
    expect(c.metrics.filter((m) => m.role === "target").map((m) => m.name)).toEqual(["ops", "wall_s"])
    expect(c.metrics.find((m) => m.role === "guard")?.name).toBe("mem_units")
    expect(c.metrics.find((m) => m.role === "gate")?.name).toBe("checksum_ok")
    const rigor = resolveRigor(c.preset, c.overrides, { metrics: c.metrics, caseCount: c.cases.length, hasFinalCases: true, concurrency: c.concurrency })
    expect(rigor.ok).toBe(true)
    if (rigor.ok) expect(rigor.knobs.split.enabled).toBe(true)
  })

  test("expected.json matches the reference implementation", () => {
    const expected = JSON.parse(readFileSync(join(example, "expected.json"), "utf8"))
    for (const w of ALL_WORKLOADS) expect(expected[w.id]).toBe(referenceChecksum(w))
  })

  test("the holdout is frozen, disjoint from the cases and has expected checksums, so final_cases can run", () => {
    const parsed = validateConfig(raw())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.config.finalCases).toEqual(["f1", "f2"])
    expect(HOLDOUT.map((w) => w.id)).toEqual(parsed.config.finalCases)
    expect(parsed.config.cases.filter((c) => parsed.config.finalCases.includes(c))).toEqual([])
    expect(WORKLOADS.some((w) => parsed.config.finalCases.includes(w.id))).toBe(false)
    const expected = JSON.parse(readFileSync(join(example, "expected.json"), "utf8"))
    for (const id of parsed.config.finalCases) expect(typeof expected[id]).toBe("number")
    for (const file of ["workloads.mjs", "expected.json", "bench.mjs", "reference.mjs"]) expect(parsed.config.frozenPaths).toContain(file)
  })

  test("the harness runs the holdout cases and the gate holds", async () => {
    const dir = join(tmp, "holdout")
    cpSync(example, dir, { recursive: true })
    const c = raw()
    const m = await runMeasurement({ run: "t", command: c.command, runDir: mkdtempSync(join(tmp, "run-")), arms: [{ variant: "v", cwd: dir }], cases: c.final_cases, reps: 1, interleave: false, batch: false, timeoutMs: 60_000, concurrency: 2 })
    const rows = m.results.v ?? []
    expect(rows.map((r) => r.case).sort()).toEqual(["f1", "f2"])
    for (const r of rows) expect(r.gates.checksum_ok).toBe(true)
  })

  test("the config block of the manual is the example config, key for key", () => {
    const manual = readFileSync(resolve(import.meta.dir, "..", "plugins", "ratchet", "README.md"), "utf8")
    const block = /```jsonc\n(\{\n {2}"run": "search-tuning"[\s\S]*?\n\})\n```/.exec(manual)?.[1]
    expect(block).toBeDefined()
    const stripped = (block ?? "").split("\n").map((line) => line.replace(/\s\/\/ .*$/, "")).join("\n")
    expect(JSON.parse(stripped)).toEqual(raw())
  })

  const measure = async (dir: string) => {
    const c = raw()
    const m = await runMeasurement({ run: "t", command: c.command, runDir: mkdtempSync(join(tmp, "run-")), arms: [{ variant: "v", cwd: dir }], cases: c.cases, reps: 1, interleave: false, batch: false, timeoutMs: 60_000, concurrency: 4 })
    return m.results.v ?? []
  }

  test("the harness runs once per case and every gate holds", async () => {
    const dir = join(tmp, "base")
    cpSync(example, dir, { recursive: true })
    const rows = await measure(dir)
    expect(rows.map((r) => r.case).sort()).toEqual(raw().cases)
    for (const r of rows) {
      expect(r.gates.checksum_ok).toBe(true)
      expect(r.metrics.ops).toBeGreaterThan(0)
      expect(r.metrics.mem_units).toBeGreaterThan(0)
      expect(r.metrics.wall_s).toBeGreaterThan(0)
    }
  })

  test("the good levers cut work and the wrong one fails the gate", async () => {
    const base = await measure(join(tmp, "base"))
    const fast = join(tmp, "fast")
    cpSync(example, fast, { recursive: true })
    const edit = (file: string, from: string, to: string) => writeFileSync(join(fast, "src", file), readFileSync(join(fast, "src", file), "utf8").replace(from, to))
    edit("index.mjs", 'INDEX_KIND = "scan"', 'INDEX_KIND = "inverted"')
    const better = await measure(fast)
    const sum = (rows: typeof base) => rows.reduce((n, r) => n + (r.metrics.ops as number), 0)
    expect(sum(better)).toBeLessThan(sum(base) / 5)
    expect(better.every((r) => r.gates.checksum_ok === true)).toBe(true)
    edit("rank.mjs", "TOP_K = 10", "TOP_K = 5")
    const wrong = await measure(fast)
    expect(wrong.some((r) => r.gates.checksum_ok === false)).toBe(true)
  }, 60_000)
})
