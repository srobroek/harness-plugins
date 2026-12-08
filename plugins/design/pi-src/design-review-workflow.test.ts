import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

// Runs the design-review Kiro Crew workflow against a fake ctx that mirrors kiro_crew.workflows.dsl:
// parallel and pipeline turn a raising thunk or stage into None, agent returns the scripted reply for its label.
const WORKFLOW = join(import.meta.dir, "..", "common", "workflows", "design-review.pi.py")

// Kiro Crew's workflow sandbox exposes only these builtins (kiro_crew/workflows/validate.py,
// SAFE_BUILTINS and SAFE_EXCEPTIONS, 0.14.2.6). The harness runs the workflow with only these, as Crew does.
const SANDBOX_BUILTINS =
  "abs all any bool dict enumerate filter float frozenset int isinstance issubclass len list " +
  "map max min range repr reversed round set sorted str sum tuple zip " +
  "Exception BaseException ValueError TypeError KeyError IndexError RuntimeError StopIteration " +
  "StopAsyncIteration ArithmeticError ZeroDivisionError AttributeError LookupError " +
  "AssertionError NotImplementedError OverflowError RecursionError TimeoutError"
const SHIPPED: [string, string] = [WORKFLOW, join(import.meta.dir, "..", "pi", "workflows", "design-review.py")]

const HARNESS = `
import asyncio, builtins, json, sys
SANDBOX = set(${JSON.stringify(SANDBOX_BUILTINS)}.split()) | {"__build_class__"}
scenario = json.load(sys.stdin)
calls = []

class Ctx:
    args = scenario["args"]
    inflight = 0
    max_writers = 0
    async def agent(self, prompt, *, label=None, phase=None, schema=None, model=None, cwd=None, **kw):
        calls.append({"label": label, "phase": phase, "cwd": cwd, "prompt": prompt})
        if phase == "Tweak":
            Ctx.inflight += 1
            Ctx.max_writers = max(Ctx.max_writers, Ctx.inflight)
            await asyncio.sleep(0.01)
            Ctx.inflight -= 1
        for prefix, reply in scenario["replies"]:
            if label.startswith(prefix):
                return reply
        return None
    async def parallel(self, thunks):
        async def one(t):
            try:
                return await t()
            except Exception:
                return None
        return list(await asyncio.gather(*[one(t) for t in thunks]))
    async def pipeline(self, items, *stages):
        async def chain(item):
            prev = item
            for stage in stages:
                try:
                    prev = await stage(prev)
                except Exception:
                    return None
            return prev
        return list(await asyncio.gather(*[chain(i) for i in items]))
    def phase(self, title):
        pass
    def log(self, message):
        pass

ns = {"__builtins__": {n: getattr(builtins, n) for n in SANDBOX}}
exec(open(sys.argv[1]).read(), ns)
try:
    result = asyncio.run(ns["workflow"](Ctx()))
    print(json.dumps({"result": result, "calls": calls, "max_writers": Ctx.max_writers}))
except ValueError as e:
    print(json.dumps({"error": str(e), "calls": calls}))
`

type Call = { label: string; phase: string; cwd: string | null; prompt: string }
type Surface = {
  url: string
  reconciled: boolean
  gaps: string[]
  recheck: { status: string; gaps?: string[] }
}
type Batch = { unit: string; status: string; reason?: string; urls: string[]; fixed: string[]; open: string[] }
type Fix = { status: string; fixed: string[]; fixes: { urls: string[] }[]; batches: Batch[] }
type Run = { result?: { surfaces: Surface[]; fix: Fix }; error?: string; calls: Call[]; max_writers?: number }

function run(args: Record<string, unknown>, replies: [string, unknown][]): Run {
  const p = spawnSync("python3", ["-c", HARNESS, WORKFLOW], {
    input: JSON.stringify({ args: { ...BASE, ...args }, replies }),
    encoding: "utf8",
  })
  if (p.status !== 0) throw new Error(p.stderr)
  return JSON.parse(p.stdout)
}

const BASE = {
  pkg_root: "/pkg",
  repo_dir: "/repo",
  surfaces: [{ url: "http://x/a" }, { url: "http://x/b" }],
  models: { strong: "s", cheap: "c", review: "r" },
}
const EVIDENCE = { reachable: true, browser: true, gaps: [], computed: [{ contrast: 3.1 }] }
const CLEAN = { verdict: "pass", findings: [] }
// A recheck judge that measured each id gone at one named element and every default width: the only reply
// that proves a fix (I4, I5). A defect reconciled with no width was seen at an unknown viewport, so it needs all.
const SAVE_BUTTON = 'button "Save"'
const ALL_WIDTHS = [1440, 768, 375]
const PASS = (ids: string[], element = SAVE_BUTTON, width: number | number[] = ALL_WIDTHS) => ({
  verdict: "pass",
  findings: [],
  checks: ids.map((id) => ({ id, result: "PASS", element, width, measured: "4.8:1" })),
})
// A writer that fully fixed the given finding ids (dedupe_majors numbers them D1, D2, ... in order).
const DONE = (changed_files: string[], fixed: string[]) => ({ verdict: "COMPLETE", changed_files, fixed })
// The same defect seen on two routes: widths and measured values differ, the component and rule do not.
const SHARED = (width: number) => ({
  verdict: "fail",
  findings: [{ rank: "MAJOR", root_cause: "PrimaryButton", rule: "1.4.3 contrast", width, measured: 3.1 }],
})
const REVIEW: [string, unknown][] = [
  ["evidence:", EVIDENCE],
  ["critic:", CLEAN],
  ["a11y:", CLEAN],
  ["reconcile:http://x/a", SHARED(1440)],
  ["reconcile:http://x/b", SHARED(375)],
]

for (const fix of ["false", "true", 0, 1, "no"]) {
  test(`fix ${JSON.stringify(fix)} is refused before any agent runs`, () => {
    const r = run({ fix }, REVIEW)
    expect(r.error).toContain("fix must be a JSON boolean")
    expect(r.calls).toHaveLength(0)
  })
}

test("fix omitted or false starts no writer", () => {
  for (const args of [{}, { fix: false }]) {
    const r = run(args, [...REVIEW, ["tweak", { changed_files: ["x.css"] }]])
    expect(r.calls.filter((c) => c.label.startsWith("tweak"))).toHaveLength(0)
    expect(r.result?.fix.status).toBe("off")
  }
})

