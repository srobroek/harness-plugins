import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

// The delivery docs must not tie remote-host work to the owner-only `crew=` grant.
const DELIVERY = path.resolve(import.meta.dir, "../plugins/delivery")
const FILES = ["README.md", "common/agents/orchestrator.pi.md", "pi/README.md", "pi/agents/orchestrator.md"]

describe("delivery remote-host wording", () => {
  for (const file of FILES) {
    const text = readFileSync(path.join(DELIVERY, file), "utf8")
    test(`${file} does not depend on crew=`, () => {
      expect(text).not.toContain("crew=")
    })
    test(`${file} names ssh for arch-specific commands`, () => {
      expect(text).toMatch(/over ssh/)
    })
  }
})
