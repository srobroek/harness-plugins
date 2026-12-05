import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import { sampleFiles } from "./files.ts"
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
    expect(parsed.selection).toMatchObject({ total: 311, matched: 311, page: 1, pageSize: 500, pages: 1, returned: 311, nextPage: null })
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

  test("a directory that is used up leaves the rotation, so one large directory among many small ones pages in full", () => {
    const small = Array.from({ length: 50 }, (_, i) => hit(`s${String(i).padStart(2, "0")}/pkg/a.ts`))
    const large = Array.from({ length: 400 }, (_, i) => hit(`zlarge/pkg/f${String(i).padStart(3, "0")}.ts`))
    const all = [...small, ...large]
    const ordered = interleave(all)
    expect(ordered).toHaveLength(450)
    // Round one takes each directory once; every later place belongs to the large one, in input order.
    expect(ordered.slice(0, 51).map((c) => targetOf(c.file)).at(-1)).toBe("zlarge/pkg")
    expect(new Set(ordered.slice(0, 51).map((c) => targetOf(c.file))).size).toBe(51)
    expect(ordered.slice(51)).toEqual(large.slice(1))
    const seen: Candidate[] = []
    for (let page = 1; page <= 9; page++) seen.push(...pageCandidates(all, { page, pageSize: 50 }).candidates)
    expect(seen).toEqual(ordered)
  })

  test("a default call returns up to 500 candidates in round-robin order and is truncated only above 500", () => {
    const many = (n: number): Candidate[] => Array.from({ length: n }, (_, i) => hit(`d${i % 3}/pkg/f${String(i).padStart(4, "0")}.ts`))
    const at500 = JSON.parse(formatScan(report(many(500))))
    expect(at500.selection).toMatchObject({ total: 500, pageSize: 500, pages: 1, returned: 500, nextPage: null })
    expect([at500.candidateCount, at500.truncated]).toEqual([500, false])
    expect(at500.candidates.slice(0, 3).map((c: Candidate) => targetOf(c.file))).toEqual(["d0/pkg", "d1/pkg", "d2/pkg"])
    const at501 = JSON.parse(formatScan(report(many(501))))
    expect(at501.selection).toMatchObject({ total: 501, pages: 2, returned: 500, nextPage: 2 })
    expect([at501.candidateCount, at501.truncated]).toEqual([501, true])
  })

  test("formatScan pages with the view it is given", () => {
    const parsed = JSON.parse(formatScan(report(crowded()), { page: 4, pageSize: 100 }))
    expect(parsed.selection).toMatchObject({ page: 4, returned: 11, nextPage: null })
    expect(parsed.candidates).toHaveLength(11)
  })

  test("keeps candidateCount and truncated for callers of the earlier shape", () => {
    const first = JSON.parse(formatScan(report(crowded()), { page: 1, pageSize: 100 }))
    expect([first.candidateCount, first.truncated]).toEqual([311, true])
    const last = JSON.parse(formatScan(report(crowded()), { page: 4, pageSize: 100 }))
    expect([last.candidateCount, last.truncated]).toEqual([311, true])
    const whole = JSON.parse(formatScan(report(crowded())))
    expect([whole.candidateCount, whole.truncated]).toEqual([311, false])
    // The count is the whole scan; a narrowing that fits one page is not truncated.
    const narrowed = JSON.parse(formatScan(report(crowded()), { page: 1, pageSize: 100, lens: "performance" }))
    expect([narrowed.candidateCount, narrowed.truncated]).toEqual([311, false])
  })
})

