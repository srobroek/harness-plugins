/**
 * Differential test: Journeys' formula install against its pre-refactor self
 * (journeys-tool.prerefactor.ts) over every case of the shared filesystem grid.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { type GridCase, gridCases, LISTED_SOURCE_DIRS, normalize, type Observed, rawError, runGrid } from "@srobroek/opencode-lib/formulas-grid"
import { installFormulasBefore } from "./journeys-tool.prerefactor.ts"
import { installFormulas, REQUIRED_FORMULAS } from "./journeys-tool.ts"

// 3570 cases, each building two small directory trees. Measured at load average 19 to 21: two runs
// took 26 s and 137 s. The time follows the machine's load more than the case count (the 2520-case
// grid before it took 100 s at load 24). The cap is for a loaded machine.
setDefaultTimeout(600_000)

/**
 * The old preflight reported some raw filesystem errors as `ERROR <code>: <message>, <syscall> '<path>'`
 * text, with `-> '<dest>'` after a copy; the path is the first one quoted, as in the Error.
 */
const RAW_TEXT = /^ERROR (E[A-Z]+): [^,]*, (\w+) '([^']+)'(?: -> '([^']+)')?$/

function observe(run: () => { ok: boolean; text: string; copied?: number; unchanged?: number }): Observed {
  try {
    const result = run()
    const raw = RAW_TEXT.exec(result.text)
    if (raw) return { raw: true, code: raw[1] as string, path: raw[3], text: result.text, syscall: raw[2], dest: raw[4] }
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
    // Journeys lists the shipped directory, so it alone tells an unlistable one from a listable one.
    const cases = gridCases({ sourceDirs: LISTED_SOURCE_DIRS })
    const mismatches = runGrid(
      cases,
      REQUIRED_FORMULAS,
      {
        before: (fixture, c) => observe(() => installFormulasBefore(fixture.repo, c.force, "/", fixture.sourceDir)),
        now: (fixture, c) => observe(() => installFormulas(fixture.repo, c.force, "/", fixture.sourceDir)),
      },
      {
        beadsFile: "ERROR not a Beads workspace: <root>/repo",
        unwritable: (path, code, copied) => `ERROR cannot write formula destination: ${path} (${code})${copied.length > 0 ? `; already copied: ${copied.join(", ")}` : ""}`,
        // Both grid formulas are required ones, so the required wording.
        unreadable: (path, code) => `ERROR required formula missing or unsafe: ${path} (${code})`,
      },
      sourceReadFirst,
    )
    if (process.env.GRID_DUMP) writeFileSync(process.env.GRID_DUMP, mismatches.join("\n"))
    console.log(`journeys grid: ${cases.length} cases, ${mismatches.length} mismatches`)
    expect(mismatches.slice(0, 15)).toEqual([])
  })
})
