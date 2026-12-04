import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApprovalAuthority } from "./authority.ts"
import { validateConfig } from "./config.ts"
import { type Deps, Run } from "./controller.ts"
import type { ResultRow } from "./engine/rows.ts"
import { addContender, applyRemeasure, chooseParent, memberBranch, memberNamed, pointEstimate, seedFrontier, suggestedMember } from "./frontier.ts"
import type { JobSpec } from "./jobs.ts"
import { reportPath, writeJsonAtomic } from "./state.ts"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-frontier-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const cfg = { cap: 5, parent: "least-explored" as const, remeasureEvery: 5, banditMinChildren: 2 }

describe("frontier state (pure parts of the adapter)", () => {
  test("estimates are oriented so that higher is better", () => {
    const rows = [{ case: "a", rep: 0, metrics: { score: 10, size: 100 }, gates: {}, status: "ok" }] as unknown as ResultRow[]
    expect(pointEstimate(rows, ["a"], [{ name: "score", direction: "higher" }, { name: "size", direction: "lower" }])).toEqual([10, -100])
  })

  test("a contender joins, the members it dominates leave, and the parent counts attempts and successes", () => {
    const f = seedFrontier("base", [10, -100], 1)
    const j1 = addContender(f, cfg, { variant: "v1", sha: "s1", values: [20, -150], round: 1 })
    expect(j1).toMatchObject({ joined: true, id: "m1" })
    expect(f.members.map((m) => m.id)).toEqual(["m0", "m1"])
    expect(f.members[0]).toMatchObject({ attempts: 1, successes: 1 })
    f.parentId = "m1"
    const j2 = addContender(f, cfg, { variant: "v2", sha: "s2", values: [25, -90], round: 2 })
    expect(j2.left.map((m) => m.id).sort()).toEqual(["m0", "m1"])
    expect(f.members.map((m) => m.id)).toEqual(["m2"])
    expect(f.retired.map((r) => r.reason)).toEqual(["dominated by m2", "dominated by m2"])
  })

  test("a dominated contender does not join and the parent counts a failed attempt", () => {
    const f = seedFrontier("base", [10, -100], 1)
    const r = addContender(f, cfg, { variant: "v1", sha: "s1", values: [5, -120], round: 1 })
    expect(r).toMatchObject({ joined: false, note: "dominated by m0" })
    expect(f.members.map((m) => m.id)).toEqual(["m0"])
    expect(f.members[0]).toMatchObject({ attempts: 1, successes: 0 })
    expect(f.nextId).toBe(1)
  })

  test("a full frontier evicts the most crowded member and the cap holds", () => {
    const f = seedFrontier("base", [0, 10], 1)
    for (const [i, v] of [[2, 8], [5, 5], [6, 4.9], [10, 0]].entries()) addContender(f, { ...cfg, cap: 4 }, { variant: `v${i}`, sha: `s${i}`, values: v as number[], round: i })
    expect(f.members).toHaveLength(4)
    expect(f.retired.length).toBe(1)
  })

  test("re-measured estimates rebuild the frontier and reset the schedule counter", () => {
    const f = seedFrontier("base", [10, -100], 1)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [20, -150], round: 1 })
    f.roundsSinceRemeasure = 3
    const left = applyRemeasure(f, cfg, new Map([["m1", { measured: "v1@r1", values: [8, -150] }]]))
    expect(left.map((m) => m.id)).toEqual(["m1"])
    expect(f.members.map((m) => m.id)).toEqual(["m0"])
    expect(f.roundsSinceRemeasure).toBe(0)
  })

  test("the knee is the suggested member, and a pick names one member as a whole word", () => {
    const f = seedFrontier("base", [0, 10], 1)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [10, 0], round: 1 })
    addContender(f, cfg, { variant: "v2", sha: "s2", values: [6, 6], round: 2 })
    expect(suggestedMember(f)?.id).toBe("m2")
    expect(memberNamed(f, "take m1 please")?.id).toBe("m1")
    expect(memberNamed(f, "m1 or m2")).toBeUndefined()
    expect(memberNamed(f, "m11")).toBeUndefined()
  })

  test("least-explored parent selection and the bandit's state are kept in the frontier", () => {
    const f = seedFrontier("base", [0, 10], 7)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [10, 0], round: 1 })
    expect(chooseParent(f, cfg).id).toBe("m1")
    const bandit = { ...cfg, parent: "bandit" as const, banditMinChildren: 1 }
    for (const m of f.members) m.attempts = 2
    const before = f.rngState
    chooseParent(f, bandit)
    expect(f.rngState).not.toBe(before)
    expect(memberBranch("r", "m3")).toBe("ratchet/r-m3")
  })
})

