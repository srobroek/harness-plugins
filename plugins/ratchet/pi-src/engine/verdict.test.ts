import { describe, expect, test } from "bun:test"
import { targetVerdict } from "./verdict.ts"

describe("targetVerdict", () => {
  const rounding = 0.1 + 0.2 - 0.3
  test("a zero-spread interval that is rounding only is flat in both directions", () => {
    expect(rounding).toBeGreaterThan(0)
    expect(targetVerdict({ lower: rounding, upper: rounding }, rounding, 0, 0.3)).toBe("flat")
    expect(targetVerdict({ lower: -rounding, upper: -rounding }, -rounding, 0, 0.3)).toBe("flat")
  })
  test("a point delta that is rounding only is flat", () => {
    expect(targetVerdict(null, rounding, 0, 0.3)).toBe("flat")
    expect(targetVerdict(null, -rounding, 0, 0.3)).toBe("flat")
  })
  test("a real difference is up or down", () => {
    expect(targetVerdict({ lower: 0.01, upper: 0.02 }, 0.015, 0, 0.3)).toBe("up")
    expect(targetVerdict({ lower: -0.02, upper: -0.01 }, -0.015, 0, 0.3)).toBe("down")
    expect(targetVerdict({ lower: -0.01, upper: 0.02 }, 0.005, 0, 0.3)).toBe("flat")
    expect(targetVerdict(null, 0.05, 0.01, 0.3)).toBe("up")
    expect(targetVerdict(null, -0.05, 0.01, 0.3)).toBe("down")
    expect(targetVerdict(null, 0.005, 0.01, 0.3)).toBe("flat")
  })
})
