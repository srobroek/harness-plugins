import { describe, expect, test } from "bun:test"
import {
  dict,
  failedGates,
  invalidatesResults,
  missingSlots,
  parseErrorRows,
  parseResultRows,
  perCaseMeans,
  type ResultRow,
  type RowIssue,
  rowFromMetricLines,
  withWallSeconds,
} from "./rows.ts"

const slots = [
  { case: "a", rep: 0 },
  { case: "a", rep: 1 },
  { case: "b", rep: 0 },
]
const line = (o: object) => JSON.stringify(o)
const ok = (c: string, rep: number, metrics: Record<string, number> = {}): ResultRow => ({
  case: c,
  rep,
  metrics,
  gates: {},
  status: "ok",
})

describe("parseResultRows", () => {
  test("accepts a valid row with every optional field", () => {
    const text = line({
      case: "a",
      rep: 0,
      metrics: { pass: 1, latency_s: 2.4 },
      gates: { schema_valid: true },
      model: "anthropic/claude-sonnet-5",
      usage: { input: 1830, output: 212 },
      cost_usd: null,
      status: "ok",
    })
    const { rows, issues } = parseResultRows(text, slots)
    expect(issues).toEqual([])
    expect(rows).toEqual([
      {
        case: "a",
        rep: 0,
        metrics: { pass: 1, latency_s: 2.4 },
        gates: { schema_valid: true },
        model: "anthropic/claude-sonnet-5",
        usage: { input: 1830, output: 212 },
        cost_usd: null,
        status: "ok",
      },
    ])
  })

  test("defaults gates and status, and skips blank lines", () => {
    const { rows, issues } = parseResultRows(`\n${line({ case: "b", rep: 0, metrics: { x: 1 } })}\n\n`, slots)
    expect(issues).toEqual([])
    expect(rows[0]).toMatchObject({ gates: {}, status: "ok" })
  })

  test("accepts truncated status", () => {
    const { rows } = parseResultRows(line({ case: "a", rep: 0, metrics: {}, status: "truncated" }), slots)
    expect(rows[0]?.status).toBe("truncated")
  })

  test("rejects an unscheduled slot", () => {
    const { rows, issues } = parseResultRows(line({ case: "zzz", rep: 0, metrics: { x: 1 } }), slots)
    expect(rows).toEqual([])
    expect(issues.map((i) => i.code)).toEqual(["unscheduled_slot"])
    const bad = parseResultRows(line({ case: "a", rep: 7, metrics: { x: 1 } }), slots)
    expect(bad.issues.map((i) => i.code)).toEqual(["unscheduled_slot"])
  })

  test("rejects a duplicate slot and keeps the first row", () => {
    const text = [line({ case: "a", rep: 0, metrics: { x: 1 } }), line({ case: "a", rep: 0, metrics: { x: 2 } })].join(
      "\n",
    )
    const { rows, issues } = parseResultRows(text, slots)
    expect(rows.map((r) => r.metrics.x)).toEqual([1])
    expect(issues).toEqual([{ line: 2, code: "duplicate_slot", detail: "case a rep 0 appears twice" }])
  })

  test.each([
    ["string metric", { case: "a", rep: 0, metrics: { x: "1" } }, "non_numeric_metric"],
    ["boolean metric", { case: "a", rep: 0, metrics: { x: true } }, "non_numeric_metric"],
    ["null metric", { case: "a", rep: 0, metrics: { x: null } }, "non_numeric_metric"],
    ["metrics not an object", { case: "a", rep: 0, metrics: [1] }, "bad_metrics"],
    ["missing metrics", { case: "a", rep: 0 }, "bad_metrics"],
    ["numeric gate", { case: "a", rep: 0, metrics: {}, gates: { g: 1 } }, "non_boolean_gate"],
    ["gates not an object", { case: "a", rep: 0, metrics: {}, gates: true }, "bad_gates"],
    ["empty case", { case: "", rep: 0, metrics: {} }, "bad_case"],
    ["negative rep", { case: "a", rep: -1, metrics: {} }, "bad_rep"],
    ["fractional rep", { case: "a", rep: 0.5, metrics: {} }, "bad_rep"],
    ["bad status", { case: "a", rep: 0, metrics: {}, status: "error" }, "bad_status"],
    ["bad model", { case: "a", rep: 0, metrics: {}, model: 3 }, "bad_model"],
    ["bad usage", { case: "a", rep: 0, metrics: {}, usage: { input: "x" } }, "bad_usage"],
    ["negative cost", { case: "a", rep: 0, metrics: {}, cost_usd: -1 }, "bad_cost"],
  ])("rejects %s", (_name, row, code) => {
    const { rows, issues } = parseResultRows(line(row), slots)
    expect(rows).toEqual([])
    expect(issues.map((i) => i.code)).toEqual([code as never])
  })

  test("reports invalid JSON and non-object rows with their line numbers", () => {
    const { issues } = parseResultRows(`{nope\n[1]\n"s"`, slots)
    expect(issues.map((i) => [i.line, i.code])).toEqual([
      [1, "invalid_json"],
      [2, "not_object"],
      [3, "not_object"],
    ])
  })
})