describe("frontier config", () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    run: "r1",
    command: "sh bench.sh",
    change_paths: ["src/**"],
    metrics: [
      { name: "score", role: "target", direction: "higher" },
      { name: "size", role: "target", direction: "lower" },
    ],
    ...over,
  })

  test("the frontier policy is accepted, with defaults", () => {
    const r = validateConfig(raw({ policy: "frontier" }))
    expect(r.ok && r.config.policy).toBe("frontier")
    expect(r.ok && r.config.frontier).toEqual({ cap: 5, parent: "least-explored", remeasureEvery: 5, banditMinChildren: 2 })
  })

  test("settings are read, and the ratchet policy keeps no frontier settings", () => {
    const r = validateConfig(raw({ policy: "frontier", frontier: { cap: 3, parent: "bandit", remeasure_every: 2, bandit_min_children: 1 }, stop: { max_rounds: 20 } }))
    expect(r.ok && r.config.frontier).toEqual({ cap: 3, parent: "bandit", remeasureEvery: 2, banditMinChildren: 1 })
    const plain = validateConfig(raw())
    expect(plain.ok && plain.config.frontier).toBeUndefined()
    expect(validateConfig(raw({ frontier: { cap: 3 } })).ok).toBe(false)
  })

  test("bad settings and a bandit run that would end during warm-up are refused", () => {
    expect((validateConfig(raw({ policy: "frontier", frontier: { cap: 1 } })) as { errors: string[] }).errors.join()).toContain("frontier.cap")
    expect((validateConfig(raw({ policy: "frontier", frontier: { parent: "random" } })) as { errors: string[] }).errors.join()).toContain("frontier.parent")
    const short = validateConfig(raw({ policy: "frontier", frontier: { parent: "bandit" }, stop: { max_rounds: 19 } })) as { errors: string[] }
    expect(short.errors.join()).toContain("bandit needs max_rounds of at least 20")
    expect(validateConfig(raw({ policy: "frontier", frontier: { parent: "bandit" } })).ok).toBe(true)
    expect((validateConfig(raw({ policy: "pareto" })) as { errors: string[] }).errors.join()).toContain('"ratchet" or "frontier"')
  })
})

// ---------------------------------------------------------------------------------------------
// The controller on a temporary repository, with the fake harness: the launcher records jobs and the
// test writes the rows a worker would have written.

const ctx = (answer = "Approve", feedback = "") => ({
  mode: "rpc",
  hasUI: true,
  ui: { select: async () => answer, input: async () => feedback, custom: async () => undefined as never },
})

type Harness = { run: Run; specs: JobSpec[]; clock: { t: number }; deps: Deps; dir: string }

const params = (run: string, over: Record<string, unknown> = {}) => ({
  run,
  command: "sh bench.sh",
  cases: ["default"],
  change_paths: ["src/**"],
  frozen_paths: ["bench.sh"],
  policy: "frontier",
  frontier: { remeasure_every: 2 },
  metrics: [
    { name: "score", role: "target", direction: "higher" },
    { name: "size", role: "target", direction: "lower" },
    { name: "wall_s", role: "guard", direction: "lower", budget: 0.5 },
  ],
  rigor: "medium",
  overrides: { intervals: false, interleave: true, baselineRemeasureEvery: 1, reps: 3, minEffectFraction: 0.01 },
  ...over,
})

