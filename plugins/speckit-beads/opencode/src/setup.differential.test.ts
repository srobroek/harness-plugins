/**
 * Differential test: speckit-beads' formula install against its pre-refactor self
 * (setup.prerefactor.ts) over every case of the shared filesystem grid.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { gridCases, type Observed, rawError, runGrid } from "@srobroek/opencode-lib/formulas-grid"
import { installFormulasBefore } from "./setup.prerefactor.ts"
import { FORMULAS, installFormulas } from "./setup.ts"

// 1260 cases, each building two small directory trees: measured at 154 s at load average 30, where
// the 810-case lib grid took 106 s against about 4 s idle, so about 6 s idle. The cap is for a loaded machine.
setDefaultTimeout(600_000)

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
    const mismatches = runGrid(cases, FORMULAS, {
      before: (fixture) => observe(() => installFormulasBefore(fixture.repo, fixture.sourceDir)),
      now: (fixture) => observe(() => installFormulas(fixture.repo, fixture.sourceDir)),
    })
    if (process.env.GRID_DUMP) writeFileSync(process.env.GRID_DUMP, mismatches.join("\n"))
    console.log(`speckit grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
