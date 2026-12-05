/**
 * Differential test: Journeys' formula install against its pre-refactor self
 * (journeys-tool.prerefactor.ts) over every case of the shared filesystem grid.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { type GridCase, gridCases, normalize, type Observed, rawError, runGrid } from "@srobroek/opencode-lib/formulas-grid"
import { installFormulasBefore } from "./journeys-tool.prerefactor.ts"
import { installFormulas, REQUIRED_FORMULAS } from "./journeys-tool.ts"

// 2520 cases, each building two small directory trees: measured at 269 s at load average 30, where
// the 810-case lib grid took 106 s against about 4 s idle, so about 10 s idle. The cap is for a loaded machine.
setDefaultTimeout(600_000)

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

/**
 * The one accepted deviation: when a formula's shipped file and its installed copy are both
 * unreadable, the old code read the copy first and failed on it; the shared installer reads the
 * shipped file first. Only that exact substitution, on the same formula, is let through.
 */
function sourceReadFirst(c: GridCase, before: Observed, now: Observed, roots: { before: string; now: string }): boolean {
  if (!before.raw || before.code !== "EACCES" || before.path === undefined || now.raw || now.ok) return false
  const oldPath = normalize(before.path, roots.before)
  const newText = normalize(now.text, roots.now)
  return [0, 1].some((index) => {
    if (c.sources[index] !== "unreadable" || c.destinations[index] !== "unreadable") return false
    const file = `${REQUIRED_FORMULAS[index]}.formula.toml`
    return oldPath === `<root>/repo/.beads/formulas/${file}` && newText === `ERROR required formula missing or unsafe: <root>/shipped/${file} (EACCES)`
  })
}

describe.skipIf(process.getuid?.() === 0)("journeys installFormulas against the pre-refactor installer", () => {
  test("agrees on every case of the filesystem grid", () => {
    const cases = gridCases()
    const mismatches = runGrid(
      cases,
      REQUIRED_FORMULAS,
      {
        before: (fixture, c) => observe(() => installFormulasBefore(fixture.repo, c.force, "/", fixture.sourceDir)),
        now: (fixture, c) => observe(() => installFormulas(fixture.repo, c.force, "/", fixture.sourceDir)),
      },
      sourceReadFirst,
    )
    if (process.env.GRID_DUMP) writeFileSync(process.env.GRID_DUMP, mismatches.join("\n"))
    console.log(`journeys grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
