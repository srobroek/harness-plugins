import { afterAll, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { cleanup, temp } from "./fixtures.ts"
import { whichOnPath } from "./run.ts"

afterAll(cleanup)

test("whichOnPath resolves a relative PATH entry against the cwd it checked", () => {
  const root = temp()
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true })
  writeExecutable(join(root, "node_modules", ".bin", "faketool"), "#!/bin/sh\nexit 0\n")
  const cwd = process.cwd()
  const path = process.env.PATH
  try {
    process.chdir(root)
    process.env.PATH = `node_modules/.bin${path ? `:${path}` : ""}`
    const found = whichOnPath("faketool")
    expect(found).not.toBeNull()
    expect(isAbsolute(found as string)).toBe(true)
    process.chdir(cwd)
    expect(found as string).toContain(join("node_modules", ".bin", "faketool"))
  } finally {
    process.chdir(cwd)
    process.env.PATH = path
  }
})
