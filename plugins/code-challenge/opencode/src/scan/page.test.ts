import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import { cleanup, exited, fakeExec, RUFF_HIT, temp, withTools } from "./fixtures.ts"
import { type Candidate, detectLanguages, formatScan, interleave, pageCandidates, readScanView, registerScanTool, SCAN_TOOL, type ScanReport, targetOf } from "./index.ts"
import { runScan } from "./run.ts"

afterAll(cleanup)

const hit = (file: string | null, rule = "r", lens: Candidate["lens"] = "dead-code", line = 1): Candidate => ({
  lens,
  tool: "t",
  rule,
  file,
  line,
  message: "m",
  ruleEnabledInRepo: null,
})

/** 300 candidates in `aaa`, then 3 each in `plugins/beads`, `plugins/delivery` and `lib/src`, sorted by file as runScan leaves them. */
function crowded(): Candidate[] {
  return [
    ...Array.from({ length: 300 }, (_, i) => hit(`aaa/x${String(i).padStart(3, "0")}.ts`, "big", "dead-code")),
    ...Array.from({ length: 3 }, (_, i) => hit(`lib/src/a${i}.ts`, "small", "performance")),
    ...Array.from({ length: 3 }, (_, i) => hit(`plugins/beads/a${i}.py`, "PERF401", "performance")),
    ...Array.from({ length: 3 }, (_, i) => hit(`plugins/delivery/opencode/a${i}.ts`, "small", "simplification")),
    hit(null, "orphan", "dead-code"),
    hit("top.ts", "small", "dead-code"),
  ].sort((a, b) => (a.file ?? "").localeCompare(b.file ?? ""))
}

const report = (candidates: Candidate[]): ScanReport => ({
  root: "/r",
  languages: ["ts", "python"],
  depth: "standard",
  candidates,
  coverage: [],
  timings: [],
  rawDir: null,
})

describe("targetOf", () => {
  test("is the first two directory segments, or a marker for a root file and a missing file", () => {
    expect(targetOf("plugins/beads/opencode/src/a.ts")).toBe("plugins/beads")
    expect(targetOf("lib/src/a.ts")).toBe("lib/src")
    expect(targetOf("scripts/build.ts")).toBe("scripts")
    expect(targetOf("top.ts")).toBe(".")
    expect(targetOf(null)).toBe("(no file)")
  })
})

describe("the summary", () => {
  test("states languages and selection counts first, then totals per target, lens and rule", () => {
    const parsed = JSON.parse(formatScan(report(crowded())))
    expect(Object.keys(parsed).slice(0, 5)).toEqual(["root", "languages", "depth", "selection", "totals"])
    expect(parsed.languages).toEqual(["ts", "python"])
    expect(parsed.selection).toMatchObject({ total: 311, matched: 311, page: 1, pageSize: 100, pages: 4, returned: 100, nextPage: 2 })
    expect(parsed.totals.byTarget).toEqual({
      aaa: 300,
      "lib/src": 3,
      "plugins/beads": 3,
      "plugins/delivery": 3,
      ".": 1,
      "(no file)": 1,
    })
    expect(parsed.totals.byLens).toEqual({ "dead-code": 302, performance: 6, simplification: 3 })
    expect(parsed.totals.byRule).toEqual({ big: 300, PERF401: 3, small: 7, orphan: 1 })
    expect(Object.keys(parsed.totals.byRule)[0]).toBe("big")
  })

  test("totals follow the selection while selection.total stays the whole scan", () => {
    const page = pageCandidates(crowded(), { page: 1, pageSize: 100, lens: "performance" })
    expect(page.selection).toMatchObject({ total: 311, matched: 6, pages: 1, lens: "performance", nextPage: null })
    expect(page.totals.byTarget).toEqual({ "lib/src": 3, "plugins/beads": 3 })
    expect(pageCandidates(crowded(), { page: 1, pageSize: 100, rule: "PERF401" }).selection.matched).toBe(3)
    const under = pageCandidates(crowded(), { page: 1, pageSize: 100, path: "plugins/" })
    expect(under.selection.matched).toBe(6)
    expect(pageCandidates(crowded(), { page: 1, pageSize: 100, path: "plugins/beads/a1.py" }).selection.matched).toBe(1)
    expect(pageCandidates(crowded(), { page: 1, pageSize: 100, path: "./lib/src" }).selection.matched).toBe(3)
    // A directory prefix is a whole path segment: "plugins/bea" is not "plugins/beads".
    expect(pageCandidates(crowded(), { page: 1, pageSize: 100, path: "plugins/bea" }).selection.matched).toBe(0)
  })
})