test("the critic applies the design-critique rubric and the auditor does not", () => {
  const r = run({}, [...REVIEW])
  const critic = r.calls.find((c) => c.label.startsWith("critic:"))?.prompt ?? ""
  const a11y = r.calls.find((c) => c.label.startsWith("a11y:"))?.prompt ?? ""
  expect(critic).toContain("design-critique skill: its four categories and its NN/g 0-4 severity")
  expect(a11y).not.toContain("design-critique skill")
})

test("overlapping routes share one writer and one deduplicated fix", () => {
  const r = run({ fix: true }, [
    ["a11y:recheck", PASS(["D1"])],
    ["evidence:recheck", { ...EVIDENCE, computed: [{ contrast: 4.8 }] }],
    ...REVIEW,
    ["tweak", DONE(["button.css"], ["D1"])],
  ])
  const writers = r.calls.filter((c) => c.phase === "Tweak")
  expect(writers).toHaveLength(1)
  expect(r.result?.fix.fixes).toHaveLength(1)
  expect(r.result?.fix.fixes[0]?.urls).toEqual(["http://x/a", "http://x/b"])
  expect(r.result?.fix.status).toBe("applied")
  // Every writer starts after every read-only review step has finished.
  const firstWriter = r.calls.findIndex((c) => c.phase === "Tweak")
  const lastReview = r.calls.map((c) => c.phase).lastIndexOf("Reconcile")
  expect(firstWriter).toBeGreaterThan(lastReview)
})

test("recheck judges fresh evidence, not the pre-fix measurement", () => {
  const r = run({ fix: true }, [
    ["evidence:recheck", { ...EVIDENCE, computed: [{ contrast: 4.8 }] }],
    ...REVIEW,
    ["tweak", DONE(["button.css"], ["D1"])],
  ])
  const fresh = r.calls.filter((c) => c.label.startsWith("evidence:recheck"))
  expect(fresh).toHaveLength(2)
  const rechecks = r.calls.filter((c) => c.label.startsWith("critic:recheck"))
  expect(rechecks).toHaveLength(2)
  for (const c of rechecks) {
    expect(c.prompt).toContain("4.8")
    expect(c.prompt).not.toContain("3.1")
  }
  expect(r.result?.surfaces.every((s) => s.recheck.status === "rechecked")).toBe(true)
})

test("a failed implementer is an explicit gap, not no changes", () => {
  const r = run({ fix: true }, REVIEW)
  expect(r.result?.fix.status).toBe("failed")
  for (const s of r.result?.surfaces ?? []) {
    expect(s.gaps.join(" ")).toContain("implementer failed")
    expect(s.recheck.status).toBe("skipped")
  }
})

test("a failed reconcile is an explicit gap and is not fixed", () => {
  const r = run({ fix: true }, [
    ["reconcile:http://x/b", null],
    ...REVIEW.filter(([k]) => k !== "reconcile:http://x/b"),
    ["tweak", DONE(["button.css"], ["D1"])],
  ])
  const b = r.result?.surfaces.find((s) => s.url === "http://x/b")
  if (!b) throw new Error("surface b missing")
  expect(b.reconciled).toBe(false)
  expect(b.gaps.join(" ")).toContain("reconcile failed")
  expect(r.result?.fix.fixes[0]?.urls).toEqual(["http://x/a"])
  expect(b.recheck.status).toBe("skipped")
})

// Invariant: a dedup key never collapses distinct defects. Two findings merge only when both
// name the same location AND the same defect; a finding missing either stays on its own.
const two = (findings: unknown[]) => ({ verdict: "fail", findings })
test("two defects on one component without a rule stay two fixes", () => {
  const r = run({ fix: true, surfaces: [{ url: "http://x/a" }] }, [
    ["evidence:", EVIDENCE],
    ["critic:", CLEAN],
    ["a11y:", CLEAN],
    [
      "reconcile:",
      two([
        { rank: "MAJOR", root_cause: "SearchBox", measured: "contrast 2.1" },
        { rank: "MAJOR", root_cause: "SearchBox", measured: "focus ring clipped" },
      ]),
    ],
  ])
  expect(r.result?.fix.fixes).toHaveLength(2)
})

test("findings sharing a rule but naming no location stay separate", () => {
  const r = run({ fix: true, surfaces: [{ url: "http://x/a" }] }, [
    ["evidence:", EVIDENCE],
    ["critic:", CLEAN],
    ["a11y:", CLEAN],
    [
      "reconcile:",
      two([
        { rank: "MAJOR", rule: "1.4.3 contrast", measured: 2.1 },
        { rank: "MAJOR", rule: "1.4.3 contrast", measured: 3.0 },
        { rank: "MAJOR", root_cause: "SearchBox", rule: "2.4.7 focus" },
        { rank: "MAJOR", root_cause: "SearchBox", title: "focus ring clipped" },
      ]),
    ],
  ])
  expect(r.result?.fix.fixes).toHaveLength(4)
})

// Invariant: a writer only ever gets a batch it may accept. One call per UI unit, run one at a
// time on the shared checkout, and an ESCALATE is kept with its reason, never read as no changes.
const UNRELATED: [string, unknown][] = [
  ["evidence:", EVIDENCE],
  ["critic:", CLEAN],
  ["a11y:", CLEAN],
  ["reconcile:http://x/a", two([{ rank: "MAJOR", root_cause: "PrimaryButton", rule: "1.4.3 contrast" }])],
  ["reconcile:http://x/b", two([{ rank: "MAJOR", root_cause: "SearchBox", rule: "2.4.7 focus" }])],
]
test("unrelated components get one sequential writer each", () => {
  const r = run({ fix: true }, [
    ["tweak:PrimaryButton", DONE(["button.css"], ["D1"])],
    ["tweak:SearchBox", DONE(["search.css"], ["D2"])],
    ["a11y:recheck", PASS(["D1", "D2"])],
    ...UNRELATED,
  ])
  const writers = r.calls.filter((c) => c.phase === "Tweak")
  expect(writers).toHaveLength(2)
  expect(r.max_writers).toBe(1)
  const button = writers.find((c) => c.label === "tweak:PrimaryButton")
  expect(button?.prompt).toContain("PrimaryButton")
  expect(button?.prompt).not.toContain("SearchBox")
  expect(r.result?.fix.status).toBe("applied")
  expect(r.result?.surfaces.every((s) => s.recheck.status === "rechecked")).toBe(true)
})

