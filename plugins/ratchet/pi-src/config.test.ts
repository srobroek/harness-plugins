import { describe, expect, test } from "bun:test"
import { MAX_TIMEOUT_S, validateConfig } from "./config.ts"

const raw = (over: Record<string, unknown> = {}) => ({
  run: "r1",
  command: "sh bench.sh",
  change_paths: ["src/**"],
  metrics: [{ name: "score", role: "target", direction: "higher" }],
  ...over,
})
const errorsOf = (over: Record<string, unknown>): string[] => {
  const r = validateConfig(raw(over))
  if (r.ok) throw new Error("expected the config to be refused")
  return r.errors
}

describe("validateConfig NUL bytes", () => {
  test("726b.2#13: refuses a NUL byte in the goal or the command, which would throw at spawn", () => {
    expect(errorsOf({ goal: "make it\0faster" }).join()).toContain("goal")
    expect(errorsOf({ command: "echo \0" }).join()).toContain("command")
    expect(validateConfig(raw({ goal: "make it faster" })).ok).toBe(true)
  })
})

describe("validateConfig timeout_s", () => {
  test("accepts the largest delay a timer can hold", () => {
    const r = validateConfig(raw({ timeout_s: MAX_TIMEOUT_S }))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.config.timeoutMs).toBeLessThanOrEqual(2 ** 31 - 1)
  })

  test("refuses a timeout whose delay overflows a Node timer", () => {
    expect(errorsOf({ timeout_s: 2147484 }).join()).toContain("timeout_s")
    expect(errorsOf({ timeout_s: Number.POSITIVE_INFINITY }).join()).toContain("timeout_s")
  })
})

describe("validateConfig batch case ids", () => {
  const guard = { name: "size", role: "guard", budget: "5%" }
  test("refuses a newline in a case or final-case id in batch mode", () => {
    expect(errorsOf({ batch: true, cases: ["a\nb"] }).join()).toContain("cases")
    expect(errorsOf({ batch: true, cases: ["a\rb"] }).join()).toContain("cases")
    expect(errorsOf({ batch: true, cases: ["a"], final_cases: ["b\nc"] }).join()).toContain("final_cases")
  })

  test("a newline is no problem when each case is its own launch", () => {
    expect(validateConfig(raw({ cases: ["a\nb"] })).ok).toBe(true)
    expect(validateConfig(raw({ batch: true, cases: ["a", "b"], metrics: [...raw().metrics, guard] })).ok).toBe(true)
  })
})

describe("validateConfig guard budget", () => {
  const withBudget = (budget: unknown) => ({ metrics: [{ name: "score", role: "target" }, { name: "size", role: "guard", budget }] })

  test.each([
  { label: "false", budget: false },
  { label: "null", budget: null },
  { label: "{}", budget: {} },
  { label: "[]", budget: [] },
  { label: "true", budget: true },
])("returns a field error for a budget of $label", ({ budget }) => {
    const errors = (() => {
      try {
        return errorsOf(withBudget(budget))
      } catch (e) {
        throw new Error(`validateConfig did not return a field error: ${String(e)}`)
      }
    })()
    expect(errors.join()).toContain("metric size")
  })

  test("still accepts a percentage and a number", () => {
    expect(validateConfig(raw(withBudget("5%"))).ok).toBe(true)
    expect(validateConfig(raw(withBudget(0.2))).ok).toBe(true)
  })
})
