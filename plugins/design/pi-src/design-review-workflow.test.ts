import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { join } from "node:path"

// Runs the design-review Kiro Crew workflow against a fake ctx that mirrors kiro_crew.workflows.dsl:
// parallel and pipeline turn a raising thunk or stage into None, agent returns the scripted reply for its label.
const WORKFLOW = join(import.meta.dir, "..", "common", "workflows", "design-review.pi.py")

const HARNESS = `
import asyncio, json, sys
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

ns = {}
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
type Batch = { unit: string; status: string; reason?: string; urls: string[] }
type Fix = { status: string; fixes: { urls: string[] }[]; batches: Batch[] }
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

test("overlapping routes share one writer and one deduplicated fix", () => {
  const r = run({ fix: true }, [
    ["evidence:recheck", { ...EVIDENCE, computed: [{ contrast: 4.8 }] }],
    ...REVIEW,
    ["tweak", { changed_files: ["button.css"], fixed: ["PrimaryButton contrast"] }],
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
    ["tweak", { changed_files: ["button.css"] }],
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
    ["tweak", { changed_files: ["button.css"] }],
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
    ["tweak:primarybutton", { changed_files: ["button.css"] }],
    ["tweak:searchbox", { changed_files: ["search.css"] }],
    ...UNRELATED,
  ])
  const writers = r.calls.filter((c) => c.phase === "Tweak")
  expect(writers).toHaveLength(2)
  expect(r.max_writers).toBe(1)
  const button = writers.find((c) => c.label === "tweak:primarybutton")
  expect(button?.prompt).toContain("PrimaryButton")
  expect(button?.prompt).not.toContain("SearchBox")
  expect(r.result?.fix.status).toBe("applied")
  expect(r.result?.surfaces.every((s) => s.recheck.status === "rechecked")).toBe(true)
})

test("an escalation keeps its reason and is not no changes", () => {
  const reason = "needs a new focus token"
  const r = run({ fix: true }, [
    ["tweak:primarybutton", { changed_files: ["button.css"] }],
    ["tweak:searchbox", { changed_files: [], verdict: "ESCALATE", escalation: reason }],
    ...UNRELATED,
  ])
  const search = r.result?.fix.batches.find((b) => b.unit === "searchbox")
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
  const r = run({ fix: true }, [["tweak:searchbox", { changed_files: ["search.css"] }], ...UNRELATED])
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
      ["tweak", { changed_files: ["button.css"] }],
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
    ["tweak", { changed_files: ["button.css"] }],
  ])
  for (const s of r.result?.surfaces ?? []) {
    expect(s.recheck.status).toBe("incomplete")
    expect(s.recheck.gaps?.join(" ")).toContain("no browser tool")
  }
})
