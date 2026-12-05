/**
 * Differential test: the shared installer against its pre-refactor self (formulas.prerefactor.ts),
 * which is what beads, design and code-challenge ran before. Both run over every case of the
 * filesystem grid; see formulas-grid.ts.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { installFormulasBefore } from "./formulas.prerefactor.ts"
import { installFormulas } from "./formulas.ts"
import { type Fixture, type GridCase, gridCases, type Observed, rawError, runGrid } from "./formulas-grid.ts"

// 2040 cases, each building two small directory trees. Measured at load average 19 to 21: three runs
// took 82 s to 191 s. The time follows the machine's load more than the case count (the 2520-case grid
// before it took 104 s at load 24). The cap is for a loaded machine.
setDefaultTimeout(600_000)

const NAMES = ["alpha", "beta"]

function observe(run: () => { ok: boolean; text: string; copied: string[]; unchanged: string[] }): Observed {
  try {
    const result = run()
    return { raw: false, ok: result.ok, text: result.text, extra: `${result.copied.join(",")}|${result.unchanged.join(",")}` }
  } catch (error) {
    return rawError(error) ?? { raw: false, ok: false, text: String(error), extra: "threw" }
  }
}

const options = (fixture: Fixture, c: GridCase) => ({ workspace: fixture.repo, cwd: "/", names: NAMES, sourceDir: fixture.sourceDir, force: c.force })

describe.skipIf(process.getuid?.() === 0)("installFormulas against the pre-refactor installer", () => {
  test("agrees on every case of the filesystem grid", () => {
    const cases = gridCases()
    const mismatches = runGrid(
      cases,
      NAMES,
      {
        before: (fixture, c) => observe(() => installFormulasBefore(options(fixture, c))),
        now: (fixture, c) => observe(() => installFormulas(options(fixture, c))),
      },
      {
        beadsFile: "not a beads workspace: <root>/repo has no .beads/ (run bd init there first)",
        unwritable: (path, code, copied) => `cannot write formula destination (${code}): ${path}${copied.length > 0 ? `; already copied: ${copied.join(", ")}` : ""}`,
        unreadable: (path, code) => `shipped formula unreadable (${code}): ${path}`,
      },
    )
    if (process.env.GRID_DUMP) writeFileSync(process.env.GRID_DUMP, mismatches.join("\n"))
    console.log(`formulas grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