describe("paging", () => {
  test("walking every page returns every candidate once", () => {
    const all = crowded()
    const seen: Candidate[] = []
    let next: number | null = 1
    while (next !== null) {
      const result = pageCandidates(all, { page: next, pageSize: 37 })
      seen.push(...result.candidates)
      next = result.selection.nextPage
    }
    expect(seen).toHaveLength(all.length)
    expect(new Set(seen).size).toBe(all.length)
    expect(new Set(seen)).toEqual(new Set(all))
  })

  test("a page past the end is empty and says how many pages exist", () => {
    const result = pageCandidates(crowded(), { page: 9, pageSize: 100 })
    expect(result.candidates).toEqual([])
    expect(result.selection).toMatchObject({ pages: 4, returned: 0, nextPage: null })
  })

  test("no single directory crowds out the others on the first page", () => {
    const first = pageCandidates(crowded(), { page: 1, pageSize: 20 }).candidates
    const targets = new Set(first.map((c) => targetOf(c.file)))
    expect(targets).toEqual(new Set(["aaa", "lib/src", "plugins/beads", "plugins/delivery", ".", "(no file)"]))
    // Sorted by file the first 20 would all be in `aaa`; interleaved, `aaa` takes at most its fair share of each round.
    expect(first.filter((c) => targetOf(c.file) === "aaa").length).toBeLessThanOrEqual(10)
    expect(first.slice(0, 6).map((c) => targetOf(c.file))).toEqual(["(no file)", ".", "aaa", "lib/src", "plugins/beads", "plugins/delivery"])
  })

  test("a directory keeps its input order inside the interleave", () => {
    const ordered = interleave(crowded()).filter((c) => targetOf(c.file) === "aaa")
    expect(ordered.map((c) => c.file)).toEqual(crowded().filter((c) => targetOf(c.file) === "aaa").map((c) => c.file))
  })

  test("formatScan pages with the view it is given", () => {
    const parsed = JSON.parse(formatScan(report(crowded()), { page: 4, pageSize: 100 }))
    expect(parsed.selection).toMatchObject({ page: 4, returned: 11, nextPage: null })
    expect(parsed.candidates).toHaveLength(11)
  })
})

describe("paging input", () => {
  test("defaults, validates and refuses unknown values", () => {
    expect(readScanView({})).toEqual({ page: 1, pageSize: 100, lens: undefined, rule: undefined, path: undefined, reuse: false })
    expect(readScanView({ page: 3, pageSize: 50, lens: "performance", rule: "r", path: "lib", reuse: true })).toEqual({
      page: 3,
      pageSize: 50,
      lens: "performance",
      rule: "r",
      path: "lib",
      reuse: true,
    })
    expect(readScanView({ page: 0 })).toMatch(/^page must be an integer/)
    expect(readScanView({ page: 1.5 })).toMatch(/^page must be an integer/)
    expect(readScanView({ pageSize: 501 })).toMatch(/^pageSize must be an integer from 1 to 500/)
    expect(readScanView({ lens: "nope" })).toMatch(/^lens must be one of: .*dead-code/)
    expect(readScanView({ rule: 4 })).toBe("rule must be a string")
    expect(readScanView({ path: 4 })).toBe("path must be a string")
    expect(readScanView({ reuse: "yes" })).toBe("reuse must be a boolean")
  })
})

