import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JobSpec } from "./jobs.ts"
import { runJob } from "./measure.ts"
import { runSpend } from "./spend-scan.ts"
import { checkoutApproved, commitAttempt, createRunWorkspace, hashFrozenPaths, resetToBest, restoreBranch } from "./workspace.ts"

setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-approved-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

let n = 0
function makeRepo(): string {
  const repo = join(root, `repo${n++}`)
  mkdirSync(join(repo, "src"), { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.name", "T")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "commit.gpgsign", "false")
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1\n")
  writeFileSync(join(repo, "bench.sh"), "echo METRIC x=1\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  return repo
}

const open = (repo: string) => createRunWorkspace({ repo, run: "r1", base: git(repo, "rev-parse", "HEAD"), useWt: false })

describe("approved inputs after checkout", () => {
  const approvedFor = (ws: ReturnType<typeof open>, base: string) => ({
    frozen: { patterns: ["bench.sh"], hashes: hashFrozenPaths(ws.path, ["bench.sh"]) },
    baseline: base,
  })
  test("a commit that keeps the approved frozen files and descends from the baseline is checked out", () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    const approved = approvedFor(ws, base)
    writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 2\n")
    const next = commitAttempt(ws, "v1")
    checkoutApproved(ws, next, approved)
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(next)
  })
  test("a commit that replaced a frozen file is refused after the checkout", () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    const approved = approvedFor(ws, base)
    writeFileSync(join(ws.path, "bench.sh"), "echo METRIC x=999\n")
    const swapped = commitAttempt(ws, "swap the harness")
    restoreBranch(ws)
    resetToBest(ws, base)
    expect(() => checkoutApproved(ws, swapped, approved)).toThrow(/frozen path changed.*bench\.sh/)
  })
  test("a commit that does not descend from the approved baseline is refused", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const base = git(ws.path, "rev-parse", "HEAD")
    const approved = approvedFor(ws, base)
    git(repo, "checkout", "-q", "--orphan", "other")
    writeFileSync(join(repo, "bench.sh"), "echo METRIC x=1\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "unrelated")
    const unrelated = git(repo, "rev-parse", "HEAD")
    expect(() => checkoutApproved(ws, unrelated, approved)).toThrow(/does not descend/)
  })
  test("the worker turns a failed check into a checkout_failed row and never starts the command", async () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    const approved = approvedFor(ws, base)
    writeFileSync(join(ws.path, "bench.sh"), "echo METRIC x=999\n")
    const swapped = commitAttempt(ws, "swap the harness")
    restoreBranch(ws)
    resetToBest(ws, base)
    const dir = join(root, "job-approved")
    mkdirSync(dir, { recursive: true })
    const marker = join(dir, "ran")
    const spec: JobSpec = {
      id: "j",
      jobFile: join(dir, "job.json"),
      doneFile: join(dir, "done.json"),
      stopFile: join(dir, "stop"),
      runDir: join(dir, "run"),
      limits: { deadlineAtMs: null, maxUsd: null, prices: {} },
      runners: [{ run: "r1", command: `touch ${marker}`, runDir: join(dir, "run"), arms: [{ variant: "v", cwd: ws.path, commit: swapped }], cases: ["a"], reps: 1, interleave: false, batch: false, timeoutMs: 20_000, concurrency: 1, workspace: ws, approved }],
    }
    const done = await runJob(spec)
    expect(done.ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
    expect(readFileSync(join(dir, "run", "v", "errors.jsonl"), "utf8")).toContain("checkout_failed")
  })
})

describe("spend ledger", () => {
  let k = 0
  function job(command: string, over: Partial<JobSpec["limits"]> = {}, runDir?: string): JobSpec {
    const dir = join(root, `j${k++}`)
    mkdirSync(join(dir, "wt"), { recursive: true })
    const run = runDir ?? join(dir, "run")
    return {
      id: "j",
      jobFile: join(dir, "job.json"),
      doneFile: join(dir, "done.json"),
      stopFile: join(dir, "stop"),
      runDir: run,
      limits: { deadlineAtMs: null, maxUsd: null, prices: {}, ...over },
      runners: [{ run: "r", command, runDir: run, arms: [{ variant: "v", cwd: join(dir, "wt") }], cases: ["a"], reps: 1, interleave: false, batch: false, timeoutMs: 20_000, concurrency: 1 }],
    }
  }
  const rows = (spec: JobSpec): string[] => {
    const f = join(spec.runDir, "v", "results.jsonl")
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : []
  }
  const costLine = (usd: number) => `printf '{"case":"a","rep":0,"metrics":{"x":1},"gates":{},"cost_usd":${usd}}\\n' > "$RATCHET_OUT/results.jsonl"`

  test("an aborted execution still counts what it reported, and a rerun of its slot does not erase it", async () => {
    const first = job(`${costLine(0.7)}; sleep 20`, { deadlineAtMs: Date.now() + 1500 })
    const done = await runJob(first)
    expect(done.stopped).toBe(true)
    expect(rows(first)).toEqual([])
    expect(runSpend(first.runDir, {}).usd).toBeCloseTo(0.7)
    const again = job(costLine(0.2), {}, first.runDir)
    await runJob(again)
    expect(rows(again)).toHaveLength(1)
    expect(runSpend(first.runDir, {}).usd).toBeCloseTo(0.9)
  })
  test("replacing the rows of a slot does not lower the spend", async () => {
    const spec = job(costLine(0.4))
    await runJob(spec)
    await runJob(spec)
    expect(rows(spec)).toHaveLength(1)
    expect(runSpend(spec.runDir, {}).usd).toBeCloseTo(0.8)
  })
})
