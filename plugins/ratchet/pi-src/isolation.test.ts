import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { groupLiveMembers, pidsWithEnv, procAvailable, worktreeHolders } from "./proc.ts"
import { type RunnerConfig, runMeasurement, settleInflight } from "./runner.ts"
import { checkoutCommit, commitAttempt, createRunWorkspace, type RunWorkspace, resetToBest, restoreBranch, verifyPinned } from "./workspace.ts"

setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-isolation-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

let n = 0
function open(): { repo: string; ws: RunWorkspace; base: string; dir: string } {
  const dir = join(root, `t${n++}`)
  const repo = join(dir, "repo")
  mkdirSync(join(repo, "src"), { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.name", "T")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "commit.gpgsign", "false")
  writeFileSync(join(repo, "src", "a.ts"), "1\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  const base = git(repo, "rev-parse", "HEAD")
  const ws = createRunWorkspace({ repo, run: "r1", base, useWt: false, worktreePath: join(dir, "wt") })
  return { repo, ws, base, dir }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const waitFor = async (what: string, ok: () => boolean, ms = 10_000): Promise<void> => {
  for (let waited = 0; !ok(); waited += 25) {
    if (waited > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}
const kill = (pid: number | undefined) => {
  if (pid === undefined) return
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone.
  }
}

/** A process in its own session, like a daemonized build helper, running `script` in `cwd`. */
function escaped(cwd: string, script: string, env: Record<string, string> = {}): number {
  const child = spawn("setsid", ["sh", "-c", script], { cwd, detached: true, stdio: "ignore", env: { ...process.env, ...env } })
  child.unref()
  return child.pid as number
}

const linux = procAvailable()

describe.if(linux)("a descendant outside the process group holds the worktree", () => {
  test("a setsid'd process with its cwd in the worktree blocks reset, checkout and restore, naming the pid", async () => {
    const { ws, base } = open()
    const pid = escaped(ws.path, "sleep 60")
    try {
      await waitFor("the helper to be visible", () => worktreeHolders(ws.path).some((h) => h.pid === pid || h.via === "cwd"))
      const holder = worktreeHolders(ws.path)[0]
      expect(holder?.via).toBe("cwd")
      for (const act of [() => resetToBest(ws, base), () => checkoutCommit(ws, base), () => restoreBranch(ws)]) {
        expect(act).toThrow(new RegExp(`${holder?.pid}.*working directory`))
      }
    } finally {
      kill(pid)
      for (const h of worktreeHolders(ws.path)) kill(h.pid)
    }
    await waitFor("the helper to end", () => worktreeHolders(ws.path).length === 0)
    expect(() => resetToBest(ws, base)).not.toThrow()
  })

  test("an open file under the worktree counts too", async () => {
    const { ws, base } = open()
    writeFileSync(join(ws.path, "src", "held.txt"), "x")
    const pid = escaped(tmpdir(), `exec 9<"${join(ws.path, "src", "held.txt")}"; sleep 60`)
    try {
      await waitFor("the open file to be visible", () => worktreeHolders(ws.path).some((h) => h.via === "fd"))
      expect(() => resetToBest(ws, base)).toThrow(/has open .*held\.txt/)
    } finally {
      for (const h of worktreeHolders(ws.path)) kill(h.pid)
      kill(pid)
    }
  })

  test("the runner refuses the next checkout while a harness descendant outlives its group", async () => {
    const { ws, base, dir } = open()
    const far = join(dir, "far")
    const cfg: RunnerConfig = {
      run: "r1",
      // The first execution leaves a descendant in another session with a clean environment (so the RATCHET_OUT
      // marker does not find it); it keeps the worktree as its cwd.
      command: `[ -e "${far}" ] || { env -i setsid /bin/sleep 60 >/dev/null 2>&1 & echo $! > "${far}"; sleep 0.3; }; echo METRIC m=1`,
      runDir: join(dir, "run"),
      arms: [{ variant: "v1", cwd: ws.path, commit: base }],
      cases: ["default"],
      reps: 2,
      interleave: false,
      batch: false,
      timeoutMs: 10_000,
      concurrency: 1,
      idleWaitMs: 200,
      checkout: ({ commit }) => checkoutCommit(ws, commit),
      release: () => restoreBranch(ws),
    }
    mkdirSync(cfg.runDir, { recursive: true })
    try {
      await expect(runMeasurement(cfg)).rejects.toThrow(/still use it/)
      const far0 = Number(readFileSync(far, "utf8").trim())
      expect(alive(far0)).toBe(true)
    } finally {
      kill(Number(existsSync(far) ? readFileSync(far, "utf8").trim() : 0))
    }
  })

  test("a record without a process group is resolved by the attempt marker in the environment", async () => {
    const { dir } = open()
    const runDir = join(dir, "run")
    const attemptDir = join(runDir, "v1", "out", "seg", "0", "0")
    mkdirSync(attemptDir, { recursive: true })
    mkdirSync(join(runDir, ".inflight"), { recursive: true })
    const rec = { owner: { pid: 2_000_000_000 }, pid: null, startedAt: "", attemptDir, variant: "v1", cases: ["x"], rep: 0 }
    writeFileSync(join(runDir, ".inflight", "0.json"), JSON.stringify(rec))
    const pid = escaped(dir, "sleep 60", { RATCHET_OUT: attemptDir })
    try {
      await waitFor("the marked process", () => pidsWithEnv(`RATCHET_OUT=${attemptDir}`).length > 0)
      await settleInflight(runDir, 200)
      await waitFor("the marked process to die", () => !alive(pid))
      expect(readdirSync(join(runDir, ".inflight"))).toEqual([])
    } finally {
      kill(pid)
    }
  })
})

describe("the process record fails closed", () => {
  test("a failed record write kills the harness and fails the execution", async () => {
    const { dir } = open()
    const mark = `ISOLATION_MARK=${dir}`
    const cwd = join(dir, "plain")
    mkdirSync(cwd, { recursive: true })
    const runDir = join(dir, "run")
    mkdirSync(runDir, { recursive: true })
    const cfg: RunnerConfig = {
      run: "r1",
      command: "sleep 60",
      env: { ISOLATION_MARK: dir },
      runDir,
      arms: [{ variant: "v1", cwd }],
      cases: ["default"],
      reps: 1,
      interleave: false,
      batch: false,
      timeoutMs: 60_000,
      concurrency: 1,
      // The first write (pid: null) works; the one that names the group hits a full disk.
      writeRecord: (file, text) => {
        if ((JSON.parse(text) as { pid: number | null }).pid !== null) throw new Error("ENOSPC: no space left on device")
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, text)
      },
    }
    await expect(runMeasurement(cfg)).rejects.toThrow(/could not be recorded.*ENOSPC/)
    // Nothing that carries this execution's environment survives, whatever its group.
    await waitFor("the harness to die", () => pidsWithEnv(mark).length === 0)
    expect(existsSync(join(runDir, ".inflight")) ? readdirSync(join(runDir, ".inflight")) : []).toEqual([])
  })

  test("recovery finds nothing left of an unrecorded execution and resolves it", async () => {
    const { dir } = open()
    const runDir = join(dir, "run")
    mkdirSync(join(runDir, ".inflight"), { recursive: true })
    writeFileSync(join(runDir, ".inflight", "0.json"), JSON.stringify({ owner: { pid: 2_000_000_000 }, pid: null, startedAt: "", attemptDir: join(runDir, "nowhere"), variant: "v1", cases: ["x"], rep: 0 }))
    if (linux) {
      await settleInflight(runDir, 100)
      expect(readdirSync(join(runDir, ".inflight"))).toEqual([])
    } else {
      await expect(settleInflight(runDir, 100)).rejects.toThrow(/no \/proc/)
    }
  })
})

/** What a measured harness may do to its own checkout: nothing it does reaches the run directory. */
describe("the run directory is outside the measured tree", () => {
  const measure = (ws: RunWorkspace, base: string, command: string, cases: string[], extra: Partial<RunnerConfig> = {}): RunnerConfig => ({
    run: "r1",
    command,
    runDir: ws.runDir,
    arms: [{ variant: "v1", cwd: ws.path, commit: base }],
    cases,
    reps: 1,
    interleave: false,
    batch: false,
    timeoutMs: 20_000,
    concurrency: 1,
    checkout: ({ commit }) => checkoutCommit(ws, commit),
    release: () => restoreBranch(ws),
    ...extra,
  })
  // The harness sits in `<run dir>/v1/out/<case>/<rep>/<id>`, five levels below the run directory.
  const probe = (files: string): string =>
    `RD="$RATCHET_OUT/../../../../.."; test -f "$RD/keep.txt" && test -d "$RD/.journal" && test -f "$RD/.attempts" && test -f "$RD/v1/results.jsonl" && test -f "$RD/.inflight/$(basename "$RATCHET_OUT").json" && test -f "$RATCHET_OUT/attempt.json" && ${files}echo METRIC ok=1`
  const scoredCases = (ws: RunWorkspace): string[] =>
    readFileSync(join(ws.runDir, "v1", "results.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => (JSON.parse(l) as { case: string }).case)
      .sort()

  test("a build that starts with `git clean -xfd` keeps prior results, the in-flight record and the journals", async () => {
    const { ws, base } = open()
    writeFileSync(join(ws.runDir, "keep.txt"), "durable")
    await runMeasurement(measure(ws, base, "echo METRIC ok=1", ["a"]))
    expect(scoredCases(ws)).toEqual(["a"])
    const out = await runMeasurement(measure(ws, base, `git clean -xfdq; ${probe("")}`, ["b"]))
    expect(out.errors.v1).toEqual([])
    expect(out.results.v1?.map((r) => r.case)).toEqual(["b"])
    expect(scoredCases(ws)).toEqual(["a", "b"])
    expect(readFileSync(join(ws.runDir, "keep.txt"), "utf8")).toBe("durable")
  })

  test("a build that un-ignores .ratchet and runs `git add -A` stages and commits nothing of the run", async () => {
    const { ws, base } = open()
    writeFileSync(join(ws.runDir, "keep.txt"), "durable")
    await runMeasurement(measure(ws, base, "echo METRIC ok=1", ["a"]))
    const command = `mkdir -p .ratchet/r1; echo x > .ratchet/r1/state.json; printf '!.ratchet/\\n' > .gitignore; git add -A; git clean -xfdq; ${probe("")}`
    const out = await runMeasurement(measure(ws, base, command, ["b"]))
    expect(out.errors.v1).toEqual([])
    expect(scoredCases(ws)).toEqual(["a", "b"])
    expect(readFileSync(join(ws.runDir, "keep.txt"), "utf8")).toBe("durable")
    // The harness's own edits are the attempt's business; the run data is not among them.
    const sha = commitAttempt(ws, "attempt")
    const tracked = git(ws.path, "ls-tree", "-r", "--name-only", sha).split("\n")
    expect(tracked.some((f) => f.includes("results.jsonl") || f.includes(".inflight") || f.includes("keep.txt"))).toBe(false)
    resetToBest(ws, base)
    expect(existsSync(join(ws.runDir, "v1", "results.jsonl"))).toBe(true)
  })

  test("the run data survives `git clean -xfd` run in the worktree directly", () => {
    const { ws } = open()
    writeFileSync(join(ws.runDir, "keep.txt"), "durable")
    git(ws.path, "clean", "-ffdxq")
    expect(readFileSync(join(ws.runDir, "keep.txt"), "utf8")).toBe("durable")
  })

  test("a run directory inside a measured tree is refused", async () => {
    const { ws, base } = open()
    const inside = join(ws.path, "run-data")
    await expect(runMeasurement(measure(ws, base, "echo METRIC ok=1", ["a"], { runDir: inside }))).rejects.toThrow(/inside the measured tree/)
    expect(existsSync(inside)).toBe(false)
  })
})

describe("a harness process group that outlives its teardown", () => {
  test("refuses publication and the branch restore, and keeps the in-flight record", async () => {
    const { ws, base } = open()
    let released = 0
    const cfg: RunnerConfig = {
      run: "r1",
      command: "echo METRIC m=1",
      runDir: ws.runDir,
      arms: [{ variant: "v1", cwd: ws.path, commit: base }],
      cases: ["a"],
      reps: 1,
      interleave: false,
      batch: false,
      timeoutMs: 10_000,
      concurrency: 1,
      checkout: ({ commit }) => checkoutCommit(ws, commit),
      release: () => {
        released++
        restoreBranch(ws)
      },
      // A live member that no signal removes.
      groupAlive: () => true,
      groupGoneMs: 100,
    }
    await expect(runMeasurement(cfg)).rejects.toThrow(/still has live members/)
    expect(released).toBe(0)
    expect(existsSync(join(ws.runDir, "v1", "results.jsonl"))).toBe(false)
    expect(readdirSync(join(ws.runDir, ".inflight")).length).toBe(1)
    // The worktree stays detached at the pinned commit: no restore ran.
    expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD")
  })

  test.if(linux)("a defunct member is not live, a running one is", async () => {
    // The shell starts a child that exits at once, then becomes `sleep`, which never reaps it.
    const child = spawn("sh", ["-c", 'sh -c "exit 0" & echo $!; exec sleep 30'], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
    const pgid = child.pid as number
    try {
      const zombie = await new Promise<number>((r) => child.stdout?.once("data", (d: Buffer) => r(Number(String(d).trim()))))
      await waitFor("the child to be defunct", () => {
        try {
          return /\) Z /.test(readFileSync(`/proc/${zombie}/stat`, "utf8"))
        } catch {
          return false
        }
      })
      expect(groupLiveMembers(pgid)).toEqual([pgid])
    } finally {
      kill(pgid)
    }
    await waitFor("the group to end", () => groupLiveMembers(pgid)?.length === 0)
  })
})

describe("a worktree that does not hold the whole tree", () => {
  test("sparse-checkout and skip-worktree entries are refused in v1", () => {
    const { ws, base } = open()
    git(ws.path, "update-index", "--skip-worktree", "src/a.ts")
    expect(() => resetToBest(ws, base)).toThrow(/skip-worktree/)
    expect(() => verifyPinned(ws, base)).toThrow(/skip-worktree/)
    git(ws.path, "update-index", "--no-skip-worktree", "src/a.ts")
    git(ws.path, "config", "core.sparseCheckout", "true")
    expect(() => resetToBest(ws, base)).toThrow(/sparse-checkout/)
    expect(() => checkoutCommit(ws, base)).toThrow(/sparse-checkout/)
    git(ws.path, "config", "--unset", "core.sparseCheckout")
    expect(() => resetToBest(ws, base)).not.toThrow()
  })
})