describe("language detection", () => {
  test("finds Python sources under a TypeScript root", async () => {
    const root = temp()
    writeFileSync(join(root, "package.json"), "{}")
    writeFileSync(join(root, "tsconfig.json"), "{}")
    mkdirSync(join(root, "plugins", "beads"), { recursive: true })
    writeFileSync(join(root, "plugins", "beads", "tool.py"), "print(1)\n")
    mkdirSync(join(root, "node_modules", "dep"), { recursive: true })
    writeFileSync(join(root, "node_modules", "dep", "x.go"), "package x\n")
    const result = await runScan({ root }, { exec: fakeExec({}), which: () => null })
    expect(result.languages).toEqual(["ts", "python"])
    // The Python recipes are planned, not just the TypeScript ones.
    expect(result.coverage.some((c) => c.language === "python")).toBe(true)
  })

  test("a root with no markers is detected from its git-listed sources", async () => {
    const root = temp()
    const exec = fakeExec({ "rev-parse": exited(`${join(temp(), ".git")}\n`), "--ignored": exited(""), "ls-files": exited("a.go\0b.rs\0notes.md\0") })
    writeFileSync(join(root, "a.go"), "package a\n")
    writeFileSync(join(root, "b.rs"), "fn main() {}\n")
    const result = await runScan({ root }, { exec, which: withTools("git") })
    expect(result.languages).toEqual(["go", "rust"])
  })

  test("detectLanguages adds the present sources to the root markers, and named files stand alone", () => {
    const root = temp()
    writeFileSync(join(root, "package.json"), "{}")
    expect(detectLanguages(root, [], ["plugins/beads/a.py", "README.md"])).toEqual(["ts", "python"])
    expect(detectLanguages(root, [], [])).toEqual(["ts"])
    expect(detectLanguages(root, ["x.go"], ["a.py"])).toEqual(["go"])
  })
})

describe("reusing a saved report", () => {
  async function savedRun(): Promise<{ root: string; deps: Parameters<typeof runScan>[1]; execute: (input: unknown) => Promise<{ content: string; metadata: { ok: boolean } }> }> {
    const root = temp()
    writeFileSync(join(root, "pyproject.toml"), "[project]\nname='x'\n")
    writeFileSync(join(root, "a.py"), "print(1)\n")
    const gitDir = join(temp(), ".git")
    mkdirSync(gitDir)
    const calls: Parameters<typeof fakeExec>[1] = []
    const deps = {
      exec: fakeExec({ "rev-parse": exited(`${gitDir}\n`), "check --isolated": exited(RUFF_HIT, 1), "--show-settings": exited("") }, calls),
      which: withTools("ruff", "git"),
    }
    const fake = createFakeContext({ sessions: [{ id: "s", location: { directory: tmpdir() } }] })
    await registerScanTool(fake.context as never, deps)
    type Execute = (i: unknown, c: unknown) => Promise<{ content: string; metadata: { ok: boolean } }>
    const run = fake.tools.get(SCAN_TOOL)?.execute as Execute
    return { root, deps, execute: (input) => run(input, { sessionID: "s", agent: "a", messageID: "m", id: "t" }) }
  }

  test("a later call pages the saved report without running the analyzers again", async () => {
    const { root, execute } = await savedRun()
    const first = await execute({ root, languages: ["python"], runId: "walk", pageSize: 1 })
    expect(JSON.parse(first.content).selection).toMatchObject({ total: 2, pages: 2, returned: 1, nextPage: 2 })
    const second = JSON.parse((await execute({ root, runId: "walk", reuse: true, page: 2, pageSize: 1 })).content)
    expect(second.selection).toMatchObject({ page: 2, returned: 1, nextPage: null })
    expect(second.candidates[0].rule).toBe("T201")
    const filtered = JSON.parse((await execute({ root, runId: "walk", reuse: true, rule: "PERF401" })).content)
    expect(filtered.candidates.map((c: Candidate) => c.rule)).toEqual(["PERF401"])
    expect(filtered.selection).toMatchObject({ total: 2, matched: 1 })
  })

  test("refuses a reuse with no runId or no saved report", async () => {
    const { root, execute } = await savedRun()
    expect((await execute({ root, reuse: true })).content).toBe("challenge_scan: reuse needs a runId")
    const missing = await execute({ root, runId: "never-ran", reuse: true })
    expect(missing.metadata.ok).toBe(false)
    expect(missing.content).toMatch(/no saved report for runId "never-ran"/)
  })
})
