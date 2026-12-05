import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inboxChannel } from "./approvals-inbox.ts"
import { ApprovalAuthority } from "./authority.ts"
import { validateConfig } from "./config.ts"
import { type Deps, Run } from "./controller.ts"
import type { ResultRow } from "./engine/rows.ts"
import { addContender, applyRemeasure, chooseParent, memberBranch, pointEstimate, seedFrontier, suggestedMember, syncMemberBranches } from "./frontier.ts"
import type { JobSpec } from "./jobs.ts"
import { reportPath, writeJsonAtomic } from "./state.ts"

setDefaultTimeout(30_000)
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

  test("the knee is the suggested member", () => {
    const f = seedFrontier("base", [0, 10], 1)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [10, 0], round: 1 })
    addContender(f, cfg, { variant: "v2", sha: "s2", values: [6, 6], round: 2 })
    expect(suggestedMember(f)?.id).toBe("m2")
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
    expect(memberBranch("r", "m3")).toBe("refs/ratchet/r/members/m3")
  })
})

describe("member refs", () => {
  const repo = (name: string) => {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    git(dir, "init", "-q", "-b", "main")
    git(dir, "config", "user.email", "t@t")
    git(dir, "config", "user.name", "t")
    writeFileSync(join(dir, "a"), "1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "-m", "init")
    return dir
  }

  test("the run `speed` and a run `speed-m1` cannot touch each other's refs or branches", () => {
    const dir = repo("refs1")
    const sha = git(dir, "rev-parse", "HEAD")
    git(dir, "branch", "ratchet/speed-m1", sha)
    const f = seedFrontier(sha, [1], 1)
    expect(syncMemberBranches(dir, "speed", f)).toEqual([])
    expect(git(dir, "rev-parse", "ratchet/speed-m1")).toBe(sha)
    expect(git(dir, "rev-parse", "refs/ratchet/speed/members/m0")).toBe(sha)
    expect(git(dir, "for-each-ref", "refs/ratchet/speed-m1")).toBe("")
  })

  test("a ref that exists with another commit and no record is left alone and reported; deletes need the record", () => {
    const dir = repo("refs2")
    const sha = git(dir, "rev-parse", "HEAD")
    writeFileSync(join(dir, "a"), "2\n")
    git(dir, "commit", "-qam", "two")
    const other = git(dir, "rev-parse", "HEAD")
    git(dir, "update-ref", "refs/ratchet/r/members/m0", other)
    const f = seedFrontier(sha, [1], 1)
    const problems = syncMemberBranches(dir, "r", f)
    expect(problems.join()).toContain("not owned by this run")
    expect(git(dir, "rev-parse", "refs/ratchet/r/members/m0")).toBe(other)
    // Not recorded, so a member that leaves does not delete it either.
    syncMemberBranches(dir, "r", { ...f, members: [] }, f.members as never)
    expect(git(dir, "rev-parse", "refs/ratchet/r/members/m0")).toBe(other)
    // A ref the run owns is moved and deleted, but not when someone else changed it since.
    const g = seedFrontier(sha, [1], 1)
    expect(syncMemberBranches(dir, "r2", g)).toEqual([])
    git(dir, "update-ref", "refs/ratchet/r2/members/m0", other)
    expect(syncMemberBranches(dir, "r2", { ...g, members: [], refs: g.refs }, g.members as never).join()).toContain("not deleted")
    expect(git(dir, "rev-parse", "refs/ratchet/r2/members/m0")).toBe(other)
  })

  test("a fresh parent estimate decides the comparison, not the stored one", () => {
    const f = seedFrontier("base", [10, 10], 1)
    const stale = addContender(seedFrontier("base", [10, 10], 1), cfg, { variant: "v1", sha: "s1", values: [9, 9], round: 1 })
    expect(stale.joined).toBe(false)
    const fresh = addContender(f, cfg, { variant: "v1", sha: "s1", values: [9, 9], round: 1 }, { values: [8, 8], measured: "baseline@p1" })
    expect(fresh.joined).toBe(true)
    expect(f.members.map((m) => m.id)).toEqual(["m1"])
    expect(f.retired[0]?.reason).toBe("dominated by m1")
  })

  test("an infeasible member never dominates and leaves with its reason, unless nobody would stay", () => {
    const f = seedFrontier("base", [10, 10], 1)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [20, 1], round: 1 })
    addContender(f, cfg, { variant: "v2", sha: "s2", values: [5, 15], round: 2 })
    const left = applyRemeasure(f, cfg, new Map([["m2", { measured: "v2@r2", values: [5, 15] }]]), new Map([["m1", "a gate failed"]]))
    expect(left.map((m) => m.id)).toEqual(["m1"])
    expect(f.retired.at(-1)?.reason).toBe("infeasible after re-measurement: a gate failed")
    const g = seedFrontier("base", [10, 10], 1)
    expect(applyRemeasure(g, cfg, new Map(), new Map([["m0", "guard over budget: wall_s"]]))).toEqual([])
    expect(g.members.map((m) => m.id)).toEqual(["m0"])
  })

  test("a refreshed parent point triggers a full non-dominated rebuild, not the incremental update", () => {
    const f = seedFrontier("base", [10, 4], 1)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [4, 10], round: 1 })
    f.parentId = "m1"
    // m1 is refreshed to (3, 3); the contender (5, 2) beats its parent on one target, but m0 dominates both.
    const r = addContender(f, cfg, { variant: "v2", sha: "s2", values: [5, 2], round: 2 }, { values: [3, 3], measured: "v1@p2" })
    expect(r.joined).toBe(false)
    expect(f.members.map((m) => m.id)).toEqual(["m0"])
    expect(r.left.map((m) => m.id)).toEqual(["m1"])
    expect(f.retired.at(-1)).toMatchObject({ id: "m1", reason: "dominated by m0" })
  })

  test("members still missing slots are held out of the rebuild; with none validated nothing is suggested", () => {
    const f = seedFrontier("base", [10, -100], 1)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [20, -150], round: 1 })
    const left = applyRemeasure(f, cfg, new Map([["m0", { measured: "baseline@r1", values: [10, -160] }]]), new Map(), new Set(["m1"]))
    expect(left).toEqual([])
    expect(f.members.map((m) => [m.id, ...m.values])).toEqual([["m0", 10, -160], ["m1", 20, -150]])
    expect(f.unvalidated).toBeUndefined()
    applyRemeasure(f, cfg, new Map(), new Map(), new Set(["m0", "m1"]))
    expect(f.unvalidated).toBeDefined()
    expect(f.members).toHaveLength(2)
    expect(suggestedMember(f)).toBeUndefined()
  })

  test("a stale member never eliminates anyone in later rounds, is not suggested, and a complete re-measurement clears it", () => {
    const f = seedFrontier("base", [10, -100], 1)
    addContender(f, cfg, { variant: "v1", sha: "s1", values: [20, -150], round: 1 })
    applyRemeasure(f, cfg, new Map([["m0", { measured: "baseline@r1", values: [10, -160] }]]), new Map(), new Set(["m1"]))
    expect(f.members.find((m) => m.id === "m1")?.stale).toBe(true)
    f.parentId = "m0"
    const r = addContender(f, cfg, { variant: "v2", sha: "s2", values: [12, -170], round: 3 }, { values: [11, -160], measured: "baseline@p3" })
    expect(r.joined).toBe(true)
    expect(f.members.map((m) => m.id)).toEqual(["m0", "m1", "m2"])
    expect(f.retired).toEqual([])
    expect(suggestedMember(f)?.id).not.toBe("m1")
    // A later full rebuild without m1's data keeps it stale too.
    applyRemeasure(f, cfg, new Map([["m0", { measured: "baseline@r4", values: [11, -160] }]]), new Map(), new Set(["m1", "m2"]))
    expect(f.members.filter((m) => m.stale).map((m) => m.id)).toEqual(["m1", "m2"])
    applyRemeasure(f, cfg, new Map([["m0", { measured: "baseline@r5", values: [11, -160] }], ["m1", { measured: "v1@r5", values: [20, -150] }], ["m2", { measured: "v2@r5", values: [12, -170] }]]))
    expect(f.members.some((m) => m.stale)).toBe(false)
    expect(f.members.map((m) => m.id)).toEqual(["m1"])
  })

  test("a member ref that moved outside the run is reported and left alone, even when the record matches the member", () => {
    const dir = join(root, "cas")
    mkdirSync(dir, { recursive: true })
    git(dir, "init", "-q", "-b", "main")
    git(dir, "config", "user.email", "t@t")
    git(dir, "config", "user.name", "t")
    writeFileSync(join(dir, "a"), "1")
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "-m", "one")
    const one = git(dir, "rev-parse", "HEAD")
    writeFileSync(join(dir, "a"), "2")
    git(dir, "commit", "-q", "-am", "two")
    const two = git(dir, "rev-parse", "HEAD")
    const f = seedFrontier(one, [1], 1)
    expect(syncMemberBranches(dir, "cas", f)).toEqual([])
    git(dir, "update-ref", memberBranch("cas", "m0"), two)
    const notes = syncMemberBranches(dir, "cas", f)
    expect(notes.join()).toContain("moved outside this run")
    expect(git(dir, "rev-parse", memberBranch("cas", "m0"))).toBe(two)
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

/** A pi dialog that records what it was asked and answers a select with `answer`; input is free text and must never pick. */
const pickCtx = (answer: string, feedback = "") => {
  const asked: { title: string; options: string[] }[] = []
  return {
    asked,
    mode: "rpc",
    hasUI: true,
    ui: {
      select: async (title: string, options: string[]) => {
        asked.push({ title, options })
        return answer
      },
      input: async () => feedback,
      custom: async () => undefined as never,
    },
  }
}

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

const branches = (h: Harness, name: string) => [
  ...git(h.dir, "branch", "--list", `ratchet/${name}*`, "--format=%(refname:short)").split("\n").filter(Boolean),
  ...git(h.dir, "for-each-ref", `refs/ratchet/${name}/members`, "--format=%(refname)").split("\n").filter(Boolean),
].sort()

describe("frontier run on a temporary repository", () => {
  test("member branches exist, never collide with the run branch, and the baseline is m0", async () => {
    const h = await running("fr1")
    expect(branches(h, "fr1")).toEqual(["ratchet/fr1", "refs/ratchet/fr1/members/m0"])
    const msg = round(h, m(20, 150), BASE)
    expect(msg).toContain("Round 1")
    expect(branches(h, "fr1")).toEqual(["ratchet/fr1", "refs/ratchet/fr1/members/m0", "refs/ratchet/fr1/members/m1"])
    const s = h.run.state()
    expect(s.rounds[0]?.decision).toBe("keep")
    expect(git(h.dir, "rev-parse", "refs/ratchet/fr1/members/m1")).toBe(s.rounds[0]?.sha as string)
    expect(git(h.dir, "rev-parse", "refs/ratchet/fr1/members/m0")).toBe(s.baseline.sha)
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
    expect(branches(h, "fr3")).toEqual(["ratchet/fr3", "refs/ratchet/fr3/members/m0", "refs/ratchet/fr3/members/m1"])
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
    expect(branches(h, "fr4")).toEqual(["ratchet/fr4", "refs/ratchet/fr4/members/m0", "refs/ratchet/fr4/members/m1"])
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
    expect(report).toContain("| m1 | v1 | `refs/ratchet/fr5/members/m1`")
    // The run branch is at the suggested member (the knee of two members: the older one on a tie) until the pick.
    const knee = s.frontier?.members.find((x) => x.id === (report.match(/\| (m\d) \|[^\n]*knee/)?.[1] as string))
    expect(git(h.dir, "rev-parse", "ratchet/fr5")).toBe(knee?.sha as string)
    const done = await h.run.finishAndPublish(undefined, pickCtx("m0"))
    expect(done.text).toContain("Frontier pick: m0")
    const after = h.run.state()
    expect(after.frontier?.pick).toEqual({ id: "m0", channel: "pi-dialog" })
    expect(git(after.worktree, "rev-parse", "HEAD")).toBe(after.baseline.sha)
    expect(git(h.dir, "rev-parse", "ratchet/fr5")).toBe(after.baseline.sha)
    expect(readFileSync(reportPath(after.worktree, "fr5"), "utf8")).toContain("The user picked m0")
  })

  test("the dialog is a select of member ids; choosing the suggested id picks it; Abort, Approve, a revision and feedback pick none", async () => {
    const approve = await running("fr6")
    round(approve, m(20, 150), BASE)
    approve.run.finish()
    remeasured(approve, { baseline: BASE, v1: m(20, 150) })
    const knee = suggestedMember(approve.run.state().frontier as never)?.id as string
    const dialog = pickCtx(knee)
    const out = await approve.run.finishAndPublish(undefined, dialog)
    expect(dialog.asked[0]?.options).toEqual(["m0", "m1", "Abort"])
    const picked = approve.run.state().frontier?.pick?.id as string
    expect(picked).toBe(knee)
    expect(out.text).toContain(`Frontier pick: ${picked}`)
    expect(git(approve.dir, "rev-parse", "ratchet/fr6")).toBe(approve.run.state().frontier?.members.find((x) => x.id === picked)?.sha as string)

    for (const [name, answer, feedback] of [["fr7", "Abort", ""], ["fr8", "Revise (with feedback)", "do not pick m1"], ["fr8b", "Approve", ""], ["fr8c", "m1 please", ""]] as const) {
      const h = await running(name)
      round(h, m(20, 150), BASE)
      h.run.finish()
      remeasured(h, { baseline: BASE, v1: m(20, 150) })
      const res = await h.run.finishAndPublish(undefined, pickCtx(answer, feedback))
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
    const res = await h.run.finishAndPublish(undefined, pickCtx("m0"))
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

  test("a re-measurement that fails a guard budget removes the member and it never dominates", async () => {
    const h = await running("fr14")
    round(h, m(20, 150), BASE)
    h.run.finish()
    // v1 would dominate everything on its targets, but its guard is far over budget.
    const msg = remeasured(h, { baseline: BASE, v1: { score: 30, size: 10, wall_s: 5 } })
    const s = h.run.state()
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0"])
    expect(s.frontier?.retired.map((r) => r.reason)).toEqual(["infeasible after re-measurement: guard over budget: wall_s"])
    expect(msg).toContain("never dominate")
    expect(git(h.dir, "for-each-ref", "refs/ratchet/fr14/members", "--format=%(refname)")).toBe("refs/ratchet/fr14/members/m0")
  })

  test("a member ref that another party made is left alone and the gate message says so", async () => {
    const h = await running("fr15")
    git(h.dir, "update-ref", "refs/ratchet/fr15/members/m1", h.run.state().baseline.sha)
    const msg = round(h, m(20, 150), BASE)
    expect(msg).toContain("not owned by this run")
    expect(git(h.dir, "rev-parse", "refs/ratchet/fr15/members/m1")).toBe(h.run.state().baseline.sha)
    expect(h.run.state().frontier?.members.map((x) => x.id)).toEqual(["m0", "m1"])
  })

  test("the Inbox pick offers the member ids and Abort, and only an exact id picks", async () => {
    for (const [name, label, want] of [["fr16", "m0", "m0"], ["fr17", "Approve", undefined], ["fr18", "Abort", undefined]] as const) {
      const h = await running(name)
      round(h, m(20, 150), BASE)
      h.run.finish()
      remeasured(h, { baseline: BASE, v1: m(20, 150) })
      const bodies: string[] = []
      let prompt = ""
      const inbox = async (args: string[]) => {
        if (args[0] === "--version") return { code: 0, stdout: "plannotator 0.29.17\n", stderr: "" }
        const body = JSON.parse(args[3] as string) as { body?: string }
        if (args[2] === "send_message") prompt = (body.body ?? "").split(":::question\n")[1]?.split("\n")[0] ?? ""
        const reply = args[2] === "send_message" ? { message_id: "M", thread_id: "T", questions: [{ prompt, key: "K" }] } : { thread: { messages: [{ id: "M", questions: [{ key: "K", prompt, message_id: "M", state: "sent", answer: { selected: [label] } }] }] } }
        if (args[2] === "send_message") bodies.push(body.body ?? "")
        return { code: 0, stdout: JSON.stringify(reply), stderr: "" }
      }
      const never = { name: "never", ask: async () => ({ kind: "abort" as const }) }
      const channel = inboxChannel({ run: inbox, fallback: never, nonce: () => "n", sleep: async () => {}, pollMs: 0 })
      await h.run.finishAndPublish(undefined, pickCtx("m1"), [channel])
      expect(bodies[0]).toContain("- [ ] m0")
      expect(bodies[0]).toContain("- [ ] Abort")
      expect(bodies[0]).not.toContain("- [ ] Approve")
      expect(h.run.state().frontier?.pick?.id).toBe(want)
      if (want) expect(h.run.state().frontier?.pick?.channel).toBe("inbox")
    }
  })

  /** A finish asked for during a round's measurement, then the production wake: gate, re-measurement, pick, publish. */
  async function deferredFinish(name: string, over: Record<string, unknown>, onPush?: (cwd: string) => void) {
    const gh: string[][] = []
    const all: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args, cwd) => {
      all.push([cmd, ...args])
      if (cmd === "git" && args[0] === "push") onPush?.(cwd ?? ".")
      if (cmd === "gh") gh.push(args)
      // The pinned push reads the branch tip and the worktree HEAD (#295): answer those from the real repository.
      if (cmd === "git" && args[0] === "rev-parse") {
        try {
          return { code: 0, stdout: `${git(cwd ?? ".", ...args)}\n`, stderr: "" }
        } catch {
          return { code: 1, stdout: "", stderr: "" }
        }
      }
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    const h = await running(name, { frontier: { remeasure_every: 9 }, ...over }, { runCmd })
    round(h, m(20, 150), BASE)
    writeFileSync(join(h.run.state().worktree, "src", "a.txt"), "deferred\n")
    expect(h.run.attempt({ summary: "c", reason: "r" }).ok).toBe(true)
    expect(h.run.finish().text).toContain("A measurement is running")
    for (const arm of h.run.state().pending?.arms ?? []) writeRows(h.run, arm.variant, arm.role === "candidate" ? m(18, 140) : arm.role === "parent" ? m(20, 150) : BASE)
    finishJob(h, h.specs[h.specs.length - 1] as JobSpec)
    // The round gate does not finish: the members are measured together first.
    expect(h.run.poll()).toBeNull()
    expect(h.run.state().phase).not.toBe("finished")
    expect(h.run.state().finishRequested).toBe(true)
    const wake = remeasured(h, { baseline: BASE, v1: m(20, 150), v2: m(18, 140) })
    expect(wake).toContain("Run finished")
    expect(wake).toContain("Round 2")
    return { h, gh, all }
  }

  test("deferred finish with the pull request off: the pick is asked with the session context", async () => {
    const { h, gh } = await deferredFinish("fd1", { pr: "off" })
    expect(h.run.state().publishRequested).toBe(true)
    expect(h.run.state().frontier?.members.map((x) => x.id)).toEqual(["m0", "m1", "m2"])
    // The extension's poll loop: no context, no pick; with the session context, the pick.
    const dialog = pickCtx("m0")
    const out = await h.run.publishIfRequested(undefined, dialog)
    expect(dialog.asked).toHaveLength(1)
    expect(out?.text).toContain("Frontier pick: m0")
    const s = h.run.state()
    expect(s.frontier?.pick?.id).toBe("m0")
    expect(git(h.dir, "rev-parse", "ratchet/fd1")).toBe(s.baseline.sha)
    expect(s.published).toBeDefined()
    expect(s.publishRequested).toBe(false)
    expect(gh).toEqual([])
    expect(await h.run.publishIfRequested(undefined, pickCtx("m1"))).toBeNull()
  })

  test("deferred finish with the pull request on: the pick comes before the pull request", async () => {
    const { h, gh } = await deferredFinish("fd2", { pr: "ready" })
    let ghAtAsk = -1
    const dialog = pickCtx("m1")
    const select = dialog.ui.select
    dialog.ui.select = async (title: string, options: string[]) => {
      ghAtAsk = gh.length
      return select(title, options)
    }
    const out = await h.run.publishIfRequested(undefined, dialog)
    expect(ghAtAsk).toBe(0)
    expect(gh).toHaveLength(1)
    expect(out?.text).toContain("Frontier pick: m1")
    const s = h.run.state()
    expect(git(h.dir, "rev-parse", "ratchet/fd2")).toBe(s.frontier?.members.find((x) => x.id === "m1")?.sha as string)
    expect(s.published?.pr.status).toBe("opened")
  })

  test("deferred finish without a session context records why nobody was asked", async () => {
    const { h } = await deferredFinish("fd3", { pr: "off" })
    const out = await h.run.publishIfRequested(undefined, undefined)
    expect(out?.text).toContain("no UI to ask the user")
    expect(h.run.state().frontier?.pick).toBeUndefined()
  })

  test("finalize refuses a frontier run", async () => {
    const h = await running("fr13")
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(20, 150) })
    const out = await h.run.finalize(ctx())
    expect(out.ok).toBe(false)
    expect(out.text).toContain("finalize works on ratchet runs")
    expect(out.text).toContain("refs/ratchet/<run>/members/m<N>")
    expect(out.text).not.toContain("ratchet/<run>-m<N>")
  })

  /** Finish the re-measurement job and its retries; an arm whose `rowsFor` is undefined never emits a row. Returns the gate message. */
  function drainRemeasure(h: Harness, rowsFor: (variant: string) => Record<string, number> | undefined): string {
    expect(h.run.state().pending?.kind).toBe("remeasure")
    for (const arm of h.run.state().pending?.arms ?? []) {
      const r = rowsFor(arm.variant.split("@")[0] as string)
      if (r) writeRows(h.run, arm.variant, r)
    }
    let wake = ""
    for (let i = 0; i < 5 && h.run.state().pending; i++) {
      finishJob(h, h.specs[h.specs.length - 1] as JobSpec)
      const w = h.run.poll()
      if (w) {
        h.run.ackWake(w.id)
        wake = w.message
      }
    }
    return wake
  }

  test("an arm still missing slots after the retries is held out of the rebuild and cannot eliminate a valid member", async () => {
    const h = await running("fr20")
    round(h, m(20, 150), BASE)
    h.run.finish()
    // The stale m1 would dominate m0's new point; m1 never emits a row.
    const msg = drainRemeasure(h, (v) => (v === "baseline" ? m(10, 160) : undefined))
    const s = h.run.state()
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0", "m1"])
    expect(s.frontier?.members[1]?.values).toEqual([20, -150])
    expect(s.frontier?.members[0]?.values).toEqual([10, -160])
    expect(s.frontier?.retired).toEqual([])
    expect(s.frontier?.unvalidated).toBeUndefined()
    expect(msg).toContain("kept their older estimate")
  })

  test("when no member validates, the refs stay and nothing is recommended or published", async () => {
    const calls: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : "", stderr: "" }
    }
    const h = await running("fr21", { pr: "ready" }, { runCmd })
    round(h, m(20, 150), BASE)
    h.run.finish()
    drainRemeasure(h, () => undefined)
    const s = h.run.state()
    expect(s.phase).toBe("finished")
    expect(s.frontier?.unvalidated).toBeDefined()
    expect(suggestedMember(s.frontier as never)).toBeUndefined()
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0", "m1"])
    expect(branches(h, "fr21")).toEqual(["ratchet/fr21", "refs/ratchet/fr21/members/m0", "refs/ratchet/fr21/members/m1"])
    const dialog = pickCtx("m0")
    const out = await h.run.finishAndPublish(undefined, dialog)
    expect(dialog.asked).toHaveLength(0)
    expect(out.text).toContain("Nothing was published")
    expect(h.run.state().published).toBeUndefined()
    expect(calls.filter((c) => c[0] === "git" && c[1] === "push")).toEqual([])
  })

  test("a shutdown while the frontier pick is open stops the publication: init is blocked meanwhile, nothing is pushed, no forge call", async () => {
    const calls: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    const h = await running("fr-live", { pr: "ready" }, { runCmd })
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(21, 150) })
    expect(h.run.state().phase).toBe("finished")
    // The pick dialog never answers: the publication stays open at its first step.
    let asked = 0
    const hold = { mode: "rpc", hasUI: true, ui: { select: () => (asked++, new Promise<string | undefined>(() => {})), input: async () => "", custom: async () => undefined as never } }
    const flight = h.run.finishAndPublish(undefined, hold)
    await new Promise((r) => setTimeout(r, 50))
    expect(asked).toBe(1)
    // This is what ratchet_init consults to refuse a new run while a publication is live.
    expect(h.run.publishing()).toBe(true)
    await h.run.abortPublication()
    const out = await flight
    expect(out.ok).toBe(false)
    expect(out.text).toContain("publication interrupted by a cancellation or a reload. The run branch holds the best commit")
    expect(h.run.publishing()).toBe(false)
    expect(calls.filter((c) => (c[0] === "git" && c[1] === "push") || c[0] === "gh")).toEqual([])
    expect(h.run.state().published).toBeUndefined()
    expect(h.run.state().publishRequested).toBeFalsy()
  })

  test("a canceled finish on a running multi-member frontier schedules nothing", async () => {
    const h = await running("fr-c1", { pr: "ready" })
    round(h, m(20, 150), BASE)
    const abort = new AbortController()
    abort.abort()
    const dialog = pickCtx("m0")
    const out = await h.run.finishAndPublish(abort.signal, dialog)
    expect(out.ok).toBe(false)
    const s = h.run.state()
    expect(s.finishRequested).toBe(false)
    expect(s.pending).toBeNull()
    expect(s.phase).not.toBe("finished")
    expect(s.publishRequested).toBeFalsy()
    expect(dialog.asked).toHaveLength(0)
  })

  test("a finish canceled while the re-measurement runs never picks or pushes once the gate lands", async () => {
    const calls: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    const h = await running("fr-c2", { pr: "ready" }, { runCmd })
    round(h, m(20, 150), BASE)
    const abort = new AbortController()
    const dialog = pickCtx("m0")
    const first = await h.run.finishAndPublish(abort.signal, dialog)
    expect(first.text).toContain("Re-measuring")
    expect(h.run.state().finishRequested).toBe(true)
    abort.abort()
    const wake = remeasured(h, { baseline: BASE, v1: m(21, 150) })
    expect(wake).toContain("cancelled")
    const s = h.run.state()
    expect(s.phase).toBe("finished")
    expect(s.publishRequested).toBeFalsy()
    expect(await h.run.publishIfRequested(undefined, dialog)).toBeNull()
    expect(dialog.asked).toHaveLength(0)
    expect(s.frontier?.pick).toBeUndefined()
    expect(calls.filter((c) => (c[0] === "git" && c[1] === "push") || c[0] === "gh")).toEqual([])
  })

  test("a finish canceled during the re-measurement stays canceled after a reload, re-approval and resume: no pick, no push; a fresh finish works", async () => {
    const calls: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args, cwd) => {
      calls.push([cmd, ...args])
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${git(cwd ?? ".", ...args)}\n`, stderr: "" }
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    const h = await running("fr-c3", { pr: "ready" }, { runCmd })
    round(h, m(20, 150), BASE)
    const abort = new AbortController()
    const first = await h.run.finishAndPublish(abort.signal, pickCtx("m0"))
    expect(first.text).toContain("Re-measuring")
    abort.abort()
    expect(h.run.state().finishCancelled).toBe(true)
    // A new controller with a new authority: the old approval died with the old session.
    const deps2: Deps = { ...h.deps, authority: new ApprovalAuthority() }
    const run2 = Run.open(h.run.worktree, "fr-c3", deps2) as Run
    expect(run2.state().finishCancelled).toBe(true)
    expect((await run2.approve(ctx())).ok).toBe(true)
    run2.resume()
    const p = run2.state().pending
    for (const arm of p?.arms ?? []) writeRows(run2, arm.variant, arm.variant.startsWith("v1") ? m(21, 150) : BASE)
    finishJob(h, h.specs[h.specs.length - 1] as JobSpec)
    const wake = run2.poll()
    expect(wake?.message).toContain("cancelled")
    const s = run2.state()
    expect(s.phase).toBe("finished")
    expect(s.finishRequested).toBe(false)
    expect(s.publishRequested).toBeFalsy()
    const dialog = pickCtx("m0")
    expect(await run2.publishIfRequested(undefined, dialog)).toBeNull()
    expect(dialog.asked).toHaveLength(0)
    expect(calls.filter((c) => (c[0] === "git" && c[1] === "push") || c[0] === "gh")).toEqual([])
    // A fresh, non-aborted finish clears the flag and publishes normally.
    const again = pickCtx("m0")
    const out = await run2.finishAndPublish(undefined, again)
    expect(run2.state().finishCancelled).toBeFalsy()
    expect(again.asked).toHaveLength(1)
    expect(out.text).toContain("Frontier pick: m0")
  })

  test("the originating finish signal reaches the deferred pick: aborting it while the pick is open publishes nothing", async () => {
    const all: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args, cwd) => {
      all.push([cmd, ...args])
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${git(cwd ?? ".", ...args)}\n`, stderr: "" }
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    const h = await running("fr-c4", { pr: "ready" }, { runCmd })
    round(h, m(20, 150), BASE)
    const abort = new AbortController()
    expect((await h.run.finishAndPublish(abort.signal, pickCtx("m0"))).text).toContain("Re-measuring")
    const wake = remeasured(h, { baseline: BASE, v1: m(21, 150) })
    expect(wake).not.toContain("cancelled")
    expect(h.run.state().publishRequested).toBe(true)
    let release: (v: string) => void = () => {}
    let asked = 0
    const hold = { mode: "rpc", hasUI: true, ui: { select: () => {
      asked++
      return new Promise<string>((r) => {
        release = r
      })
    }, input: async () => "", custom: async () => undefined as never } }
    const pending = h.run.publishIfRequested(undefined, hold)
    await new Promise((r) => setTimeout(r, 50))
    expect(asked).toBe(1)
    abort.abort()
    release("m1")
    const out = await pending
    expect(out?.ok).toBe(false)
    expect(out?.text).toContain("publication interrupted")
    expect(h.run.state().publishRequested).toBe(false)
    expect(h.run.state().published).toBeUndefined()
    expect(all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
  })

  test("a cancel after the pick withdraws it: a retried finish asks again and nothing is pushed without an answer", async () => {
    const all: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args, cwd) => {
      all.push([cmd, ...args])
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${git(cwd ?? ".", ...args)}\n`, stderr: "" }
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    const h = await running("fr-c5", { pr: "ready" }, { runCmd })
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(21, 150) })
    const abort = new AbortController()
    // The user picks m0, then the call is canceled before the push.
    const picker = { name: "picker", ask: async () => {
        abort.abort()
        return { kind: "choose" as const, member: "m0" }
      },
    }
    const first = await h.run.finishAndPublish(abort.signal, pickCtx("m0"), [picker])
    expect(first.ok).toBe(false)
    expect(first.text).toContain("publication interrupted")
    expect(h.run.state().frontier?.pick).toBeUndefined()
    expect(h.run.state().frontier?.members.length).toBeGreaterThan(1)
    expect(all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
    // The retry asks again; with no answer nothing goes out.
    const none = pickCtx("")
    none.ui.select = async (title: string, options: string[]) => {
      none.asked.push({ title, options })
      return undefined as never
    }
    const retry = await h.run.finishAndPublish(undefined, none)
    expect(none.asked).toHaveLength(1)
    expect(retry.text).toContain("Nothing was published")
    expect(all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
  })

  test("a report write that throws leaves no pick behind: the retried finish asks again", async () => {
    const { h, all } = await deferredFinish("fd-w1", { pr: "ready" })
    const report = reportPath(h.run.state().worktree, "fd-w1")
    rmSync(report, { force: true })
    mkdirSync(report)
    const first = pickCtx("m1")
    await expect(h.run.publishIfRequested(undefined, first)).rejects.toThrow()
    expect(first.asked).toHaveLength(1)
    expect(h.run.state().publishRequested).toBe(false)
    expect(h.run.state().frontier?.pick).toBeUndefined()
    expect(all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
    rmSync(report, { recursive: true })
    const retry = pickCtx("m1")
    const out = await h.run.finishAndPublish(undefined, retry)
    expect(retry.asked).toHaveLength(1)
    expect(out.text).toContain("Frontier pick: m1")
  })

  test("an unowned (reloaded) publication clears both the marker and the pick", async () => {
    const { h } = await deferredFinish("fd-w2", { pr: "ready" })
    const s = h.run.state()
    ;(s.frontier as NonNullable<typeof s.frontier>).pick = { id: "m1", channel: "test" }
    h.run.save(s)
    const run2 = Run.open(h.run.worktree, "fd-w2", { ...h.deps, authority: new ApprovalAuthority() }) as Run
    expect(run2.state().publishRequested).toBe(true)
    const out = await run2.publishIfRequested(undefined, pickCtx("m1"))
    expect(out?.text).toContain("publication interrupted")
    expect(run2.state().publishRequested).toBe(false)
    expect(run2.state().frontier?.pick).toBeUndefined()
  })

  test("a cancel while the holdout is awaited revokes the persisted pick", async () => {
    const marker = join(root, "fd-w3.started")
    const { h, all } = await deferredFinish("fd-w3", { pr: "ready", final_cases: ["f1"], command: `sh -c 'touch ${marker}; sleep 30; echo METRIC score=1'` })
    const abort = new AbortController()
    const pending = h.run.publishIfRequested(abort.signal, pickCtx("m1"))
    for (let i = 0; i < 300 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 50))
    // The holdout is running and the pick is on record before the cancel.
    expect(existsSync(marker)).toBe(true)
    expect(h.run.state().frontier?.pick?.id).toBe("m1")
    abort.abort()
    const out = await pending
    expect(out?.ok).toBe(false)
    expect(out?.text).toContain("No push was recorded")
    expect(h.run.state().frontier?.pick).toBeUndefined()
    expect(h.run.state().publishRequested).toBe(false)
    expect(h.run.state().published).toBeUndefined()
    expect(all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
  })

  test("a report rewrite that throws after a successful push keeps the pick and records the push", async () => {
    let report = ""
    const { h, all } = await deferredFinish("fd-w4", { pr: "ready" }, () => {
      // The push has gone out; the report rewrite that follows cannot be written.
      rmSync(report, { force: true })
      mkdirSync(report)
    })
    report = reportPath(h.run.state().worktree, "fd-w4")
    await expect(h.run.publishIfRequested(undefined, pickCtx("m1"))).rejects.toThrow()
    expect(all.filter((c) => c[1] === "push")).toHaveLength(1)
    const s = h.run.state()
    expect(s.pushedSha).toBe(s.best.sha)
    expect(s.frontier?.pick?.id).toBe("m1")
    expect(s.publishRequested).toBe(false)
  })

  /** A publication that pushed and then threw at the forge call (before anything was recorded as published): the real retry is a second finish. */
  async function pushedThenThrew(name: string, remoteAt: (pushed: string, ref: string, endpoint: string) => string) {
    let pushedSha = ""
    let ghThrows = true
    const { h, all } = await deferredFinish(name, { pr: "ready" })
    const base = h.deps.runCmd as NonNullable<Deps["runCmd"]>
    h.deps.runCmd = (cmd, args, cwd, env) => {
      if (cmd === "git" && args[0] === "push") pushedSha = String(args[2]).split(":")[0] as string
      if (cmd === "gh" && ghThrows) {
        ghThrows = false
        all.push([cmd, ...args])
        throw new Error("spawn failed")
      }
      if (cmd === "git" && args[0] === "ls-remote") {
        all.push([cmd, ...args])
        const out = remoteAt(pushedSha, String(args[3]), String(args[2]))
        return { code: 0, stdout: out, stderr: "" }
      }
      return base(cmd, args, cwd, env)
    }
    await expect(h.run.publishIfRequested(undefined, pickCtx("m1"))).rejects.toThrow()
    const s = h.run.state()
    expect(s.pushedSha).toBe(s.best.sha)
    expect(s.published).toBeUndefined()
    // A second finish through the real entry point; a pick dialog that is asked fails the test.
    const noDialog = { mode: "rpc", hasUI: true, ui: { select: async () => { throw new Error("the pick must not be asked again") }, input: async () => "", custom: async () => undefined as never } }
    const second = await h.run.finishAndPublish(undefined, noDialog as never)
    return { h, all, second }
  }

  test("726b.2#13: after a push and a throw, a second finish opens the pull request without a second push or a new pick", async () => {
    const { h, all, second } = await pushedThenThrew("fd-w6", (sha, ref) => `${"c".repeat(40)}\trefs/heads/other/${ref.slice(11)}\n${sha}\t${ref}\n`)
    expect(second.ok).toBe(true)
    expect(all.filter((c) => c[1] === "push")).toHaveLength(1)
    expect(all.filter((c) => c[1] === "ls-remote")).toHaveLength(1)
    expect(all.filter((c) => c[0] === "gh")).toHaveLength(2)
    expect(h.run.state().published?.pr.status).toBe("opened")
  })

  test("726b.2#13: when the remote branch moved since the recorded push, the second finish pushes nothing and opens nothing", async () => {
    const { h, all, second } = await pushedThenThrew("fd-w8", (_sha, ref) => `${"b".repeat(40)}\t${ref}\n`)
    expect(second.ok).toBe(false)
    expect(second.text).toContain("not the commit")
    expect(all.filter((c) => c[1] === "push")).toHaveLength(1)
    expect(all.filter((c) => c[0] === "gh")).toHaveLength(1)
    expect(h.run.state().published?.pr.status).toBe("failed")
  })

  test("726b.2#13: a deleted remote branch, or the commit only under a suffix-matching ref, stops the second finish", async () => {
    for (const [name, at] of [
      ["fd-w9", () => ""],
      ["fd-w10", (sha: string, ref: string) => `${sha}\trefs/heads/other/${ref.slice(11)}\n`],
    ] as const) {
      const { h, all, second } = await pushedThenThrew(name, at)
      expect(second.ok).toBe(false)
      expect(second.text).toContain("is at nothing")
      expect(all.filter((c) => c[1] === "push")).toHaveLength(1)
      expect(all.filter((c) => c[0] === "gh")).toHaveLength(1)
      expect(h.run.state().published?.pr.status).toBe("failed")
    }
  })

  test("726b.2#13: the retry asks the push endpoint, not the fetch endpoint", async () => {
    // The fetch endpoint still advertises the pushed commit; the push endpoint has moved on.
    const push = "git@github.com:o/r.git"
    const { all, second } = await pushedThenThrew("fd-w11", (sha, ref, endpoint) => (endpoint === push ? `${"d".repeat(40)}\t${ref}\n` : `${sha}\t${ref}\n`))
    expect(all.filter((c) => c[1] === "ls-remote").map((c) => c[3])).toEqual([push])
    expect(second.ok).toBe(false)
    expect(second.text).toContain("not the commit")
    expect(all.filter((c) => c[0] === "gh")).toHaveLength(1)
  })

  test("726b.2#11: an interruption says what the remote holds", async () => {
    const { h } = await deferredFinish("fd-w7", { pr: "ready" })
    const run = h.run as unknown as { interruptedText(): string }
    expect(run.interruptedText()).toContain("No push was recorded; a push that was already running may still have reached the remote")
    const s = h.run.state()
    s.pushedSha = s.best.sha
    h.run.save(s)
    expect(run.interruptedText()).toContain(`${s.best.sha.slice(0, 12)} was pushed before the interruption`)
  })

  test("abandoning a publication is one state save that clears the marker and the pick together", async () => {
    const { h } = await deferredFinish("fd-w5", { pr: "ready" })
    const s = h.run.state()
    ;(s.frontier as NonNullable<typeof s.frontier>).pick = { id: "m1", channel: "test" }
    h.run.save(s)
    expect(h.run.state().publishRequested).toBe(true)
    const run = h.run as unknown as { abandonPublication(): void; save(s: unknown): void }
    const realSave = run.save.bind(run)
    let saves = 0
    run.save = (x) => {
      saves++
      realSave(x)
    }
    run.abandonPublication()
    expect(saves).toBe(1)
    expect(h.run.state().publishRequested).toBe(false)
    expect(h.run.state().frontier?.pick).toBeUndefined()
    // A failing save leaves both fields as they were.
    const s2 = h.run.state()
    ;(s2.frontier as NonNullable<typeof s2.frontier>).pick = { id: "m1", channel: "test" }
    s2.publishRequested = true
    realSave(s2)
    run.save = () => {
      throw new Error("disk full")
    }
    expect(() => run.abandonPublication()).toThrow("disk full")
    expect(h.run.state().publishRequested).toBe(true)
    expect(h.run.state().frontier?.pick?.id).toBe("m1")
  })

  test("aborting the deferred pick dismisses the host dialog through the select signal", async () => {
    const all: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args, cwd) => {
      all.push([cmd, ...args])
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${git(cwd ?? ".", ...args)}\n`, stderr: "" }
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : "", stderr: "" }
    }
    const h = await running("fr-c6", { pr: "ready" }, { runCmd })
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(21, 150) })
    let closed = false
    let opened = false
    const ui = {
      // Resolves only when the host is told to dismiss it.
      select: (_t: string, _o: string[], opts?: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          opened = true
          opts?.signal?.addEventListener(
            "abort",
            () => {
              closed = true
              resolve(undefined)
            },
            { once: true },
          )
        }),
      input: async () => "",
      custom: async () => undefined as never,
    }
    const abort = new AbortController()
    const pending = h.run.finishAndPublish(abort.signal, { mode: "rpc", hasUI: true, ui })
    await new Promise((r) => setTimeout(r, 50))
    expect(opened).toBe(true)
    abort.abort()
    const out = await pending
    expect(closed).toBe(true)
    expect(out.ok).toBe(false)
    expect(all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
  })

  test("a pick that throws clears the publication request, stops the spend guard and says nothing was published", async () => {
    const h = await running("fr-p1", { pr: "ready" })
    round(h, m(20, 150), BASE)
    h.run.finish()
    remeasured(h, { baseline: BASE, v1: m(21, 150) })
    const boom = { name: "boom", ask: async () => Promise.reject(new Error("dialog broke")) }
    const out = await h.run.finishAndPublish(undefined, pickCtx("m0"), [boom])
    expect(out.ok).toBe(false)
    expect(out.text).toContain("pick failed: dialog broke; nothing was published")
    expect(h.run.state().publishRequested).toBe(false)
    expect(h.run.spending()).toBe(false)
    expect(h.run.publishing()).toBe(false)
    expect(await h.run.publishIfRequested(undefined, pickCtx("m0"))).toBeNull()
  })

  test("a stale member stays stale across later rounds: it eliminates nothing, is not picked and is never published", async () => {
    const calls: string[][] = []
    const runCmd: Deps["runCmd"] = (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : "", stderr: "" }
    }
    const h = await running("fr24", { pr: "ready", frontier: { remeasure_every: 2 } }, { runCmd })
    round(h, m(20, 150), BASE)
    // The second gated round makes the periodic re-measurement due; m1 never emits a row.
    round(h, m(5, 100), BASE)
    drainRemeasure(h, (v) => (v === "baseline" ? m(10, 160) : undefined))
    const mid = h.run.state()
    expect(mid.phase).toBe("running")
    expect(mid.frontier?.members.find((x) => x.id === "m1")?.stale).toBe(true)
    // Put the run on m0 as the parent of the next round.
    const m0 = mid.frontier?.members.find((x) => x.id === "m0") as { sha: string; variant: string }
    ;(mid.frontier as NonNullable<typeof mid.frontier>).parentId = "m0"
    mid.best = { variant: m0.variant, sha: m0.sha }
    git(mid.worktree, "reset", "--hard", m0.sha)
    h.run.save(mid)
    // The next round: parent m0 now measures (11,160) and a contender (12,170) joins. The full rebuild must not use the stale m1.
    round(h, m(12, 170), m(11, 160))
    const s = h.run.state()
    const f = s.frontier as NonNullable<typeof s.frontier>
    expect(f.members.map((x) => x.id)).toEqual(["m0", "m1", "m2"])
    expect(f.retired).toEqual([])
    expect(f.members.find((x) => x.id === "m1")?.stale).toBe(true)
    expect(suggestedMember(f)?.id).not.toBe("m1")
    f.roundsSinceRemeasure = 0
    h.run.save(s)
    const dialog = pickCtx("m1")
    const out = await h.run.finishAndPublish(undefined, dialog)
    expect(out.text).toContain("Nothing was published")
    expect(h.run.state().published).toBeUndefined()
    expect(h.run.state().frontier?.pick).toBeUndefined()
    expect(calls.filter((c) => c[0] === "git" && c[1] === "push")).toEqual([])
  })

  test("a stale parent is measured afresh even without interleaving, and only those rows gate the contender", async () => {
    const h = await running("fr25", { frontier: { remeasure_every: 1 }, overrides: { intervals: false, interleave: false, baselineRemeasureEvery: 1, reps: 3, minEffectFraction: 0.01 } })
    round(h, m(20, 150), BASE)
    // The re-measurement is due at once; m1 never emits a row and goes stale.
    drainRemeasure(h, (v) => (v === "baseline" ? BASE : undefined))
    const mid = h.run.state()
    expect(mid.frontier?.members.find((x) => x.id === "m1")?.stale).toBe(true)
    const m1 = mid.frontier?.members.find((x) => x.id === "m1") as { sha: string; variant: string }
    ;(mid.frontier as NonNullable<typeof mid.frontier>).parentId = "m1"
    mid.best = { variant: m1.variant, sha: m1.sha }
    git(mid.worktree, "reset", "--hard", m1.sha)
    h.run.save(mid)
    // m1 now measures (12,150): the child (15,160) beats it, and it trades off against m0 (10,100). The stale (20,150) must not reject it.
    round(h, m(15, 160), m(12, 150))
    const s = h.run.state()
    expect(s.rounds[s.rounds.length - 1]?.decision).toBe("keep")
    const f = s.frontier as NonNullable<typeof s.frontier>
    expect(f.members.map((x) => x.id)).toEqual(["m0", "m1", "m2"])
    expect(f.members.find((x) => x.id === "m1")?.stale).toBe(true)
    // The report labels the stale member.
    h.run.finish()
    drainRemeasure(h, (v) => (v === "v1" ? undefined : v === "baseline" ? BASE : m(15, 160)))
    const report = readFileSync(reportPath(h.run.state().worktree, "fr25"), "utf8")
    expect(report).toMatch(/\| m1 \|[^\n]*stale — recovery only/)
    expect(report).not.toMatch(/\| m0 \|[^\n]*stale/)
  })

  test("a stale parent whose fresh arm stays incomplete makes the round inconclusive: the contender is not kept", async () => {
    const h = await running("fr26", { frontier: { remeasure_every: 1 }, overrides: { intervals: false, interleave: false, baselineRemeasureEvery: 1, reps: 3, minEffectFraction: 0.01 } })
    round(h, m(20, 150), BASE)
    drainRemeasure(h, (v) => (v === "baseline" ? BASE : undefined))
    const mid = h.run.state()
    const m1 = mid.frontier?.members.find((x) => x.id === "m1") as { sha: string; variant: string }
    ;(mid.frontier as NonNullable<typeof mid.frontier>).parentId = "m1"
    mid.best = { variant: m1.variant, sha: m1.sha }
    git(mid.worktree, "reset", "--hard", m1.sha)
    h.run.save(mid)
    const attemptsBefore = mid.frontier?.members.find((x) => x.id === "m1")?.attempts
    const plateauBefore = mid.frontier?.roundsWithoutNewMember
    writeFileSync(join(mid.worktree, "src", "a.txt"), `${++edit}\n`)
    expect(h.run.attempt({ summary: "change", reason: "r" }).ok).toBe(true)
    const pending = h.run.state().pending
    expect(pending?.arms.some((a) => a.role === "parent")).toBe(true)
    for (const arm of pending?.arms ?? []) if (arm.role !== "parent") writeRows(h.run, arm.variant, arm.role === "candidate" ? m(15, 160) : BASE)
    for (let i = 0; i < 5 && h.run.state().pending; i++) {
      finishJob(h, h.specs[h.specs.length - 1] as JobSpec)
      const w = h.run.poll()
      if (w) h.run.ackWake(w.id)
    }
    const s = h.run.state()
    // 726b.2#7: the round's own gate has settled (a re-measurement may be due next), and the round is refused, not a pending round's provisional revert.
    expect(["remeasure", undefined]).toContain(s.pending?.kind)
    expect(s.rounds[s.rounds.length - 1]?.finishedAtMs).toBeGreaterThan(0)
    expect(s.rounds[s.rounds.length - 1]?.decision).toBe("refused")
    // 726b.2#6: an inconclusive round is no failed attempt of the parent and no plateau step.
    expect(s.frontier?.members.find((x) => x.id === "m1")?.attempts).toBe(attemptsBefore)
    expect(s.frontier?.roundsWithoutNewMember).toBe(plateauBefore)
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0", "m1"])
    expect(s.frontier?.members.find((x) => x.id === "m1")?.stale).toBe(true)
  })

  test("Abort at the pick of a multi-member result publishes nothing and leaves the knee", async () => {
    const { h, all } = await deferredFinish("fd4", { pr: "ready" })
    const out = await h.run.publishIfRequested(undefined, pickCtx("Abort"))
    expect(out?.text).toContain("Nothing was published")
    expect(h.run.state().published).toBeUndefined()
    expect(h.run.state().publishRequested).toBe(false)
    expect(all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
    const s = h.run.state()
    expect(git(h.dir, "rev-parse", "ratchet/fd4")).toBe(suggestedMember(s.frontier as never)?.sha as string)
  })

  test("an abort before the pick or during the pick dialog publishes nothing on the frontier path", async () => {
    const before = await deferredFinish("fd7", { pr: "ready" })
    const gone = new AbortController()
    gone.abort()
    const dialog = pickCtx("m1")
    const r1 = await before.h.run.publishIfRequested(gone.signal, dialog)
    expect(r1?.text).toContain("publication interrupted")
    expect(dialog.asked).toEqual([])
    expect(before.all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
    expect(before.h.run.state().published).toBeUndefined()
    expect(before.h.run.state().publishRequested).toBe(false)

    const during = await deferredFinish("fd8", { pr: "ready" })
    const stop = new AbortController()
    const ask = pickCtx("m1")
    const select = ask.ui.select
    ask.ui.select = async (title: string, options: string[]) => {
      stop.abort()
      return select(title, options)
    }
    const r2 = await during.h.run.publishIfRequested(stop.signal, ask)
    expect(r2?.text).toContain("publication interrupted")
    expect(during.all.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
    expect(during.h.run.state().published).toBeUndefined()
    expect(during.h.run.state().publishRequested).toBe(false)
  })

  test("the push is pinned to the picked commit, and a branch that moved is refused", async () => {
    const ok = await deferredFinish("fd5", { pr: "ready" })
    await ok.h.run.publishIfRequested(undefined, pickCtx("m1"))
    const m1 = ok.h.run.state().frontier?.members.find((x) => x.id === "m1")?.sha as string
    expect(ok.all.find((c) => c[0] === "git" && c[1] === "push")).toEqual(["git", "push", "origin", `${m1}:refs/heads/ratchet/fd5`])

    const moved = await deferredFinish("fd6", { pr: "ready" })
    const s = moved.h.run.state()
    const f = s.frontier as NonNullable<typeof s.frontier>
    const m1b = f.members.find((x) => x.id === "m1") as { id: string; sha: string; variant: string }
    f.pick = { id: "m1", channel: "test" }
    s.best = { variant: m1b.variant, sha: m1b.sha }
    moved.h.run.save(s)
    // Something moves the run branch while the holdout had the worktree detached.
    git(moved.h.dir, "update-ref", "refs/heads/ratchet/fd6", s.baseline.sha)
    const out = await moved.h.run.publishIfRequested(undefined, pickCtx("m1"))
    expect(out?.text).toContain("no longer at the picked commit")
    expect(moved.all.filter((c) => c[1] === "push")).toEqual([])
  })

  test("re-measurement validates guards with the configured interleave: independent samples use Welch, not forced pairing", async () => {
    const h = await running("fr23", { overrides: { intervals: true, interleave: false, baselineRemeasureEvery: 1, reps: 3, minEffectFraction: 0.01 } })
    const s = h.run.state()
    const f = s.frontier as NonNullable<typeof s.frontier>
    f.members.push({ id: "m1", seq: 1, values: [20, -150], attempts: 0, successes: 0, variant: "v1", sha: s.baseline.sha, measured: "v1", round: 1 })
    f.nextId = 2
    f.nextSeq = 2
    f.roundsSinceRemeasure = 1
    h.run.save(s)
    h.run.finish()
    const arms = h.run.state().pending?.arms ?? []
    // The same wall_s samples on both arms: paired, the loss is zero; independent, the 95% bound exceeds the 0.5 budget.
    for (const arm of arms) {
      const dir = join(h.run.dir, arm.variant)
      mkdirSync(dir, { recursive: true })
      const rows = [0, 1, 2].map((rep) => ({ case: "default", rep, metrics: { score: arm.variant.startsWith("v1") ? 20 : 10, size: arm.variant.startsWith("v1") ? 150 : 100, wall_s: rep + 1 }, gates: {}, status: "ok" }))
      appendFileSync(join(dir, "results.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""))
    }
    finishJob(h, h.specs[h.specs.length - 1] as JobSpec)
    h.run.poll()
    // The baseline's contrast against itself is zero, so m0 stays valid; m1 is an independent arm and Welch fails it.
    const after = h.run.state().frontier
    expect(after?.unvalidated).toBeUndefined()
    expect(after?.members.map((x) => x.id)).toEqual(["m0"])
    expect(after?.retired[0]?.reason).toContain("guard over budget")
  })

  test("a re-measured member that emits a test trace cannot count", async () => {
    const h = await running("fr22")
    round(h, m(20, 150), BASE)
    h.run.finish()
    const arms = h.run.state().pending?.arms ?? []
    const v1 = arms.find((a) => a.variant.startsWith("v1@"))?.variant as string
    mkdirSync(join(h.run.dir, v1), { recursive: true })
    writeFileSync(join(h.run.dir, v1, "trace.json"), "[]")
    writeFileSync(join(h.run.dir, v1, "traces.jsonl"), `${JSON.stringify({ case: "default", rep: 0, path: "trace.json" })}\n`)
    const msg = drainRemeasure(h, (v) => (v === "baseline" ? BASE : m(30, 10)))
    const s = h.run.state()
    expect(s.frontier?.members.map((x) => x.id)).toEqual(["m0"])
    expect(s.frontier?.retired[0]?.reason).toContain("test-case output holds traces")
    expect(msg).toContain("never dominate")
  })

  test("the plateau stop rule counts rounds without a new member", async () => {
    const h = await running("fr12", { stop: { plateau: 2 } })
    round(h, m(5, 200), BASE)
    const msg = round(h, m(5, 210), BASE)
    expect(h.run.state().stopped.map((x) => x.rule)).toEqual(["plateau"])
    expect(msg).toContain("2 rounds in a row without a new frontier member")
  })
})