function harness(name: string, over: Record<string, unknown> = {}, extra: Partial<Deps> = {}): Harness {
  const dir = join(root, name)
  mkdirSync(join(dir, "src"), { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "t@t")
  git(dir, "config", "user.name", "t")
  writeFileSync(join(dir, "src", "a.txt"), "0\n")
  writeFileSync(join(dir, "bench.sh"), "echo METRIC score=1\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  const specs: JobSpec[] = []
  const clock = { t: 1_000_000 }
  const deps: Deps = {
    now: () => clock.t,
    authority: new ApprovalAuthority(),
    launch: (spec) => {
      specs.push(spec)
      return {}
    },
    useWt: false,
    worktreeRoot: join(root, `${name}-wt`),
    ...extra,
  }
  const r = Run.init(params(name, over), dir, deps)
  if (!r.ok) throw new Error(r.errors.join("; "))
  return { run: r.run, specs, clock, deps, dir }
}

const writeRows = (run: Run, variant: string, m: Record<string, number>) => {
  const dir = join(run.dir, variant)
  mkdirSync(dir, { recursive: true })
  const rows = [0, 1, 2].map((rep) => ({ case: "default", rep, metrics: m, gates: {}, status: "ok" }))
  appendFileSync(join(dir, "results.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""))
}

const finishJob = (h: Harness, spec: JobSpec) => writeJsonAtomic(spec.doneFile, { id: spec.id, ok: true, launched: 1, stopped: false, issues: [], finishedAtMs: h.clock.t })
const m = (score: number, size: number) => ({ score, size, wall_s: 0.2 })
const BASE = m(10, 100)

async function running(name: string, over: Record<string, unknown> = {}, extra: Partial<Deps> = {}): Promise<Harness> {
  const h = harness(name, over, extra)
  const s = h.run.state()
  s.pilot = { baselineMeans: { score: 10, size: 100, wall_s: 0.2 }, table: [], at: 0 }
  s.phase = "piloted"
  h.run.save(s)
  expect((await h.run.approve(ctx())).ok).toBe(true)
  writeRows(h.run, "baseline", BASE)
  finishJob(h, h.specs[0] as JobSpec)
  expect(h.run.poll()?.message).toContain("Baseline measured")
  h.run.ackWake(h.run.state().wake?.id ?? "")
  return h
}

let edit = 0
/** Attempt a change, write the rows each arm would have, finish the job and gate it. */
function round(h: Harness, candidate: Record<string, number>, parent: Record<string, number>): string {
  writeFileSync(join(h.run.state().worktree, "src", "a.txt"), `${++edit}\n`)
  expect(h.run.attempt({ summary: "change", reason: "r" }).ok).toBe(true)
  const pending = h.run.state().pending
  const spec = h.specs[h.specs.length - 1] as JobSpec
  for (const arm of pending?.arms ?? []) writeRows(h.run, arm.variant, arm.role === "candidate" ? candidate : arm.role === "parent" ? parent : BASE)
  finishJob(h, spec)
  const wake = h.run.poll()
  h.run.ackWake(h.run.state().wake?.id ?? "")
  return wake?.message ?? ""
}

/** Finish the re-measurement job that the controller started, with these estimates by member variant. */
function remeasured(h: Harness, byVariant: Record<string, Record<string, number>>): string {
  const p = h.run.state().pending
  expect(p?.kind).toBe("remeasure")
  for (const arm of p?.arms ?? []) writeRows(h.run, arm.variant, byVariant[arm.variant.split("@")[0] as string] ?? BASE)
  finishJob(h, h.specs[h.specs.length - 1] as JobSpec)
  const wake = h.run.poll()
  h.run.ackWake(h.run.state().wake?.id ?? "")
  return wake?.message ?? ""
}

const branches = (h: Harness, name: string) => git(h.dir, "branch", "--list", `ratchet/${name}*`, "--format=%(refname:short)").split("\n").filter(Boolean).sort()

describe("frontier run on a temporary repository", () => {
  test("member branches exist, never collide with the run branch, and the baseline is m0", async () => {
    const h = await running("fr1")
    expect(branches(h, "fr1")).toEqual(["ratchet/fr1", "ratchet/fr1-m0"])
    const msg = round(h, m(20, 150), BASE)
    expect(msg).toContain("Round 1")
    expect(branches(h, "fr1")).toEqual(["ratchet/fr1", "ratchet/fr1-m0", "ratchet/fr1-m1"])
    const s = h.run.state()
    expect(s.rounds[0]?.decision).toBe("keep")
    expect(git(h.dir, "rev-parse", "ratchet/fr1-m1")).toBe(s.rounds[0]?.sha as string)
    expect(git(h.dir, "rev-parse", "ratchet/fr1-m0")).toBe(s.baseline.sha)
    expect(msg).toContain("Frontier: m0, m1")
  })

  test("a trade-off joins next to its parent, and the next candidate is built on the least explored member", async () => {
    const h = await running("fr2")
    round(h, m(20, 150), BASE)
    const s = h.run.state()
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0", "m1"])
    // m1 has no children yet, m0 has one: m1 is the parent.
    expect(s.frontier?.parentId).toBe("m1")
    expect(s.best.variant).toBe("v1")
    expect(git(s.worktree, "rev-parse", "HEAD")).toBe(s.rounds[0]?.sha as string)
  })

  test("a candidate that a member dominates is reverted and gets no branch", async () => {
    const h = await running("fr3", { frontier: { remeasure_every: 5 } })
    round(h, m(20, 150), BASE)
    // Better than its parent m1 on size, so it contends; worse than the baseline member m0 on both targets, so m0 dominates it.
    const msg = round(h, m(8, 140), m(20, 150))
    const s = h.run.state()
    expect(s.rounds[1]?.decision).toBe("revert")
    expect(s.rounds[1]?.reasons[0]).toContain("dominated by m0")
    expect(s.rounds[1]?.redacted).toEqual(["not kept"])
    expect(branches(h, "fr3")).toEqual(["ratchet/fr3", "ratchet/fr3-m0", "ratchet/fr3-m1"])
    expect(msg).toContain("REVERT")
  })

  test("re-measurement every remeasure_every rounds rebuilds the frontier and the wake carries the round", async () => {
    const h = await running("fr4")
    round(h, m(20, 150), BASE)
    // Round 2 ends the second round: the controller starts a re-measurement and holds the round message back.
    writeFileSync(join(h.run.state().worktree, "src", "a.txt"), "x\n")
    expect(h.run.attempt({ summary: "c", reason: "r" }).ok).toBe(true)
    for (const arm of h.run.state().pending?.arms ?? []) writeRows(h.run, arm.variant, arm.role === "candidate" ? m(18, 140) : arm.role === "parent" ? m(20, 150) : BASE)
    finishJob(h, h.specs[h.specs.length - 1] as JobSpec)
    expect(h.run.poll()).toBeNull()
    const p = h.run.state().pending
    expect(p?.kind).toBe("remeasure")
    expect(p?.arms.map((a) => a.variant)).toEqual(["baseline@r2", "v1@r2", "v2@r2"])
    expect(h.run.state().frontier?.carry).toContain("Round 2")
    // v2 turns out worse than v1 on both targets once everything is measured together.
    const msg = remeasured(h, { baseline: BASE, v1: m(20, 150), v2: m(15, 170) })
    const s = h.run.state()
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0", "m1"])
    expect(s.frontier?.retired.map((r) => r.id)).toEqual(["m2"])
    expect(s.frontier?.roundsSinceRemeasure).toBe(0)
    expect(msg).toContain("Round 2")
    expect(msg).toContain("Re-measured 3 member(s)")
    expect(branches(h, "fr4")).toEqual(["ratchet/fr4", "ratchet/fr4-m0", "ratchet/fr4-m1"])
    expect(s.frontier?.members[1]?.measured).toBe("v1@r2")
  })

  test("finish re-measures the members before the frontier is final, then the user's pick moves the run branch", async () => {
    const h = await running("fr5")
    round(h, m(20, 150), BASE)
    const out = h.run.finish()
    expect(out.text).toContain("Re-measuring the 2 frontier members")
    expect(h.run.state().finishRequested).toBe(true)
    const msg = remeasured(h, { baseline: BASE, v1: m(21, 150) })
    expect(msg).toContain("Run finished")
    const s = h.run.state()
    expect(s.phase).toBe("finished")
    expect(s.frontier?.members[1]?.values).toEqual([21, -150])
    const report = readFileSync(reportPath(s.worktree, "fr5"), "utf8")
    expect(report).toContain("## Frontier trade-off")
    expect(report).toContain("| m1 | v1 | `ratchet/fr5-m1`")
    // The run branch is at the suggested member (the knee of two members: the older one on a tie) until the pick.
    const knee = s.frontier?.members.find((x) => x.id === (report.match(/\| (m\d) \|[^\n]*knee/)?.[1] as string))
    expect(git(h.dir, "rev-parse", "ratchet/fr5")).toBe(knee?.sha as string)
    const done = await h.run.finishAndPublish(undefined, ctx("Revise (with feedback)", "m0 please"))
    expect(done.text).toContain("Frontier pick: m0")
    const after = h.run.state()
    expect(after.frontier?.pick).toEqual({ id: "m0", channel: "pi-dialog" })
    expect(git(h.dir, "rev-parse", "ratchet/fr5")).toBe(after.baseline.sha)
    expect(readFileSync(reportPath(after.worktree, "fr5"), "utf8")).toContain("The user picked m0")
  })

  test("approving the pick takes the suggested member; abort and an unnamed revision pick none", async () => {
    const approve = await running("fr6")
    round(approve, m(20, 150), BASE)
    approve.run.finish()
    remeasured(approve, { baseline: BASE, v1: m(20, 150) })
    const out = await approve.run.finishAndPublish(undefined, ctx("Approve"))
    const picked = approve.run.state().frontier?.pick?.id as string
    expect(out.text).toContain(`Frontier pick: ${picked}`)
    expect(git(approve.dir, "rev-parse", "ratchet/fr6")).toBe(approve.run.state().frontier?.members.find((x) => x.id === picked)?.sha as string)

    for (const [name, answer] of [["fr7", "Abort"], ["fr8", "Revise (with feedback)"]] as const) {
      const h = await running(name)
      round(h, m(20, 150), BASE)
      h.run.finish()
      remeasured(h, { baseline: BASE, v1: m(20, 150) })
      const res = await h.run.finishAndPublish(undefined, ctx(answer, "something else"))
      expect(res.text).toContain("No member was picked")
      expect(h.run.state().frontier?.pick).toBeUndefined()
      expect(readFileSync(reportPath(h.run.worktree, name), "utf8")).toContain("No member was picked")
    }
  })

  test("without a UI nobody is asked and the run branch stays at the suggested member", async () => {
    const h = await running("fr9")
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(20, 150) })
    const res = await h.run.finishAndPublish(undefined, undefined)
    expect(res.text).toContain("no UI to ask the user")
  })

  test("the pick asks the Inbox first and falls back to the pi dialog; tests never reach a live Inbox", async () => {
    const calls: string[][] = []
    const inbox = async (args: string[]) => {
      calls.push(args)
      return { code: 1, stdout: "", stderr: "inbox is off" }
    }
    const h = await running("fr10", {}, { inbox })
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(20, 150) })
    const res = await h.run.finishAndPublish(undefined, ctx("Approve"))
    expect(calls[0]).toEqual(["--version"])
    expect(res.text).toContain("Frontier pick")
    expect(h.run.state().frontier?.pick?.channel).toBe("pi-dialog")
  })

  test("a run that kept nothing finishes at the baseline and asks nobody", async () => {
    const h = await running("fr11")
    round(h, m(5, 200), BASE)
    const res = await h.run.finishAndPublish(undefined, ctx("Approve"))
    expect(res.ok).toBe(true)
    expect(res.text).not.toContain("Frontier pick")
    const s = h.run.state()
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0"])
    expect(existsSync(reportPath(s.worktree, "fr11"))).toBe(true)
    expect(readFileSync(reportPath(s.worktree, "fr11"), "utf8")).toContain("No candidate joined the frontier")
  })

  test("finalize refuses a frontier run", async () => {
    const h = await running("fr13")
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(20, 150) })
    const out = await h.run.finalize(ctx())
    expect(out.ok).toBe(false)
    expect(out.text).toContain("finalize works on ratchet runs")
  })

  test("the plateau stop rule counts rounds without a new member", async () => {
    const h = await running("fr12", { stop: { plateau: 2 } })
    round(h, m(5, 200), BASE)
    const msg = round(h, m(5, 210), BASE)
    expect(h.run.state().stopped.map((x) => x.rule)).toEqual(["plateau"])
    expect(msg).toContain("2 rounds in a row without a new frontier member")
  })
})
