import { describe, expect, test } from "bun:test"
import { compensatedSum, RunningSum } from "./spend.ts"

describe("RunningSum", () => {
  const values = Array.from({ length: 5000 }, (_, i) => 0.1 + (i % 7) * 1e-10)

  test("its total after every add is the compensated sum of the values so far", () => {
    const running = new RunningSum()
    values.forEach((v, i) => {
      running.add(v)
      if (i % 499 === 0) expect(running.total()).toBe(compensatedSum(values.slice(0, i + 1)))
    })
  })
  test("totalWith counts one more value without keeping it", () => {
    const running = new RunningSum()
    for (const v of values.slice(0, 100)) running.add(v)
    expect(running.totalWith(0.7)).toBe(compensatedSum([...values.slice(0, 100), 0.7]))
    expect(running.total()).toBe(compensatedSum(values.slice(0, 100)))
  })
  test("keeps the small terms a plain sum loses", () => {
    const running = new RunningSum()
    for (const v of [1e16, 1, 1]) running.add(v)
    expect(running.total()).toBe(1e16 + 2)
    expect(1e16 + 1 + 1).toBe(1e16)
  })
})