describe("paging input", () => {
  test("defaults, validates and refuses unknown values", () => {
    expect(readScanView({})).toEqual({ page: 1, pageSize: 500, lens: undefined, rule: undefined, path: undefined })
    expect(readScanView({ page: 3, pageSize: 50, lens: "performance", rule: "r", path: "lib" })).toEqual({
      page: 3,
      pageSize: 50,
      lens: "performance",
      rule: "r",
      path: "lib",
    })
    expect(readScanView({ page: 0 })).toMatch(/^page must be an integer/)
    expect(readScanView({ page: 1.5 })).toMatch(/^page must be an integer/)
    expect(readScanView({ pageSize: 501 })).toMatch(/^pageSize must be an integer from 1 to 500/)
    expect(readScanView({ lens: "nope" })).toMatch(/^lens must be one of: .*dead-code/)
    expect(readScanView({ rule: 4 })).toBe("rule must be a string")
    expect(readScanView({ path: 4 })).toBe("path must be a string")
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

  test("outside git the sample stops at a file count and a directory depth", () => {
    const root = temp()
    mkdirSync(join(root, "a", "b", "c"), { recursive: true })
    mkdirSync(join(root, "node_modules", "dep"), { recursive: true })
    for (const f of ["top1.ts", "top2.ts", "a/mid.ts", "a/b/c/deep.py", "node_modules/dep/x.go"]) writeFileSync(join(root, f), "x\n")
    const whole = sampleFiles(root)
    expect(whole.files.sort()).toEqual(["a/b/c/deep.py", "a/mid.ts", "top1.ts", "top2.ts"])
    expect(whole.partial).toBeNull()
    const shallow = sampleFiles(root, 100, 1)
    expect(shallow.files.sort()).toEqual(["a/mid.ts", "top1.ts", "top2.ts"])
    expect(shallow.partial).toMatch(/did not descend below 1 directory levels/)
    expect(sampleFiles(root, 100, 0).files.sort()).toEqual(["top1.ts", "top2.ts"])
    // Breadth first, in name order: the root's files come before any subdirectory's.
    const capped = sampleFiles(root, 3)
    expect(capped.files).toEqual(["top1.ts", "top2.ts", "a/mid.ts"])
    expect(capped.partial).toMatch(/read 3 files/)
  })

  test("outside git the sample stops after a budget of directory entries, empty directories included", () => {
    const root = temp()
    for (let i = 0; i < 20; i++) mkdirSync(join(root, `d${String(i).padStart(2, "0")}`))
    writeFileSync(join(root, "d19", "late.py"), "x\n")
    const sample = sampleFiles(root, 100, 6, 10)
    expect(sample.files).toEqual([])
    expect(sample.partial).toMatch(/read 10 directory entries/)
    // A single large directory is cut at the budget too, not read whole.
    const wide = temp()
    for (let i = 0; i < 30; i++) writeFileSync(join(wide, `f${i}.ts`), "x\n")
    const cut = sampleFiles(wide, 100, 6, 10)
    expect(cut.files).toHaveLength(10)
    expect(cut.partial).toMatch(/read 10 directory entries/)
    // A budget that exactly covers the tree is not a partial sample.
    expect(sampleFiles(wide, 100, 6, 30).partial).toBeNull()
  })

  test("a Python file below the depth bound is not detected outside git", async () => {
    const root = temp()
    writeFileSync(join(root, "package.json"), "{}")
    const deep = join(root, "a", "b", "c", "d", "e", "f", "g")
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(deep, "tool.py"), "print(1)\n")
    const result = await runScan({ root }, { exec: fakeExec({}), which: () => null })
    expect(result.languages).toEqual(["ts"])
    // The miss is reported, with the way out.
    const gap = result.coverage.find((c) => c.recipe === "*")
    expect(gap).toMatchObject({ status: "gap", tool: "-", language: "-" })
    expect(gap?.reason).toMatch(/language detection is partial: it did not descend below 6 directory levels.*pass explicit `languages`/)
    const named = await runScan({ root, languages: ["ts", "python"] }, { exec: fakeExec({}), which: () => null })
    expect(named.coverage.some((c) => c.recipe === "*")).toBe(false)
  })

  // Root reads any directory, so the fixture cannot fail there.
  test.skipIf(process.getuid?.() === 0)("a directory that cannot be read makes the sample partial", () => {
    const root = temp()
    writeFileSync(join(root, "top.ts"), "x\n")
    const locked = join(root, "locked")
    mkdirSync(locked)
    chmodSync(locked, 0o000)
    try {
      const sample = sampleFiles(root)
      expect(sample.files).toEqual(["top.ts"])
      expect(sample.partial).toBe("1 directory could not be read")
    } finally {
      chmodSync(locked, 0o755) // check-test-executables: directory permission, not a script
    }
  })

  test.each([
    ["times out", { kind: "timeout", stdout: "", stderr: "" } as const, "git ls-files timed out"],
    ["overflows", { kind: "overflow", stream: "stdout", stdout: "", stderr: "" } as const, "git ls-files output was too large"],
  ])("a git listing that %s is a detection gap, not a silent fall back to the markers", async (_name, failure, reason) => {
    const root = temp()
    writeFileSync(join(root, "tool.py"), "print(1)\n")
    const exec = fakeExec({ "rev-parse": exited(`${join(temp(), ".git")}\n`), "ls-files": failure })
    const result = await runScan({ root }, { exec, which: withTools("git") })
    expect(result.languages).toEqual([])
    const gap = result.coverage.find((c) => c.recipe === "*")
    expect(gap).toMatchObject({ status: "gap", tool: "-", language: "-" })
    expect(gap?.reason).toContain(`the git file listing failed (${reason})`)
    expect(gap?.reason).toContain("pass explicit `languages`")
  })

  test("a complete sample reports no detection gap", async () => {
    const root = temp()
    writeFileSync(join(root, "package.json"), "{}")
    mkdirSync(join(root, "src"))
    writeFileSync(join(root, "src", "a.py"), "x\n")
    const result = await runScan({ root }, { exec: fakeExec({}), which: () => null })
    expect(result.languages).toEqual(["ts", "python"])
    expect(result.coverage.some((c) => c.recipe === "*")).toBe(false)
  })

  test("detectLanguages adds the present sources to the root markers, and named files stand alone", () => {
    const root = temp()
    writeFileSync(join(root, "package.json"), "{}")
    expect(detectLanguages(root, [], ["plugins/beads/a.py", "README.md"])).toEqual(["ts", "python"])
    expect(detectLanguages(root, [], [])).toEqual(["ts"])
    expect(detectLanguages(root, ["x.go"], ["a.py"])).toEqual(["go"])
  })
})

describe("paging runs the scan again", () => {
  async function pagedRun(): Promise<{ root: string; gitDir: string; calls: Parameters<typeof fakeExec>[1]; execute: (input: unknown) => Promise<{ content: string; metadata: { ok: boolean } }> }> {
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
    return { root, gitDir, calls, execute: (input) => run(input, { sessionID: "s", agent: "a", messageID: "m", id: "t" }) }
  }

  test("each page runs the analyzers and the pages together hold every candidate once", async () => {
    const { root, calls, execute } = await pagedRun()
    const ranRuff = (): number => (calls ?? []).filter((call) => call.argv.includes("--isolated") && call.argv.includes("check")).length
    const first = JSON.parse((await execute({ root, languages: ["python"], pageSize: 1 })).content)
    expect(first.selection).toMatchObject({ total: 2, pages: 2, returned: 1, nextPage: 2 })
    expect([first.candidateCount, first.truncated]).toEqual([2, true])
    const afterFirst = ranRuff()
    const second = JSON.parse((await execute({ root, languages: ["python"], page: 2, pageSize: 1 })).content)
    expect(ranRuff()).toBe(afterFirst * 2)
    expect(second.selection).toMatchObject({ page: 2, returned: 1, nextPage: null })
    expect(new Set([first.candidates[0].rule, second.candidates[0].rule])).toEqual(new Set(["PERF401", "T201"]))
    const filtered = JSON.parse((await execute({ root, languages: ["python"], rule: "PERF401" })).content)
    expect(filtered.candidates.map((c: Candidate) => c.rule)).toEqual(["PERF401"])
    expect(filtered.selection).toMatchObject({ total: 2, matched: 1 })
  })

  test("a runId keeps only the raw tool output, with no saved report", async () => {
    const { root, gitDir, execute } = await pagedRun()
    const result = JSON.parse((await execute({ root, languages: ["python"], runId: "walk" })).content)
    expect(result.rawDir).toBe(join(gitDir, "code-challenge", "walk", "scan"))
    expect(existsSync(join(result.rawDir, "scan-report.json"))).toBe(false)
    expect(readdirSync(result.rawDir)).not.toContain("scan-report.json")
  })
})