test("an escalation keeps its reason and is not no changes", () => {
  const reason = "needs a new focus token"
  const r = run({ fix: true }, [
    ["tweak:PrimaryButton", DONE(["button.css"], ["D1"])],
    ["tweak:SearchBox", { changed_files: [], verdict: "ESCALATE", escalation: reason }],
    ...UNRELATED,
  ])
  const search = r.result?.fix.batches.find((b) => b.unit === "SearchBox")
  expect(search?.status).toBe("escalated")
  expect(search?.reason).toContain(reason)
  expect(r.result?.fix.status).toBe("partial")
  const b = r.result?.surfaces.find((s) => s.url === "http://x/b")
  expect(b?.gaps.join(" ")).toContain(reason)
  expect(b?.recheck.status).toBe("skipped")
  const a = r.result?.surfaces.find((s) => s.url === "http://x/a")
  expect(a?.recheck.status).toBe("rechecked")
})

test("a failed writer stops later writers on the shared checkout", () => {
  const r = run({ fix: true }, [["tweak:SearchBox", DONE(["search.css"], ["D2"])], ...UNRELATED])
  expect(r.calls.filter((c) => c.phase === "Tweak")).toHaveLength(1)
  expect(r.result?.fix.batches.map((b) => b.status)).toEqual(["failed", "not_run"])
  expect(r.result?.fix.status).toBe("failed")
  for (const s of r.result?.surfaces ?? []) expect(s.recheck.status).toBe("skipped")
})

// Invariant: a stage is complete only when every judge in it returned. A missing judge is a
// named gap, in the first critique and in the recheck alike.
for (const failed of [["critic"], ["a11y"], ["critic", "a11y"]]) {
  test(`recheck with ${failed.join(" and ")} failed is incomplete`, () => {
    const r = run({ fix: true }, [
      ...failed.map((j): [string, unknown] => [`${j}:recheck`, null]),
      ["evidence:recheck", { ...EVIDENCE, computed: [{ contrast: 4.8 }] }],
      ...REVIEW,
      ["tweak", DONE(["button.css"], ["D1"])],
    ])
    for (const s of r.result?.surfaces ?? []) {
      expect(s.recheck.status).toBe("incomplete")
      for (const j of failed) expect(s.recheck.gaps?.join(" ")).toContain(j)
      expect(s.gaps.join(" ")).toContain("recheck")
    }
  })
}

test("a failed first critic is a named gap", () => {
  const r = run({}, [["critic:http://x/a", null], ...REVIEW])
  const a = r.result?.surfaces.find((s) => s.url === "http://x/a")
  expect(a?.gaps.join(" ")).toContain("critic")
  const b = r.result?.surfaces.find((s) => s.url === "http://x/b")
  expect(b?.gaps).toEqual([])
})

test("recheck evidence without a browser is incomplete, not rechecked", () => {
  const r = run({ fix: true }, [
    ["evidence:recheck", { ...EVIDENCE, browser: false, gaps: ["no browser tool"] }],
    ...REVIEW,
    ["tweak", DONE(["button.css"], ["D1"])],
  ])
  for (const s of r.result?.surfaces ?? []) {
    expect(s.recheck.status).toBe("incomplete")
    expect(s.recheck.gaps?.join(" ")).toContain("no browser tool")
  }
})

// Invariant I1: the workflow uses only names Crew's sandbox provides (every test above runs under them too).
test("shipped copies use only sandbox builtins", () => {
  const scan = `
import ast, builtins, json, symtable, sys
allowed = set(sys.argv[1].split())
out = {}
for path in sys.argv[2:]:
    src = open(path).read()
    tree = ast.parse(src)
    defined = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    defined |= {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
    used = set()
    def walk(t):
        for sym in t.get_symbols():
            if sym.is_global() or (t.get_type() == "module" and sym.is_referenced()):
                used.add(sym.get_name())
        for c in t.get_children():
            walk(c)
    walk(symtable.symtable(src, path, "exec"))
    out[path] = sorted(n for n in used - defined - allowed if hasattr(builtins, n))
print(json.dumps(out))
`
  const p = spawnSync("python3", ["-c", scan, SANDBOX_BUILTINS, ...SHIPPED], { encoding: "utf8" })
  if (p.status !== 0) throw new Error(p.stderr)
  const out = JSON.parse(p.stdout) as Record<string, string[]>
  expect(Object.keys(out)).toHaveLength(2)
  for (const path of SHIPPED) expect(out[path]).toEqual([])
})

// Invariant I2: dedup never merges defects that differ in location or in kind, at any stage.
test("two defects on one component under one rule stay two fixes for the writer", () => {
  const r = run({ fix: true }, [
    ["a11y:recheck", PASS(["D1", "D2", "D3"])],
    ["evidence:", EVIDENCE],
    ["critic:", CLEAN],
    ["a11y:", CLEAN],
    [
      "reconcile:http://x/a",
      two([
        { rank: "MAJOR", root_cause: "SearchBox", rule: "4.1.2", selector: "button.clear", title: "clear button has no name" },
        { rank: "MAJOR", root_cause: "SearchBox", rule: "4.1.2", selector: "input", title: "input reports the wrong role" },
        { rank: "MAJOR", root_cause: "PrimaryButton", rule: "1.4.3 contrast", width: 1440, measured: 3.1 },
      ]),
    ],
    ["reconcile:http://x/b", SHARED(375)],
    ["tweak:SearchBox", DONE(["search.tsx"], ["D1", "D2"])],
    ["tweak:PrimaryButton", DONE(["button.css"], ["D3"])],
  ])
  const fixes = r.result?.fix.fixes ?? []
  expect(fixes).toHaveLength(3)
  expect(fixes[2]?.urls).toEqual(["http://x/a", "http://x/b"])
  const search = r.calls.find((c) => c.label === "tweak:SearchBox")
  expect(search?.prompt).toContain("button.clear")
  expect(search?.prompt).toContain("input reports the wrong role")
  expect(search?.prompt).not.toContain("PrimaryButton")
  expect(r.result?.fix.status).toBe("applied")
})

