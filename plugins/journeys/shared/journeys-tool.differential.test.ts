/**
 * Differential test: Journeys' formula install against its pre-refactor self
 * (journeys-tool.prerefactor.ts) over every case of the shared filesystem grid.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { buildFixture, describeCase, gridCases, mismatch, type Observed, rawError, snapshot } from "@srobroek/opencode-lib/formulas-grid"
import { installFormulasBefore } from "./journeys-tool.prerefactor.ts"
import { installFormulas, REQUIRED_FORMULAS } from "./journeys-tool.ts"

// About 1600 cases, each building two small directory trees: measured at under ten seconds.
setDefaultTimeout(120_000)

/** The old preflight reported some raw filesystem errors as `ERROR <code>: ...` text. */
const RAW_TEXT = /^ERROR (E[A-Z]+): .*'([^']+)'$/

function observe(run: () => { ok: boolean; text: string; copied?: number; unchanged?: number }): Observed {
  try {
    const result = run()
    const raw = RAW_TEXT.exec(result.text)
    if (raw) return { raw: true, code: raw[1] as string, path: raw[2], text: result.text }
    return { raw: false, ok: result.ok, text: result.text, extra: `${result.copied}|${result.unchanged}` }
  } catch (error) {
    return rawError(error) ?? { raw: false, ok: false, text: String(error), extra: "threw" }
  }
}

describe.skipIf(process.getuid?.() === 0)("journeys installFormulas against the pre-refactor installer", () => {
  test("agrees on every case of the filesystem grid", () => {
    const cases = gridCases({ sourceDirs: [true, false] })
    const mismatches: string[] = []
    for (const c of cases) {
      const before = buildFixture(c, REQUIRED_FORMULAS)
      const now = buildFixture(c, REQUIRED_FORMULAS)
      try {
        const old = observe(() => installFormulasBefore(before.repo, c.force, "/", before.sourceDir))
        const current = observe(() => installFormulas(now.repo, c.force, "/", now.sourceDir))
        const reason = mismatch(old, current, { before: before.root, now: now.root })
        // The old code read the destination before the shipped file, so when both are unreadable it
        // named the destination; the shared installer reads the shipped file first. Either names a
        // real unreadable path with its code, so only that one difference is let through.
        const bothUnreadable = [0, 1].some((index) => c.sources[index] === "unreadable" && c.destinations[index] === "unreadable")
        if (bothUnreadable && reason?.startsWith("refusal lacks the path") && !current.raw && !current.ok) continue
        if (reason !== undefined) mismatches.push(`${describeCase(c)}: ${reason}`)
        else if (!old.raw && snapshot(before.repo).split(before.root).join("<root>") !== snapshot(now.repo).split(now.root).join("<root>"))
          mismatches.push(`${describeCase(c)}: the install left different files behind`)
      } finally {
        before.dispose()
        now.dispose()
      }
    }
    if (process.env.GRID_DUMP) writeFileSync(process.env.GRID_DUMP, mismatches.join("\n"))
    console.log(`journeys grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
