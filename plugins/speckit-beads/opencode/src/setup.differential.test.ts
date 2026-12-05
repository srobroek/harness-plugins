/**
 * Differential test: speckit-beads' formula install against its pre-refactor self
 * (setup.prerefactor.ts) over every case of the shared filesystem grid.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { gridCases, type Observed, rawError, runGrid } from "@srobroek/opencode-lib/formulas-grid"
import { installFormulasBefore } from "./setup.prerefactor.ts"
import { FORMULAS, installFormulas } from "./setup.ts"

// 1020 cases, each building two small directory trees. Measured at load average 19 to 22: three runs
// took 18 s to 94 s. The time follows the machine's load more than the case count (the 1260-case grid
// before it took 24 s at load 24). The cap is for a loaded machine.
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
    const mismatches = runGrid(
      cases,
      FORMULAS,
      {
        before: (fixture) => observe(() => installFormulasBefore(fixture.repo, fixture.sourceDir)),
        now: (fixture) => observe(() => installFormulas(fixture.repo, fixture.sourceDir)),
      },
      {
        beadsFile: "formula destination is not a directory: <root>/repo/.beads/formulas",
        unwritable: (path, code, copied) => `cannot write formula destination (${code}): ${path}${copied.length > 0 ? `; already copied: ${copied.join(", ")}` : ""}`,
        unreadable: (path, code) => `required formula missing or unsafe: ${path} (${code})`,
      },
    )
    if (process.env.GRID_DUMP) writeFileSync(process.env.GRID_DUMP, mismatches.join("\n"))
    console.log(`speckit grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