// Invariant I3: a stage outcome is applied only when every item in it is fully applied.
const NAV: [string, unknown][] = [
  ["evidence:", EVIDENCE],
  ["critic:", CLEAN],
  ["a11y:", CLEAN],
  [
    "reconcile:",
    two([
      { rank: "MAJOR", root_cause: "Nav", rule: "2.4.7 focus" },
      { rank: "MAJOR", root_cause: "Nav", rule: "1.4.3 contrast" },
    ]),
  ],
]
const ONE = { surfaces: [{ url: "http://x/a" }], fix: true }
test("a PARTIAL writer is partial with a gap naming the open finding", () => {
  const r = run(ONE, [
    ["tweak:Nav", { verdict: "PARTIAL", changed_files: ["nav.css"], fixed: ["D1"], reason: "contrast needs a token" }],
    ...NAV,
  ])
  const nav = r.result?.fix.batches[0]
  expect(nav?.status).toBe("partial")
  expect(nav?.reason).toContain("D2")
  expect(nav?.reason).toContain("contrast needs a token")
  expect(r.result?.fix.status).toBe("partial")
  const a = r.result?.surfaces[0]
  expect(a?.gaps.join(" ")).toContain("D2")
  // The changed file is still rechecked, apart from the open work.
  expect(a?.recheck.status).toBe("rechecked")
})

test("COMPLETE that leaves a finding unlisted is partial, not applied", () => {
  const r = run(ONE, [["tweak:Nav", DONE(["nav.css"], ["D1", "D9"])], ...NAV])
  expect(r.result?.fix.batches[0]?.status).toBe("partial")
  expect(r.result?.fix.status).toBe("partial")
  expect(r.result?.surfaces[0]?.gaps.join(" ")).toContain("D2")
})

test("a BLOCKED writer is blocked with its reason, not no changes", () => {
  const r = run(ONE, [["tweak:Nav", { verdict: "BLOCKED", changed_files: [], reason: "dev server down" }], ...NAV])
  const nav = r.result?.fix.batches[0]
  expect(nav?.status).toBe("blocked")
  expect(nav?.reason).toContain("dev server down")
  expect(r.result?.fix.status).toBe("blocked")
  expect(r.result?.surfaces[0]?.gaps.join(" ")).toContain("dev server down")
  expect(r.result?.surfaces[0]?.recheck.status).toBe("skipped")
})

test("a writer reply with no verdict is not applied", () => {
  const r = run(ONE, [["tweak:Nav", { changed_files: ["nav.css"], fixed: ["D1", "D2"] }], ...NAV])
  expect(r.result?.fix.batches[0]?.status).not.toBe("applied")
  expect(r.result?.fix.status).not.toBe("applied")
  expect(r.result?.surfaces[0]?.gaps.join(" ")).toContain("verdict")
})

// Round 5 (X87): a defect's identity keeps its exact locator, and "fixed" needs a diff that can
// touch it plus a passing recheck. Each test below failed against fc20c323.
const LONE = (findings: unknown[]): [string, unknown][] => [
  ["evidence:", EVIDENCE],
  ["critic:", CLEAN],
  ["a11y:", CLEAN],
  ["reconcile:", two(findings)],
]
test("selectors that differ only in case stay two defects and two open ids", () => {
  const r = run(ONE, [
    ["a11y:recheck", PASS(["D1"])],
    ["tweak", DONE(["nav.css"], ["D1"])],
    ...LONE([
      { rank: "MAJOR", root_cause: "Nav", selector: "#nav", rule: "1.4.3 contrast" },
      { rank: "MAJOR", root_cause: "Nav", selector: "#Nav", rule: "1.4.3 contrast" },
    ]),
  ])
  expect(r.result?.fix.fixes).toHaveLength(2)
  expect(r.result?.fix.batches[0]?.open).toEqual(["D2"])
  expect(r.result?.fix.status).not.toBe("applied")
})

test("same file, rule and title at different locations stay two defects", () => {
  const f = { rank: "MAJOR", file: "src/nav.css", rule: "1.4.3 contrast", title: "low contrast" }
  const r = run(ONE, LONE([
    { ...f, location: "src/nav.css:12" },
    { ...f, location: "src/nav.css:40" },
  ]))
  expect(r.result?.fix.fixes).toHaveLength(2)
})

test("a COMPLETE writer that changed no files fixes nothing", () => {
  const r = run(ONE, [["tweak", { verdict: "COMPLETE", changed_files: [], fixed: ["D1"] }], ...NAV])
  const nav = r.result?.fix.batches[0]
  expect(nav?.status).toBe("no_changes")
  expect(nav?.fixed).toEqual([])
  expect(nav?.open).toEqual(["D1", "D2"])
  expect(r.result?.fix.fixed).toEqual([])
})

test("a fix whose diff misses the defect's own file is not fixed", () => {
  const r = run(ONE, [
    ["tweak", DONE(["src/other.css"], ["D1"])],
    ...LONE([{ rank: "MAJOR", file: "src/nav.css", rule: "1.4.3 contrast", title: "low contrast" }]),
  ])
  expect(r.result?.fix.fixed).toEqual([])
  expect(r.result?.fix.batches[0]?.open).toEqual(["D1"])
  expect(r.result?.fix.status).not.toBe("applied")
})

test("a fix the recheck still finds is not fixed", () => {
  const defect = { rank: "MAJOR", root_cause: "Nav", selector: "#nav", rule: "1.4.3 contrast" }
  const r = run(ONE, [
    ["a11y:recheck", two([defect])],
    ["tweak", DONE(["nav.css"], ["D1"])],
    ...LONE([defect]),
  ])
  expect(r.result?.fix.fixed).toEqual([])
  expect(r.result?.fix.status).not.toBe("applied")
  expect(r.result?.surfaces[0]?.gaps.join(" ")).toContain("D1")
})

test("a fix with an incomplete recheck is not fixed", () => {
  const r = run(ONE, [["critic:recheck", null], ["tweak", DONE(["nav.css"], ["D1", "D2"])], ...NAV])
  expect(r.result?.surfaces[0]?.recheck.status).toBe("incomplete")
  expect(r.result?.fix.fixed).toEqual([])
  expect(r.result?.fix.status).not.toBe("applied")
})

