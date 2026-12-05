import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ResultRow } from "./engine/rows.ts"
import type { PriceBook } from "./engine/spend.ts"
import { appendSpend, createSpendMeter, runSpend } from "./spend-scan.ts"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-spend-scan-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

let n = 0
const freshRunDir = (): string => {
  const dir = join(root, `r${n++}`)
  mkdirSync(dir, { recursive: true })
  return dir
}
const row = (rep: number, over: Partial<ResultRow> = {}): ResultRow => ({ case: "a", rep, metrics: {}, gates: {}, status: "ok", ...over })
const costed = (rep: number, usd: number): ResultRow => row(rep, { cost_usd: usd })
const modelled = (rep: number, model: string, input: number): ResultRow => row(rep, { model, usage: { input, output: 0 } })

describe("createSpendMeter", () => {
  test("a row appended after a read is added without pricing the earlier rows again", () => {
    const dir = freshRunDir()
    let lookups = 0
    const book: PriceBook = {
      registry: () => {
        lookups++
        return { input: 1_000_000, output: 0 }
      },
    }
    appendSpend(dir, [modelled(0, "p/m", 1), modelled(1, "p/m", 1)])
    const meter = createSpendMeter(dir, book)
    expect(meter().usd).toBeCloseTo(2)
    expect(lookups).toBe(2)
    appendSpend(dir, [modelled(2, "p/m", 1)])
    expect(meter().usd).toBeCloseTo(3)
    expect(meter().usd).toBeCloseTo(3)
    expect(lookups).toBe(3)
  })

  test("a partial last line counts once its newline is written", () => {
    const dir = freshRunDir()
    const meter = createSpendMeter(dir, {})
    appendFileSync(join(dir, "spend.jsonl"), `${JSON.stringify(costed(0, 1))}\n${JSON.stringify(costed(1, 2)).slice(0, 20)}`)
    expect(meter().usd).toBe(1)
    appendFileSync(join(dir, "spend.jsonl"), `${JSON.stringify(costed(1, 2)).slice(20)}\n`)
    expect(meter().usd).toBe(3)
  })

  test("a ledger that was replaced by a shorter one is read again from the start", () => {
    const dir = freshRunDir()
    appendSpend(dir, [costed(0, 5), costed(1, 5)])
    const meter = createSpendMeter(dir, {})
    expect(meter().usd).toBe(10)
    rmSync(join(dir, "spend.jsonl"))
    writeFileSync(join(dir, "spend.jsonl"), `${JSON.stringify(costed(0, 1))}\n`)
    expect(meter().usd).toBe(1)
  })

  test("a new meter after a restart reads the whole ledger", () => {
    const dir = freshRunDir()
    appendSpend(dir, [costed(0, 1), costed(1, 2)])
    expect(createSpendMeter(dir, {})().usd).toBe(3)
  })

  test("rows retained in result files count only while the ledger is below them, as a full scan counts", () => {
    const dir = freshRunDir()
    mkdirSync(join(dir, "v"))
    writeFileSync(join(dir, "v", "results.jsonl"), `${JSON.stringify(costed(0, 4))}\n`)
    appendSpend(dir, [costed(9, 1)])
    const meter = createSpendMeter(dir, {})
    expect(meter().usd).toBe(4)
    appendSpend(dir, [costed(10, 2)])
    expect(meter().usd).toBe(4)
    expect(runSpend(dir, {}).usd).toBe(4)
    appendSpend(dir, [costed(11, 2)])
    expect(meter().usd).toBe(5)
    expect(runSpend(dir, {}).usd).toBe(5)
  })

  test("a retained cost and a ledger agree with a full scan across a mix of sources after every append", () => {
    const dir = freshRunDir()
    mkdirSync(join(dir, "v"))
    mkdirSync(join(dir, "pilot", "p"), { recursive: true })
    const book: PriceBook = { overrides: { "p/priced": { input: 2, output: 0 } } }
    writeFileSync(join(dir, "v", "results.jsonl"), `${JSON.stringify(costed(0, 0.4))}\n${JSON.stringify(modelled(1, "p/priced", 500_000))}\n`)
    writeFileSync(join(dir, "pilot", "p", "results.jsonl"), `${JSON.stringify(modelled(2, "p/other", 3))}\n`)
    appendSpend(dir, [costed(9, 0.1)])
    const meter = createSpendMeter(dir, book)
    expect(meter()).toEqual(runSpend(dir, book))
    for (const batch of [[costed(10, 0.3)], [costed(11, 0.4), costed(12, 0.5)], [modelled(13, "p/priced", 1_000_000)], [costed(14, 3)]]) {
      appendSpend(dir, batch)
      expect(meter()).toEqual(runSpend(dir, book))
    }
    expect(meter().usd).toBeGreaterThan(5)
    expect(meter().unpriced).toEqual(["p/other"])
  })

  test("a complete last row without its newline counts at once and once only when the newline arrives", () => {
    const dir = freshRunDir()
    const meter = createSpendMeter(dir, {})
    const ledger = join(dir, "spend.jsonl")
    appendFileSync(ledger, `${JSON.stringify(costed(0, 1))}\n${JSON.stringify(costed(1, 2))}`)
    expect(meter().usd).toBe(3)
    expect(meter().usd).toBe(3)
    expect(runSpend(dir, {}).usd).toBe(3)
    appendFileSync(ledger, "\n")
    expect(meter().usd).toBe(3)
    appendFileSync(ledger, `${JSON.stringify(costed(2, 4))}`)
    expect(meter().usd).toBe(7)
    appendFileSync(ledger, "\n")
    expect(meter().usd).toBe(7)
  })

  test("appendSpend after an unterminated last row keeps both charges", () => {
    const dir = freshRunDir()
    const meter = createSpendMeter(dir, {})
    appendFileSync(join(dir, "spend.jsonl"), JSON.stringify(costed(0, 5)))
    expect(meter().usd).toBe(5)
    appendSpend(dir, [costed(1, 1)])
    expect(meter().usd).toBe(6)
    expect(runSpend(dir, {}).usd).toBe(6)
  })

  test("a complete last row without a newline is counted by a first read too", () => {
    const dir = freshRunDir()
    appendFileSync(join(dir, "spend.jsonl"), JSON.stringify(costed(0, 2)))
    expect(createSpendMeter(dir, {})().usd).toBe(2)
    expect(runSpend(dir, {}).usd).toBe(2)
  })

  test("a deleted ledger no longer counts for a live meter", () => {
    const dir = freshRunDir()
    appendSpend(dir, [costed(0, 5)])
    const meter = createSpendMeter(dir, {})
    expect(meter().usd).toBe(5)
    rmSync(join(dir, "spend.jsonl"))
    expect(meter().usd).toBe(0)
    expect(meter()).toEqual(runSpend(dir, {}))
    appendSpend(dir, [costed(1, 1)])
    expect(meter().usd).toBe(1)
  })

  test("thousands of small costs sum to what a full scan gives", () => {
    const dir = freshRunDir()
    const meter = createSpendMeter(dir, {})
    for (let i = 0; i < 20; i++) {
      appendSpend(dir, Array.from({ length: 100 }, (_, j) => costed(i * 100 + j, 0.1 + j * 1e-10)))
      expect(meter()).toEqual(runSpend(dir, {}))
    }
  })

  test("it matches a full scan after every append, models included", () => {
    const dir = freshRunDir()
    const book: PriceBook = { overrides: { "p/priced": { input: 2, output: 0 } } }
    const meter = createSpendMeter(dir, book)
    const batches = [[costed(0, 0.1)], [costed(1, 0.7), modelled(2, "p/priced", 1_000_000)], [modelled(3, "p/unknown", 5), costed(4, 0.2)]]
    for (const batch of batches) {
      appendSpend(dir, batch)
      expect(meter()).toEqual(runSpend(dir, book))
    }
    expect(meter().unpriced).toEqual(["p/unknown"])
  })
})