describe("parseErrorRows", () => {
  test("accepts rows with a class and an optional message", () => {
    const { rows, issues } = parseErrorRows(line({ case: "a", rep: 1, class: "timeout", message: "30s" }), slots)
    expect(issues).toEqual([])
    expect(rows).toEqual([{ case: "a", rep: 1, class: "timeout", message: "30s" }])
  })

  test("rejects a missing class and an unscheduled slot", () => {
    const text = [line({ case: "a", rep: 0 }), line({ case: "q", rep: 0, class: "x" })].join("\n")
    const { rows, issues } = parseErrorRows(text, slots)
    expect(rows).toEqual([])
    expect(issues.map((i) => i.code)).toEqual(["bad_class", "unscheduled_slot"])
  })
})

describe("missingSlots", () => {
  test("a slot with only an error row is missing", () => {
    expect(missingSlots(slots, [ok("a", 0), ok("b", 0)])).toEqual([{ case: "a", rep: 1 }])
  })

  test("returns nothing when every slot is scored", () => {
    expect(missingSlots(slots, [ok("a", 0), ok("a", 1), ok("b", 0)])).toEqual([])
  })
})

describe("rowFromMetricLines", () => {
  const slot = { case: "default", rep: 2 }

  test("reads METRIC and GATE lines from mixed output", () => {
    const out = [
      "building...",
      "METRIC wall_ms=12.5",
      "  METRIC size_kb = 300 ",
      "GATE tests=pass",
      "GATE lint=fail",
      "noise",
    ].join("\n")
    const { row, issues } = rowFromMetricLines(out, slot, 0)
    expect(issues).toEqual([])
    expect(row).toEqual({
      case: "default",
      rep: 2,
      metrics: { wall_ms: 12.5, size_kb: 300 },
      gates: { tests: true, lint: false, exit_ok: true },
      status: "ok",
    })
  })

  test("a non-zero exit code makes exit_ok false", () => {
    expect(rowFromMetricLines("", slot, 3).row.gates).toEqual({ exit_ok: false })
  })

  test("a later line for the same name wins, and CRLF is tolerated", () => {
    const { row } = rowFromMetricLines("METRIC a=1\r\nMETRIC a=2\r\n", slot, 0)
    expect(row.metrics).toEqual({ a: 2 })
  })

  test("a non-numeric or non-finite value is an issue and is skipped", () => {
    const { row, issues } = rowFromMetricLines("METRIC a=fast\nMETRIC b=NaN\nMETRIC c=Infinity\nMETRIC d=1e3", slot, 0)
    expect(row.metrics).toEqual({ d: 1000 })
    expect(issues.map((i) => [i.line, i.code])).toEqual([
      [1, "non_numeric_metric"],
      [2, "non_numeric_metric"],
      [3, "non_numeric_metric"],
    ])
  })

  test("does not treat lines that merely contain METRIC as metrics", () => {
    expect(rowFromMetricLines("see METRIC a=1\nMETRICS a=1", slot, 0).row.metrics).toEqual({})
  })
})

describe("withWallSeconds", () => {
  test("adds wall_s", () => {
    expect(withWallSeconds(ok("a", 0, { x: 1 }), 4).metrics).toEqual({ x: 1, wall_s: 4 })
  })

  test("a reported wall_s wins and the input is not mutated", () => {
    const row = ok("a", 0, { x: 1 })
    expect(withWallSeconds(ok("a", 0, { wall_s: 9 }), 4).metrics.wall_s).toBe(9)
    withWallSeconds(row, 4)
    expect(row.metrics).toEqual({ x: 1 })
  })
})