// Round 6 (X100): the recheck must not clear a defect because the fresh judge's raw finding lacks a field the
// reconcile added. I4: a fresh finding counts unless it names another place or another defect's id.
// The first three tests failed against 5e658675.
const SAVE = { rank: "MAJOR", selector: "#save", rule: "1.4.3", title: "save button contrast", measured: 2.32, required: 4.5 }
const RECONCILED_SAVE = { ...SAVE, root_cause: "#save" }
const recheckSays = (findings: unknown[]): [string, unknown][] => [["a11y:recheck", two(findings)]]

test("the same raw finding after the fix keeps the reconciled defect open", () => {
  const r = run(ONE, [...recheckSays([SAVE]), ["tweak", DONE(["style.css"], ["D1"])], ...LONE([RECONCILED_SAVE])])
  expect(r.result?.fix.fixed).toEqual([])
  expect(r.result?.fix.batches[0]?.open).toEqual(["D1"])
  expect(r.result?.fix.status).toBe("unverified")
})

test("a fresh finding tagged with the defect id keeps it open in any words", () => {
  const r = run(ONE, [
    ...recheckSays([{ id: "D1", rank: "MINOR", title: "still a bit low" }]),
    ["tweak", DONE(["style.css"], ["D1"])],
    ...LONE([RECONCILED_SAVE]),
  ])
  expect(r.result?.fix.fixed).toEqual([])
})

test("a fresh finding with no location keeps the defect open", () => {
  const r = run(ONE, [
    ...recheckSays([{ rank: "MAJOR", rule: "1.4.3", title: "contrast too low" }]),
    ["tweak", DONE(["style.css"], ["D1"])],
    ...LONE([RECONCILED_SAVE]),
  ])
  expect(r.result?.fix.fixed).toEqual([])
})

test("a fresh finding at another element does not hold the fix", () => {
  const other = { rank: "MAJOR", selector: "#cancel", element: 'button "Cancel"', rule: "1.4.3", title: "cancel contrast" }
  const r = run(ONE, [
    ["critic:recheck", PASS(["D1"])],
    ...recheckSays([other, { id: "D2", rank: "MAJOR", element: 'button "Cancel"', title: "still unnamed" }]),
    ["tweak", DONE(["style.css"], ["D1", "D2"])],
    ...LONE([RECONCILED_SAVE, { rank: "MAJOR", selector: "#save", rule: "4.1.2", title: "save has no name" }]),
  ])
  expect(r.result?.fix.fixed).toEqual(["D1"])
  expect(r.result?.fix.batches[0]?.open).toEqual(["D2"])
})

test("recheck judges are given each defect under recheck with its id", () => {
  const r = run(ONE, [["tweak", DONE(["style.css"], ["D1"])], ...LONE([RECONCILED_SAVE])])
  for (const side of ["critic:recheck", "a11y:recheck"]) {
    const prompt = r.calls.find((c) => c.label.startsWith(side))?.prompt ?? ""
    expect(prompt).toContain("'id': 'D1'")
    expect(prompt).toContain("#save")
  }
  expect(r.calls.find((c) => c.label.startsWith("critic:http"))?.prompt).not.toContain("Defects under recheck")
})

// Property: over random findings and writer replies, (I2) two findings that differ in any locator
// character never share an id, and (I3) an id counts as fixed only when the batch changed files,
// those include the defect's own file when it names one, and the writer listed it.
test("random findings and replies keep locator identity and honest fixed lists", () => {
  const prop = `
import json, random, sys
ns = {}
exec(open(sys.argv[1]).read(), ns)
bad = []
SEL = ["#nav", "#Nav", "#NAV", "nav", ".Nav", "#nav ", None]
LOC = ["a.css:1", "a.css:2", "A.css:1", None]
FILE = ["a.css", "A.css", "b.css", None]
RULE = ["1.4.3", "2.4.7", None]
for seed in range(400):
    rnd = random.Random(seed)
    fs = []
    for _ in range(rnd.randint(1, 6)):
        f = {"rank": "MAJOR"}
        for k, pool in (("selector", SEL), ("location", LOC), ("file", FILE), ("rule", RULE), ("root_cause", ["Nav", "nav", None])):
            v = rnd.choice(pool)
            if v is not None:
                f[k] = v
        fs.append(f)
    fixes = ns["dedupe_majors"]([{"url": "u", "merged": {"findings": fs}}])
    LOCATORS = ("root_cause", "component", "selector", "element", "file", "location", "line", "lines")
    for i, a in enumerate(fs):
        for b in fs[i + 1:]:
            if len(ns["dedupe_majors"]([{"url": "u", "merged": {"findings": [a, b]}}])) == 1:
                if {k: str(a.get(k) or "").strip() for k in LOCATORS} != {k: str(b.get(k) or "").strip() for k in LOCATORS}:
                    bad.append(["merged distinct locators", seed, a, b])
    for b in ns["unit_batches"](fixes):
        sent = [fx["id"] for fx in b["fixes"]]
        changed = rnd.choice([[], ["a.css"], ["b.css"], ["A.css", "b.css"]])
        reply = {"verdict": rnd.choice(["COMPLETE", "PARTIAL", "BLOCKED", "ESCALATE", ""]),
                 "changed_files": changed, "fixed": rnd.sample(sent + ["D99"], rnd.randint(0, len(sent)))}
        ns["judge_batch"](b, reply)
        if b["fixed"]:
            bad.append(["fixed before the recheck", seed, b["fixed"]])
        if sorted(b["claimed"] + b["open"]) != sorted(sent) or set(b["claimed"]) & set(b["open"]):
            bad.append(["claimed/open not a split of sent", seed, b["claimed"], b["open"]])
        for fx in b["fixes"]:
            if fx["id"] not in b["claimed"]:
                continue
            f = fx["finding"]
            if not changed or fx["id"] not in reply["fixed"] or (f.get("file") and str(f["file"]).strip() not in changed):
                bad.append(["claimed without a diff that can touch it", seed, f, changed])
        was_applied = b["status"] == "applied"
        if was_applied and b["open"]:
            bad.append(["applied with open ids", seed, b["open"]])
        # I4: a random recheck re-reporting a random subset of the defects, raw (reconcile-only fields dropped).
        again_seen = []
        for fx in rnd.sample(b["fixes"], rnd.randint(0, len(b["fixes"]))):
            raw = {k: v for k, v in fx["finding"].items() if k != "root_cause" and rnd.random() < 0.7}
            again_seen.append(fx["id"])
            b.setdefault("_seen", []).append(raw)
        again = {"status": rnd.choice(["rechecked", "rechecked", "incomplete"]),
                 "visual": {"findings": b.get("_seen", [])}, "a11y": {"findings": []}}
        ns["confirm_fixes"]([b], {"u": again})
        for i in b["fixed"]:
            if i not in b["claimed"] or i in again_seen or again["status"] != "rechecked":
                bad.append(["fixed though claimed, reported again or not rechecked failed", seed, i, again_seen])
        if sorted(b["fixed"] + b["open"]) != sorted(sent):
            bad.append(["fixed/open not a split of sent", seed, b["fixed"], b["open"]])
        if b["status"] == "applied" and b["open"]:
            bad.append(["applied with open ids after recheck", seed, b["open"]])
print(json.dumps(bad[:5]))
`
  const p = spawnSync("python3", ["-c", prop, WORKFLOW], { encoding: "utf8" })
  if (p.status !== 0) throw new Error(p.stderr)
  expect(JSON.parse(p.stdout)).toEqual([])
})

