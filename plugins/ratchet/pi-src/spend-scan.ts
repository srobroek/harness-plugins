/**
 * Reading result rows from a run directory, and the run's spend. Shared by the controller (which gates)
 * and the detached worker (which enforces the spend cap before each launch). No pi imports.
 */

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import type { ResultRow } from "./engine/rows.ts"
import { type PriceBook, priceRow, RunningSum, totalSpend } from "./engine/spend.ts"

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

const LEDGER = "spend.jsonl"

/**
 * Record rows that cost money in the run's spend ledger. The ledger is append-only: a rerun, a
 * remeasurement or an aborted execution never removes what an earlier execution spent.
 */
export function appendSpend(runDir: string, rows: readonly ResultRow[]): void {
  if (rows.length === 0) return
  mkdirSync(runDir, { recursive: true })
  const ledger = join(runDir, LEDGER)
  // An interrupted write can leave a complete last row without its newline; the meter already counted it, so keep it its own line.
  const prefix = endsWithoutNewline(ledger) ? "\n" : ""
  appendFileSync(ledger, prefix + rows.map((r) => `${JSON.stringify(r)}\n`).join(""))
}

function endsWithoutNewline(file: string): boolean {
  if (!existsSync(file)) return false
  const fd = openSync(file, "r")
  try {
    const size = fstatSync(fd).size
    if (size === 0) return false
    const last = Buffer.alloc(1)
    readSync(fd, last, 0, 1, size - 1)
    return last[0] !== 0x0a
  } finally {
    closeSync(fd)
  }
}

/** Reads the run's spend; each call returns the total as of now. */
export type SpendMeter = () => { usd: number; unpriced: string[] }

const roundUsd = (usd: number): number => Math.round(usd * 1e9) / 1e9

/**
 * A reader of the run's spend that reads each ledger row once. The spend is the larger of the ledger and
 * of the rows retained in result files, as `runSpend` computes it. The first read, and a read after the
 * ledger was replaced, shortened or deleted, scans the ledger and the retained result files in full, and
 * fixes the files' total there. The rows appended to the ledger after it are added as they arrive, so the
 * files only decide the spend while the ledger is still below them. A last line without its newline
 * counts as soon as it is a complete row, and is read again, once, when the newline is written.
 */
export function createSpendMeter(runDir: string, book: PriceBook): SpendMeter {
  const ledgerPath = join(runDir, LEDGER)
  let ino = -1
  let offset = 0
  let ledger = new RunningSum()
  let ledgerUnpriced = new Set<string>()
  let tail: ReturnType<typeof priceRow> | undefined
  let filesUsd = 0
  let filesUnpriced: string[] = []

  const priceLine = (line: string): ReturnType<typeof priceRow> | undefined => {
    if (line.trim() === "") return undefined
    try {
      return priceRow(JSON.parse(line) as ResultRow, book)
    } catch {
      return undefined
    }
  }

  const consume = (): void => {
    tail = undefined
    if (!existsSync(ledgerPath)) return
    const fd = openSync(ledgerPath, "r")
    try {
      const stat = fstatSync(fd)
      ino = stat.ino
      const buffer = Buffer.alloc(Math.max(0, stat.size - offset))
      const read = readSync(fd, buffer, 0, buffer.length, offset)
      const complete = buffer.subarray(0, read).lastIndexOf(0x0a) + 1
      for (const line of buffer.subarray(0, complete).toString("utf8").split("\n")) {
        const price = priceLine(line)
        if (price === undefined) continue
        if (price.kind === "unpriced") ledgerUnpriced.add(price.model)
        else ledger.add(price.usd)
      }
      offset += complete
      tail = priceLine(buffer.subarray(complete, read).toString("utf8"))
    } finally {
      closeSync(fd)
    }
  }

  const scanAll = (): void => {
    ino = -1
    offset = 0
    ledger = new RunningSum()
    ledgerUnpriced = new Set()
    consume()
    const files = totalSpend(allRunRows(runDir), book)
    filesUsd = files.usd
    filesUnpriced = files.unpricedModels
  }

  let started = false
  return () => {
    const stat = existsSync(ledgerPath) ? statSync(ledgerPath) : undefined
    const replaced = stat === undefined ? ino !== -1 : stat.ino !== ino || stat.size < offset
    if (!started || replaced) {
      scanAll()
      started = true
    } else consume()
    const ledgerUsd = roundUsd(ledger.totalWith(tail === undefined || tail.kind === "unpriced" ? 0 : tail.usd))
    const unpriced = new Set([...ledgerUnpriced, ...filesUnpriced])
    if (tail?.kind === "unpriced") unpriced.add(tail.model)
    return { usd: Math.max(ledgerUsd, filesUsd), unpriced: [...unpriced].sort() }
  }
}

/**
 * The run's spend by one full scan: the larger of the ledger and of the rows now on disk. The ledger
 * holds every execution, so it is never less than the files; the files only count when a writer did not
 * use it. The meter must agree with this after every append.
 */
export function runSpend(runDir: string, book: PriceBook): { usd: number; unpriced: string[] } {
  const ledger = totalSpend(readRows(join(runDir, LEDGER), false), book)
  const files = totalSpend(allRunRows(runDir), book)
  return { usd: Math.max(ledger.usd, files.usd), unpriced: [...new Set([...ledger.unpricedModels, ...files.unpricedModels])].sort() }
}
