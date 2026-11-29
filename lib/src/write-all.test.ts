import { expect, test } from "bun:test"
import { WriteStalledError, writeAll } from "./write-all.ts"

test("writeAll loops over short writes", () => {
  const out: number[] = []
  writeAll((b, o, l) => {
    const n = Math.min(2, l)
    out.push(...b.slice(o, o + n))
    return n
  }, Uint8Array.from([1, 2, 3, 4, 5]))
  expect(out).toEqual([1, 2, 3, 4, 5])
})

test("writeAll throws WriteStalledError with the offset on a zero-byte write", () => {
  let calls = 0
  try {
    writeAll(() => (calls++ === 0 ? 3 : 0), new Uint8Array(5))
    throw new Error("expected throw")
  } catch (error) {
    expect(error).toBeInstanceOf(WriteStalledError)
    expect((error as WriteStalledError).offset).toBe(3)
    expect((error as WriteStalledError).total).toBe(5)
  }
})

test("writeAll writes nothing for empty input", () => {
  writeAll(() => {
    throw new Error("unexpected")
  }, new Uint8Array(0))
})