// Round 7 (X106): a recheck proves a fix only by an explicit, measured PASS for that id at a named element.
// A missing match, UNVERIFIED, a FAIL, or any open finding at the same element keeps it open with a gap.
// The first two are X106's cases; both marked D1 fixed on 9126025d.
const SAVE_FIX: [string, unknown][] = [["tweak", DONE(["style.css"], ["D1"])], ...LONE([RECONCILED_SAVE])]
const stillOpen = (r: Run, needle: string) => {
  expect(r.result?.fix.fixed).toEqual([])
  expect(r.result?.fix.batches[0]?.open).toEqual(["D1"])
  expect(r.result?.fix.status).toBe("unverified")
  expect(r.result?.surfaces[0]?.gaps.join(" ")).toContain(needle)
}

test("X106-1: the same button under another selector keeps D1 open", () => {
  const alt = { ...SAVE, selector: '[data-testid="submit"]' }
  stillOpen(run(ONE, [...recheckSays([alt]), ...SAVE_FIX]), "no recheck judge measured a PASS")
  // Even beside a PASS, an open finding at the same element (by identity, not selector) holds it.
  stillOpen(run(ONE, [["critic:recheck", PASS(["D1"])], ...recheckSays([{ ...alt, element: 'Button  "save"' }]), ...SAVE_FIX]),
    "still open at its element")
})

test("X106-2: an unverified recheck judge keeps D1 open and names the judge", () => {
  stillOpen(run(ONE, [["a11y:recheck", { verdict: "unverified", findings: [] }], ...SAVE_FIX]), "a11y judge is unverified")
  stillOpen(run(ONE, [["critic:recheck", PASS(["D1"])], ["a11y:recheck", { verdict: "UNVERIFIED", findings: [] }], ...SAVE_FIX]),
    "a11y judge is unverified")
})

test("a PASS without a measurement, or beside a FAIL or UNVERIFIED check, is not proof", () => {
  const check = (c: Record<string, unknown>) => ({ verdict: "pass", findings: [], checks: [{ id: "D1", ...c }] })
  stillOpen(run(ONE, [["a11y:recheck", check({ result: "PASS", element: SAVE_BUTTON })], ...SAVE_FIX]), "names no measured value")
  stillOpen(run(ONE, [["a11y:recheck", check({ result: "PASS", measured: "4.8:1" })], ...SAVE_FIX]), "names no measured value")
  for (const result of ["FAIL", "UNVERIFIED", "error", ""]) {
    stillOpen(run(ONE, [["critic:recheck", PASS(["D1"])], ["a11y:recheck", check({ result, element: SAVE_BUTTON, measured: "x" })], ...SAVE_FIX]),
      "judge says")
  }
})

test("a measured PASS at a named element with nothing open there fixes D1", () => {
  const r = run(ONE, [["a11y:recheck", PASS(["D1"])], ...SAVE_FIX])
  expect(r.result?.fix.fixed).toEqual(["D1"])
  expect(r.result?.fix.status).toBe("applied")
})

