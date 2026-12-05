import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

// The Pi build runs on Node: the scan must use no Bun global (Bun.spawn, Bun.Glob, Bun.which, Bun.env).
describe("the scan is portable to Node", () => {
  const sources = readdirSync(import.meta.dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "fixtures.ts")
  for (const name of sources) {
    test(`${name} uses no Bun global`, () => {
      expect(readFileSync(join(import.meta.dir, name), "utf8")).not.toMatch(/\bBun\./)
    })
  }
})
