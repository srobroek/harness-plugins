/**
 * Differential test: speckit-beads' formula install against its pre-refactor self
 * (setup.prerefactor.ts) over every case of the shared filesystem grid.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { buildFixture, describeCase, gridCases, mismatch, type Observed, rawError, snapshot } from "@srobroek/opencode-lib/formulas-grid"
import { installFormulasBefore } from "./setup.prerefactor.ts"
import { FORMULAS, installFormulas } from "./setup.ts"

// About 800 cases, each building two small directory trees: measured at a few seconds.
setDefaultTimeout(120_000)

function observe(run: () => string[]): Observed {
  try {
    const copied = run()
    return { raw: false, ok: true, text: copied.join(", "), extra: "" }
  } catch (error) {
    return rawError(error) ?? { raw: false, ok: false, text: error instanceof Error ? error.message : String(error), extra: "" }
  }
}

describe.skipIf(process.getuid?.() === 0)("speckit-beads installFormulas against the pre-refactor installer", () => {
  test("agrees on every case of the filesystem grid", () => {
    // Speckit has no force option, so one value of it covers the grid.
    const cases = gridCases({ forces: [false] })
    const mismatches: string[] = []
    for (const c of cases) {
      const before = buildFixture(c, FORMULAS)
      const now = buildFixture(c, FORMULAS)
      try {
        const old = observe(() => installFormulasBefore(before.repo, before.sourceDir))
        const current = observe(() => installFormulas(now.repo, now.sourceDir))
        const reason = mismatch(old, current, { before: before.root, now: now.root })
        if (reason !== undefined) mismatches.push(`${describeCase(c)}: ${reason}`)
        else if (!old.raw && snapshot(before.repo).split(before.root).join("<root>") !== snapshot(now.repo).split(now.root).join("<root>"))
          mismatches.push(`${describeCase(c)}: the install left different files behind`)
      } finally {
        before.dispose()
        now.dispose()
      }
    }
    if (process.env.GRID_DUMP) writeFileSync(process.env.GRID_DUMP, mismatches.join("\n"))
    console.log(`speckit grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