// Property: over random recheck replies and random original defects, recheck_outcome passes an id only on the
// positive proof I4 names, and confirm_fixes reaches fixed only through it. The oracle is written apart from the
// workflow and covers X114: (a) a PASS binds to the defect's own element, (b) 0 and False are measured values,
// (c) only the same defect (its id, or untagged with no differing rule) at that element holds it open.
test("random recheck replies reach fixed only on explicit verified proof", () => {
  const prop = `
import json, random, re, sys
ns = {}
exec(open(sys.argv[1]).read(), ns)
EL = ['button "Save"', 'BUTTON  "save"', 'button "Cancel"', "", None]
W = [375, 1440, 768, "375px", " 1440 px", [375, 1440], 0, True, "wide", None]
def norm(v):
    return " ".join(str(v).lower().split()) if v else ""
def missing(m):
    return m is None or (isinstance(m, str) and m.strip() == "")
def px(v):
    # An independent reading of a width: a positive int or float, or a string that starts with digits.
    if v is None or v is True or v is False:
        return None
    if isinstance(v, (int, float)):
        return int(v) if v > 0 else None
    m = re.match(r"\s*(\d+)", str(v))
    return int(m.group(1)) if m and int(m.group(1)) > 0 else None
def ws(d):
    v = d.get("width") if d.get("width") is not None else d.get("viewport")
    out = [px(x) for x in (v if isinstance(v, (list, tuple)) else [v])]
    out = [w for w in out if w is not None]
    return out or [None]
def oracle(fid, orig, again):
    if again.get("status") != "rechecked":
        return False
    seen = ws(orig)
    need = set(w for w in seen if w is not None)
    if None in seen:
        run = set(w for w in (px(x) for x in (again.get("widths") or [])) if w is not None)
        if not run:
            return False
        need |= run
    target = norm(orig.get("element"))
    passes, covered, finds = set(), set(), []
    for side in ("visual", "a11y"):
        v = again.get(side)
        if not isinstance(v, dict) or norm(v.get("verdict")).startswith("unverified"):
            return False
        for c in v.get("checks") or []:
            if str(c.get("id") or "").strip() != fid:
                continue
            if str(c.get("result") or "").strip().upper() != "PASS" or missing(c.get("measured")) or not norm(c.get("element")):
                return False
            if ws(c) == [None]:
                return False
            if target and norm(c.get("element")) != target:
                continue
            hit = need & set(ws(c))
            if hit:
                passes.add(norm(c.get("element")))
                covered |= hit
        finds += v.get("findings") or []
    if len(passes) != 1 or covered != need:
        return False
    for f in finds:
        tag = str(f.get("id") or "").strip()
        if tag == fid:
            return False
        if tag.startswith("D") and tag[1:].isdigit():
            continue
        if f.get("rule") and orig.get("rule") and norm(f["rule"]) != norm(orig["rule"]):
            continue
        if ws(f) != [None] and not (need & set(ws(f))):
            continue
        if not norm(f.get("element")) or norm(f.get("element")) in passes:
            return False
    return True
bad, passed, seen = [], 0, set()
for seed in range(4000):
    rnd = random.Random(seed)
    orig = {"selector": "#save"}
    for k, pool in (("element", ['button "Save"', None]), ("rule", ["1.4.3", "2.5.8", None]),
                    ("width", [375, 1440, "375px", None, None])):
        x = rnd.choice(pool)
        if x is not None:
            orig[k] = x
    def side():
        if rnd.random() < 0.05:
            return None
        v = {"verdict": rnd.choice(["pass", "fail", "unverified", "Unverified ", "", "PASS"]), "findings": []}
        for _ in range(rnd.randint(0, 3)):
            c = {"id": rnd.choice(["D1", "D1", " D1", "D2", None])}
            for k, pool in (("result", ["PASS", "pass", "FAIL", "UNVERIFIED", "", None]), ("element", EL),
                            ("measured", ["4.8:1", "0 px", 0, 0.0, False, "", "  ", None]),
                            (rnd.choice(["width", "width", "viewport"]), W)):
                x = rnd.choice(pool)
                if x is not None:
                    c[k] = x
            v.setdefault("checks", []).append(c)
        for _ in range(rnd.choice([0, 0, 1, 2])):
            f = {"rank": "MAJOR", "selector": rnd.choice(["#save", '[data-testid="submit"]', "#cancel"])}
            for k, pool in (("id", ["D1", "D2", "x", None]), ("element", EL), ("rule", ["1.4.3", "2.5.8", None]),
                            ("width", W)):
                x = rnd.choice(pool)
                if x is not None:
                    f[k] = x
            v["findings"].append(f)
        return v
    again = {"status": rnd.choice(["rechecked", "rechecked", "rechecked", "incomplete", "failed", "skipped"]),
             "visual": side(), "a11y": side()}
    if rnd.random() < 0.85:
        again["widths"] = rnd.choice([[1440, 768, 375], [375, 1440], [375], []])
    fx = {"id": "D1", "finding": orig, "urls": ["u"]}
    ok, why = ns["recheck_outcome"](fx, again)
    if ok != oracle("D1", orig, again):
        bad.append(["outcome differs from oracle", seed, ok, orig, again])
    if not ok and not why:
        bad.append(["open with no reason", seed])
    if ok:
        for v in (again["visual"], again["a11y"]):
            for c in v.get("checks") or []:
                if str(c.get("id") or "").strip() == "D1" and norm(c.get("element")) in (norm(orig.get("element")) or norm(c.get("element")),):
                    m = c.get("measured")
                    seen.add("false" if m is False else "zero" if m == 0 and not isinstance(m, str) else "other")
    b = {"unit": "u", "status": "applied", "claimed": ["D1"], "fixed": [], "open": [], "fixes": [fx]}
    ns["confirm_fixes"]([b], {"u": again})
    if (b["fixed"] == ["D1"]) != ok:
        bad.append(["confirm_fixes disagrees with recheck_outcome", seed, b["fixed"], ok])
    if not ok and ("D1" not in b.get("reason", "") or b["status"] == "applied"):
        bad.append(["open without a gap", seed, b])
    passed += ok
# Fixed cases the generator rarely reaches: a zero or False measurement at the defect's own element is proof.
for m in (0, 0.0, False, "0 px"):
    for orig in ({"selector": "#save"}, {"selector": "#save", "element": 'button "Save"'}):
        again = {"status": "rechecked", "a11y": {"verdict": "pass", "findings": []},
                 "visual": {"verdict": "pass", "findings": [], "checks": [{"id": "D1", "result": "PASS", "element": 'button "Save"', "width": 375, "measured": m}]},
                "widths": [375]}
        ok = ns["recheck_outcome"]({"id": "D1", "finding": orig}, again)[0]
        if not ok or not oracle("D1", orig, again):
            bad.append(["zero-like measurement not proof", m, orig, ok])
            continue
        seen.add("false" if m is False else "zero" if m == 0 and not isinstance(m, str) else "other")
print(json.dumps({"bad": bad[:5], "passed": passed, "seen": sorted(seen)}))
`
  const p = spawnSync("python3", ["-c", prop, WORKFLOW], { encoding: "utf8" })
  if (p.status !== 0) throw new Error(p.stderr)
  const out = JSON.parse(p.stdout) as { bad: unknown[]; passed: number; seen: string[] }
  expect(out.bad).toEqual([])
  expect(out.passed).toBeGreaterThan(0)
  // The generator reaches a proven fix with a numeric zero and with False as the measurement.
  expect(out.seen).toEqual(expect.arrayContaining(["false", "zero"]))
})

// Round 8 (X114): GPT's three cases on 99aafc58. Each failed there.
const SAVE_EL = { ...RECONCILED_SAVE, element: SAVE_BUTTON }
const check = (id: string, element: string, measured: unknown, result = "PASS", width: unknown = ALL_WIDTHS) =>
  ({ id, result, element, width, measured })
const judged = (checks: unknown[], findings: unknown[] = []) => ({ verdict: "pass", findings, checks })

