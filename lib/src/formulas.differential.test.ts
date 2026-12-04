/**
 * Differential test: the shared installer against its pre-refactor self (formulas.prerefactor.ts),
 * which is what beads, design and code-challenge ran before. Both run over every case of the
 * filesystem grid; see formulas-grid.ts.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { installFormulasBefore } from "./formulas.prerefactor.ts"
import { installFormulas } from "./formulas.ts"
import { buildFixture, describeCase, gridCases, mismatch, type Observed, rawError, snapshot } from "./formulas-grid.ts"

// About 800 cases, each building two small directory trees: measured at a few seconds.
setDefaultTimeout(120_000)

const NAMES = ["alpha", "beta"]

function observe(run: () => { ok: boolean; text: string; copied: string[]; unchanged: string[] }): Observed {
  try {
    const result = run()
    return { raw: false, ok: result.ok, text: result.text, extra: `${result.copied.join(",")}|${result.unchanged.join(",")}` }
  } catch (error) {
    return rawError(error) ?? { raw: false, ok: false, text: String(error), extra: "threw" }
  }
}

describe.skipIf(process.getuid?.() === 0)("installFormulas against the pre-refactor installer", () => {
  test("agrees on every case of the filesystem grid", () => {
    const cases = gridCases()
    const mismatches: string[] = []
    for (const c of cases) {
      const before = buildFixture(c, NAMES)
      const now = buildFixture(c, NAMES)
      try {
        const options = (fixture: typeof before) => ({ workspace: fixture.repo, cwd: "/", names: NAMES, sourceDir: fixture.sourceDir, force: c.force })
        const old = observe(() => installFormulasBefore(options(before)))
        const current = observe(() => installFormulas(options(now)))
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
    console.log(`formulas grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
