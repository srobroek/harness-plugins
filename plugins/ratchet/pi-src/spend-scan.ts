/**
 * Reading result rows from a run directory, and the run's spend. Shared by the controller (which gates)
 * and the detached worker (which enforces the spend cap before each launch). No pi imports.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { ResultRow } from "./engine/rows.ts"
import { type PriceBook, totalSpend } from "./engine/spend.ts"

/** Rows of a results file; the latest row of a slot wins, so a rerun can replace a slot. */
export function readRows(file: string, dedupe = true): ResultRow[] {
  if (!existsSync(file)) return []
  const rows: ResultRow[] = []
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue
    try {
      rows.push(JSON.parse(line) as ResultRow)
    } catch {
      // A partial last line from a killed worker is ignored.
    }
  }
  if (!dedupe) return rows
  const bySlot = new Map<string, ResultRow>()
  for (const r of rows) bySlot.set(`${r.case}\u0000${r.rep}`, r)
  return [...bySlot.values()]
}

/** Every row ever written under a run directory, reruns included (each execution spent money). */
export function allRunRows(runDir: string): ResultRow[] {
  const all: ResultRow[] = []
  const scan = (dir: string) => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      const sub = join(dir, name)
      if (name === "arms" || name === "jobs" || !statSync(sub).isDirectory()) continue
      all.push(...readRows(join(sub, "results.jsonl"), false))
    }
  }
  scan(runDir)
  scan(join(runDir, "pilot"))
  return all
}

export function runSpend(runDir: string, book: PriceBook): { usd: number; unpriced: string[] } {
  const t = totalSpend(allRunRows(runDir), book)
  return { usd: t.usd, unpriced: t.unpricedModels }
}