test("X114-1: a D1 PASS measured on Cancel does not fix D1 on Save", () => {
  const stillOverflows = { ...SAVE, id: undefined, element: SAVE_BUTTON, title: "save button contrast" }
  const r = run(ONE, [
    ["a11y:recheck", judged([check("D1", 'button "Cancel"', "0 px")], [stillOverflows])],
    ["tweak", DONE(["style.css"], ["D1"])],
    ...LONE([SAVE_EL]),
  ])
  expect(r.result?.fix.fixed).toEqual([])
  expect(r.result?.fix.batches[0]?.open).toEqual(["D1"])
  expect(r.result?.fix.status).toBe("unverified")
  // A wrong-element PASS alone is still no proof.
  const alone = run(ONE, [["a11y:recheck", judged([check("D1", 'button "Cancel"', "0 px")])], ["tweak", DONE(["style.css"], ["D1"])], ...LONE([SAVE_EL])])
  expect(alone.result?.fix.fixed).toEqual([])
  expect(alone.result?.surfaces[0]?.gaps.join(" ")).toContain('no recheck judge measured a PASS for it at button "save"')
})

test("X114-2: a numeric zero or False measurement is a measurement", () => {
  for (const measured of [0, 0.0, false, "0 px"]) {
    const r = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, measured)])], ["tweak", DONE(["style.css"], ["D1"])], ...LONE([SAVE_EL])])
    expect(r.result?.fix.fixed).toEqual(["D1"])
    expect(r.result?.fix.status).toBe("applied")
  }
  for (const measured of [null, "", "  "]) {
    const r = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, measured)])], ["tweak", DONE(["style.css"], ["D1"])], ...LONE([SAVE_EL])])
    expect(r.result?.fix.fixed).toEqual([])
  }
})

test("X114-3: a separate defect tagged D2 on Save does not hold D1 open", () => {
  const target = { rank: "MAJOR", selector: "#save", element: SAVE_BUTTON, rule: "2.5.8", title: "save target too small" }
  const r = run(ONE, [
    ["a11y:recheck", judged([check("D1", SAVE_BUTTON, "5:1")],
      [{ id: "D2", rank: "MAJOR", element: SAVE_BUTTON, rule: "2.5.8", title: "still 16 px" }])],
    ["tweak", { verdict: "PARTIAL", changed_files: ["style.css"], fixed: ["D1"] }],
    ...LONE([SAVE_EL, target]),
  ])
  expect(r.result?.fix.fixed).toEqual(["D1"])
  expect(r.result?.fix.batches[0]?.open).toEqual(["D2"])
  // An untagged finding of another rule on Save is a new finding, not D1; one of D1's rule holds it.
  const other = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "5:1")], [{ rank: "MAJOR", element: SAVE_BUTTON, rule: "2.5.8" }])],
    ["tweak", DONE(["style.css"], ["D1"])], ...LONE([SAVE_EL])])
  expect(other.result?.fix.fixed).toEqual(["D1"])
  const same = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "5:1")], [{ rank: "MAJOR", element: SAVE_BUTTON, rule: "1.4.3" }])],
    ["tweak", DONE(["style.css"], ["D1"])], ...LONE([SAVE_EL])])
  expect(same.result?.fix.fixed).toEqual([])
})

// Round 9 (X143): a defect's identity is (id or rule, element, viewport). D1 was 2:1 contrast on Save at 375 px;
// a PASS measured at 1440 px closed it on c93307de while fresh evidence still showed 2:1 at 375 px.
const SAVE_375 = { ...SAVE_EL, width: 375 }
const FIX_375: [string, unknown][] = [["tweak", DONE(["style.css"], ["D1"])], ...LONE([SAVE_375])]

test("X143-1: a PASS at 1440 px does not close D1 seen at 375 px", () => {
  const still375 = { rank: "MAJOR", element: SAVE_BUTTON, rule: "1.4.3", width: 375, measured: "2:1" }
  const r = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "7:1", "PASS", 1440)], [still375])], ...FIX_375])
  expect(r.result?.fix.fixed).toEqual([])
  expect(r.result?.fix.batches[0]?.open).toEqual(["D1"])
  expect(r.result?.fix.status).toBe("unverified")
  expect(r.result?.surfaces[0]?.gaps.join(" ")).toContain("[375] px")
  // The desktop PASS alone is still no proof for the mobile defect.
  const alone = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "7:1", "PASS", "1440px")])], ...FIX_375])
  expect(alone.result?.fix.fixed).toEqual([])
  // A PASS naming no width cannot be bound to a viewport.
  const none = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "7:1", "PASS", null)])], ...FIX_375])
  expect(none.result?.surfaces[0]?.gaps.join(" ")).toContain("element or width")
  // A PASS at 375 px with nothing open there fixes it; a 1440 px finding of the same rule is another defect.
  const desktop = { ...still375, width: 1440 }
  const ok = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "4.8:1", "PASS", "375 px")], [desktop])], ...FIX_375])
  expect(ok.result?.fix.fixed).toEqual(["D1"])
  expect(ok.result?.fix.status).toBe("applied")
  // A fresh same-rule finding with no width still holds it.
  const unknown = { ...still375, width: undefined }
  const held = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "4.8:1", "PASS", 375)], [unknown])], ...FIX_375])
  expect(held.result?.fix.fixed).toEqual([])
})

test("X143-2: a defect seen at two widths needs a PASS at each, and the recheck brief names them", () => {
  const both = LONE([SAVE_375, { ...SAVE_EL, width: 768 }])
  const fix: [string, unknown][] = [["tweak", DONE(["style.css"], ["D1"])], ...both]
  const half = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "5:1", "PASS", 375)])], ...fix])
  expect(half.result?.fix.fixed).toEqual([])
  expect(half.result?.surfaces[0]?.gaps.join(" ")).toContain("[768] px")
  const r = run(ONE, [["a11y:recheck", judged([check("D1", SAVE_BUTTON, "5:1", "PASS", [375, 768])])], ...fix])
  expect(r.result?.fix.fixed).toEqual(["D1"])
  const prompt = r.calls.find((c) => c.label.startsWith("a11y:recheck"))?.prompt ?? ""
  expect(prompt).toContain("'widths': [375, 768]")
})

test("Crew and pi ship the same workflow byte for byte", () => {
  const crew = readFileSync(SHIPPED[0])
  const pi = readFileSync(SHIPPED[1])
  expect(pi.equals(crew)).toBe(true)
})