describe("perCaseMeans", () => {
  test("averages each metric over the reps of each case", () => {
    const means = perCaseMeans([ok("a", 0, { x: 1, y: 10 }), ok("a", 1, { x: 3, y: 20 }), ok("b", 0, { x: 5 })])
    expect(means).toEqual({ a: { x: 2, y: 15 }, b: { x: 5 } })
  })

  test("a metric missing from a rep is averaged over the reps that have it", () => {
    expect(perCaseMeans([ok("a", 0, { x: 1 }), ok("a", 1, {})])).toEqual({ a: { x: 1 } })
  })

  test("is empty for no rows", () => {
    expect(perCaseMeans([])).toEqual({})
  })
})

describe("failedGates", () => {
  test("lists each gate that is false in any row, once, sorted", () => {
    const row = (gates: Record<string, boolean>): ResultRow => ({ ...ok("a", 0), gates })
    expect(failedGates([row({ b: false, a: true }), row({ b: false, a: false })])).toEqual(["a", "b"])
    expect(failedGates([row({ a: true })])).toEqual([])
  })
})

describe("failedGates with configured gates", () => {
  const row = (gates: Record<string, boolean>): ResultRow => ({ ...ok("a", 0), gates })

  test("a configured gate that a scored row omits fails", () => {
    expect(failedGates([row({ a: true }), row({})], ["a"])).toEqual(["a"])
    expect(failedGates([row({ a: true, b: true })], ["a", "b"])).toEqual([])
  })
})

describe("reserved-looking names are plain keys", () => {
  test("a case named constructor round-trips and does not touch Object", () => {
    const reserved = ["constructor", "__proto__", "toString", "hasOwnProperty"]
    const scheduled = reserved.map((c) => ({ case: c, rep: 0 }))
    const text = reserved
      .map((c) => `{"case":"${c}","rep":0,"metrics":{"constructor":2,"__proto__":4,"toString":6},"gates":{"constructor":true}}`)
      .join("\n")
    const parsed = parseResultRows(text, scheduled)
    expect(parsed.issues).toEqual([])
    expect(parsed.rows.map((r) => r.case)).toEqual(reserved)
    const means = perCaseMeans(parsed.rows)
    expect(Object.keys(means).sort()).toEqual([...reserved].sort())
    for (const c of reserved) {
      expect(Object.getOwnPropertyDescriptor(means[c], "constructor")?.value).toBe(2)
      expect(Object.getOwnPropertyDescriptor(means[c], "__proto__")?.value).toBe(4)
      expect(Object.getOwnPropertyDescriptor(means[c], "toString")?.value).toBe(6)
    }
    // The shared prototypes are untouched, and a second call is independent of the first.
    expect(typeof Object.prototype.constructor).toBe("function")
    expect(Object.keys(Object.prototype)).toEqual([])
    expect(perCaseMeans(parsed.rows)).toEqual(means)
  })

  test("METRIC and GATE lines with reserved names, and wall_s, are plain keys", () => {
    const { row } = rowFromMetricLines("METRIC constructor=3\nGATE __proto__=pass", { case: "a", rep: 0 }, 0)
    expect(Object.getOwnPropertyDescriptor(row.metrics, "constructor")?.value).toBe(3)
    expect(Object.getOwnPropertyDescriptor(row.gates, "__proto__")?.value).toBe(true)
    const timed = withWallSeconds(row, 1.5)
    expect(Object.getOwnPropertyDescriptor(timed.metrics, "constructor")?.value).toBe(3)
    expect(Object.getPrototypeOf(timed.metrics)).toBeNull()
    expect(Object.getPrototypeOf(dict<number>())).toBeNull()
  })
})

describe("invalidatesResults", () => {
  const issue = (code: RowIssue["code"]): RowIssue => ({ line: 1, code, detail: "" })
  test("a duplicate slot or a malformed line makes the file untrustworthy", () => {
    for (const code of ["duplicate_slot", "invalid_json", "not_object", "bad_metrics", "bad_case"] as const) expect(invalidatesResults([issue(code)])).toBe(true)
  })
  test("a row for an unscheduled slot does not", () => {
    expect(invalidatesResults([issue("unscheduled_slot")])).toBe(false)
    expect(invalidatesResults([])).toBe(false)
  })
})
