import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import type { ResultRow } from "./engine/rows.ts"
import { armsForRound, buildSchedule, dropStage, promoteStage, type RunnerConfig, recoverPromotions, runMeasurement, settleInflight } from "./runner.ts"
import { checkoutCommit, commitAttempt, createRunWorkspace, type RunWorkspace, restoreBranch } from "./workspace.ts"

// Each test starts a handful of short shell processes (a few tens of ms each; the slowest test
// waits out a 300 ms timeout). 30 s is a ceiling far above that, for a loaded CI machine.
setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  // realpath: macOS tmpdir() is under /var, a symlink to /private/var, and git reports real paths.
  root = realpathSync(mkdtempSync(join(tmpdir(), "ratchet-runner-")))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Quote a path as one word for an `sh` command line, whatever characters it holds (an apostrophe in TMPDIR). */
const shQuote = (p: string): string => `'${p.replaceAll("'", `'\\''`)}'`
/** Script for `sh -c`: the PID-file path arrives as "$1", never interpolated into the script. */
const PID_SCRIPT = `'echo $$ > "$1"; sleep 30'`

/**
 * The one command that writes a shell's PID to `far`: the daemon fixtures and the apostrophe test share it,
 * so the path always travels as a positional argument, never inside the script.
 */
function pidScriptCall(shell: string, far: string, then = "sleep 30"): string {
  return `${shell} -c ${PID_SCRIPT.replace("sleep 30", then)} sh ${shQuote(far)}`
}

let counter = 0
/** Independent of the code under test: a regression of `procAvailable()` on Linux must fail, not skip. */
const hostHasProc = existsSync("/proc/self/stat") && existsSync("/proc/self/cwd")
const hostHasSetsid = Bun.which("setsid") !== null
/** Signal a group this test started; it may already be gone, which is the only error to ignore. */
const killGroup = (pgid: number): void => {
  try {
    process.kill(-pgid, "SIGKILL")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e
  }
}
function fresh(): { dir: string; runDir: string; cwd: string } {
  const dir = join(root, `t${counter++}`)
  const runDir = join(dir, "run")
  const cwd = join(dir, "wt")
  mkdirSync(runDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  return { dir, runDir, cwd }
}

/** Fake harness: seeded noise from the case and rep, METRIC lines, appends a launch log. */
function metricHarness(dir: string): string {
  const path = join(dir, "harness.sh")
  writeFileSync(
    path,
    `#!/bin/sh
echo "$RATCHET_VARIANT $RATCHET_CASE $RATCHET_REP $RATCHET_TRACE" >> "$LAUNCH_LOG"
noise=$(( ($RATCHET_REP * 7 + 3) % 5 ))
echo "METRIC score=$((10 + noise))"
echo "METRIC latency_s=0.5" >&2
`,
  )
  return `sh "${path}"`
}

function config(over: Partial<RunnerConfig> & { dir: string; runDir: string; cwd: string }): RunnerConfig {
  const { dir, runDir, cwd, ...rest } = over
  return {
    run: "r1",
    command: metricHarness(dir),
    runDir,
    arms: [{ variant: "v1", cwd }],
    cases: ["default"],
    reps: 3,
    interleave: false,
    batch: false,
    timeoutMs: 10_000,
    concurrency: 1,
    env: { LAUNCH_LOG: join(dir, "launch.log") },
    ...rest,
  }
}

const launches = (dir: string): string[] =>
  readFileSync(join(dir, "launch.log"), "utf8").trim().split("\n")

describe("buildSchedule", () => {
  const arms = [
    { variant: "A", cwd: "/a" },
    { variant: "B", cwd: "/b" },
  ]
  test("interleaved reps follow ABBA then BAAB", () => {
    const s = buildSchedule({ arms, cases: ["c"], reps: 4, interleave: true, batch: false })
    expect(s.map((u) => u.variant).join("")).toBe("ABBABAAB")
    expect(s.map((u) => u.rep)).toEqual([0, 0, 1, 1, 2, 2, 3, 3])
  })
  test("three arms reverse as a whole on the odd positions", () => {
    const three = [...arms, { variant: "C", cwd: "/c" }]
    const s = buildSchedule({ arms: three, cases: ["c"], reps: 2, interleave: true, batch: false })
    expect(s.map((u) => u.variant).join("")).toBe("ABCCBA")
  })
  test("serial order runs one arm completely before the next", () => {
    const s = buildSchedule({ arms, cases: ["c1", "c2"], reps: 2, interleave: false, batch: false })
    expect(s.map((u) => `${u.variant}${u.cases[0]}${u.rep}`)).toEqual([
      "Ac10", "Ac11", "Ac20", "Ac21", "Bc10", "Bc11", "Bc20", "Bc21",
    ])
  })
  test("batch mode makes one execution per variant and rep carrying every case", () => {
    const s = buildSchedule({ arms, cases: ["c1", "c2"], reps: 2, interleave: false, batch: true })
    expect(s).toHaveLength(4)
    expect(s[0]?.cases).toEqual(["c1", "c2"])
  })
})

describe("armsForRound", () => {
  const parent = { variant: "v2", cwd: "/p" }
  const cand = { variant: "v3", cwd: "/c" }
  const base = { variant: "baseline", cwd: "/b" }
  test("adds the baseline arm when the parent is another variant", () => {
    expect(armsForRound({ parent, candidate: cand, baseline: base }).map((a) => a.variant)).toEqual([
      "v2", "v3", "baseline",
    ])
  })
  test("does not duplicate the baseline when the parent is the baseline", () => {
    expect(armsForRound({ parent: base, candidate: cand, baseline: base }).map((a) => a.variant)).toEqual([
      "baseline", "v3",
    ])
  })
  test("leaves the baseline out when the round does not re-measure it", () => {
    expect(armsForRound({ parent, candidate: cand }).map((a) => a.variant)).toEqual(["v2", "v3"])
  })
})

describe("runMeasurement", () => {
  test("runs reps per case and builds rows from METRIC lines with wall_s and exit_ok", async () => {
    const t = fresh()
    const res = await runMeasurement(config({ ...t, reps: 3 }))
    expect(res.launched).toBe(3)
    expect(res.launchSeconds).toHaveLength(3)
    expect(res.launchSeconds.every((x) => x > 0)).toBe(true)
    const rows = res.results.v1 ?? []
    expect(rows.map((r) => r.rep)).toEqual([0, 1, 2])
    expect(rows.map((r) => r.metrics.score)).toEqual([13, 10, 12])
    expect(rows[0]?.metrics.latency_s).toBe(0.5)
    expect(rows[0]?.gates.exit_ok).toBe(true)
    expect(typeof rows[0]?.metrics.wall_s).toBe("number")
    const file = readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8").trim().split("\n")
    expect(file).toHaveLength(3)
  })

  test("sets the RATCHET_* environment, with traces on for train cases only", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, cases: ["a", "b"], reps: 1, traceCases: ["a"] }))
    expect(launches(t.dir)).toEqual(["v1 a 0 1", "v1 b 0 0"])
  })

  test("interleaves arms in ABBA order with a baseline arm", async () => {
    const t = fresh()
    const arms = ["best", "cand", "baseline"].map((variant) => {
      const cwd = join(t.dir, `wt-${variant}`)
      mkdirSync(cwd)
      return { variant, cwd }
    })
    await runMeasurement(config({ ...t, arms, reps: 2, interleave: true }))
    expect(launches(t.dir).map((l) => l.split(" ")[0]).join(",")).toBe(
      "best,cand,baseline,baseline,cand,best",
    )
  })

  test("a timeout becomes an error row and no result row", async () => {
    const t = fresh()
    const res = await runMeasurement(config({ ...t, command: "sleep 30", timeoutMs: 300, reps: 1 }))
    expect(res.results.v1).toEqual([])
    expect(res.errors.v1?.[0]?.class).toBe("timeout")
    const errs = readFileSync(join(t.runDir, "v1", "errors.jsonl"), "utf8")
    expect(JSON.parse(errs.trim()).class).toBe("timeout")
  })

  test("a timeout still charges the cost-bearing row the harness wrote, and scores nothing", async () => {
    const t = fresh()
    const command = `echo '{"case":"default","rep":0,"metrics":{"m":1},"cost_usd":0.5}' > "$RATCHET_OUT/results.jsonl"; sleep 30`
    const charged: ResultRow[] = []
    const res = await runMeasurement(config({ ...t, command, timeoutMs: 400, reps: 1, onSpend: (rows) => charged.push(...rows) }))
    expect(res.results.v1).toEqual([])
    expect(res.errors.v1?.[0]?.class).toBe("timeout")
    expect(charged).toHaveLength(1)
    expect(charged[0]?.cost_usd).toBe(0.5)
  })

  test("an execution with neither rows nor METRIC lines is an error row", async () => {
    const t = fresh()
    const res = await runMeasurement(config({ ...t, command: "exit 3", reps: 1 }))
    expect(res.results.v1).toEqual([])
    expect(res.errors.v1?.[0]?.class).toBe("exit_nonzero")
  })

  test("a failing exit code with METRIC lines scores the row with exit_ok false", async () => {
    const t = fresh()
    const res = await runMeasurement(config({ ...t, command: "echo METRIC x=1; exit 2", reps: 1 }))
    expect(res.results.v1?.[0]?.gates.exit_ok).toBe(false)
  })

  test("results.jsonl written by the command wins over METRIC lines", async () => {
    const t = fresh()
    const command = `echo METRIC x=99; echo '{"case":"default","rep":0,"metrics":{"x":1,"wall_s":7}}' > "$RATCHET_OUT/results.jsonl"`
    const res = await runMeasurement(config({ ...t, command, reps: 1 }))
    expect(res.results.v1?.[0]?.metrics).toEqual({ x: 1, wall_s: 7 })
  })

  test("batch mode passes the case list and reads one row per case", async () => {
    const t = fresh()
    const command = `while read c; do echo "{\\"case\\":\\"$c\\",\\"rep\\":$RATCHET_REP,\\"metrics\\":{\\"m\\":1}}"; done < "$RATCHET_CASES_FILE" > "$RATCHET_OUT/results.jsonl"; echo x >> "$LAUNCH_LOG"`
    const res = await runMeasurement(config({ ...t, command, batch: true, cases: ["a", "b", "c"], reps: 2 }))
    expect(res.launched).toBe(2)
    expect(res.launchSeconds).toHaveLength(2)
    expect(res.results.v1).toHaveLength(6)
    expect(launches(t.dir)).toHaveLength(2)
  })

  test("a batch row for an unscheduled case is dropped and reported", async () => {
    const t = fresh()
    const command = `echo '{"case":"zzz","rep":0,"metrics":{"m":1}}' > "$RATCHET_OUT/results.jsonl"`
    const res = await runMeasurement(config({ ...t, command, batch: true, cases: ["a"], reps: 1 }))
    expect(res.results.v1).toEqual([])
    expect(res.issues.length).toBeGreaterThan(0)
    expect(res.errors.v1?.[0]?.case).toBe("a")
  })

  test("a results file with a duplicate slot scores no row and charges the one row it keeps", async () => {
    const t = fresh()
    const row = (score: number) => `{"case":"a","rep":0,"metrics":{"score":${score}},"model":"m","usage":{"input":1,"output":1}}`
    const command = `printf '%s\\n%s\\n' '${row(2)}' '${row(0)}' > "$RATCHET_OUT/results.jsonl"`
    const spent: ResultRow[] = []
    const res = await runMeasurement(config({ ...t, command, batch: true, cases: ["a"], reps: 1, onSpend: (rows) => spent.push(...rows) }))
    expect(res.results.v1).toEqual([])
    expect(res.issues.map((i) => i.code)).toEqual(["duplicate_slot"])
    expect(res.errors.v1?.map((e) => [e.case, e.class])).toEqual([["a", "invalid_rows"]])
    expect(spent).toHaveLength(1)
  })

  test("a malformed line beside a good row scores none of the rows", async () => {
    const t = fresh()
    const command = `printf '%s\\n%s\\n' '{"case":"a","rep":0,"metrics":{"m":1}}' 'not json' > "$RATCHET_OUT/results.jsonl"`
    const res = await runMeasurement(config({ ...t, command, batch: true, cases: ["a"], reps: 1 }))
    expect(res.results.v1).toEqual([])
    expect(res.errors.v1?.[0]?.class).toBe("invalid_rows")
  })

  test("a stop request launches nothing new", async () => {
    const t = fresh()
    let stop = false
    const res = await runMeasurement(
      config({
        ...t,
        reps: 5,
        shouldStop: () => stop,
        onExecution: () => {
          stop = true
        },
      }),
    )
    expect(res.launched).toBe(1)
    expect(res.stopped).toBe(true)
    expect(launches(t.dir)).toHaveLength(1)
  })

  test("a stop before the first launch runs nothing", async () => {
    const t = fresh()
    const res = await runMeasurement(config({ ...t, shouldStop: () => true }))
    expect(res.launched).toBe(0)
    expect(res.stopped).toBe(true)
  })

  test("an abort signal kills the process it started and records no row", async () => {
    const t = fresh()
    const ctl = new AbortController()
    const pending = runMeasurement(
      config({ ...t, command: `echo $$ > "${t.dir}/pid"; sleep 30`, reps: 1, signal: ctl.signal }),
    )
    for (let i = 0; i < 100 && !existsPid(t.dir); i++) await Bun.sleep(20)
    const pid = Number(readFileSync(join(t.dir, "pid"), "utf8").trim())
    ctl.abort()
    const res = await pending
    expect(res.stopped).toBe(true)
    expect(res.results.v1 ?? []).toEqual([])
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test("concurrency runs executions side by side but not above the limit", async () => {
    const t = fresh()
    const command = `echo start >> "${t.dir}/ev"; sleep 0.3; echo end >> "${t.dir}/ev"; echo METRIC m=1`
    await runMeasurement(config({ ...t, command, reps: 4, concurrency: 2 }))
    const ev = readFileSync(join(t.dir, "ev"), "utf8").trim().split("\n")
    let open = 0
    let peak = 0
    for (const e of ev) {
      open += e === "start" ? 1 : -1
      peak = Math.max(peak, open)
    }
    expect(peak).toBe(2)
  })

  test("onlySlots reruns just the missing slots and appends to the files", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, reps: 2 }))
    const res = await runMeasurement(config({ ...t, reps: 2, onlySlots: [{ case: "default", rep: 1, variant: "v1" }] }))
    expect(res.launched).toBe(1)
    expect(launches(t.dir)).toHaveLength(3)
  })
})

describe("fresh output per execution", () => {
  test("a retry that writes no result does not score the earlier execution's result", async () => {
    const t = fresh()
    const command = `if [ -e "${t.dir}/second" ]; then echo '{"case":"default","rep":0,"class":"boom"}' > "$RATCHET_OUT/errors.jsonl"; else echo '{"case":"default","rep":0,"metrics":{"m":1}}' > "$RATCHET_OUT/results.jsonl"; fi`
    const first = await runMeasurement(config({ ...t, command, reps: 1 }))
    expect(first.results.v1).toHaveLength(1)
    writeFileSync(join(t.dir, "second"), "")
    const retry = await runMeasurement(config({ ...t, command, reps: 1, onlySlots: [{ case: "default", rep: 0, variant: "v1" }] }))
    expect(retry.results.v1).toEqual([])
    expect(retry.errors.v1?.[0]?.class).toBe("boom")
    expect(readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")).toBe("")
    const errs = readFileSync(join(t.runDir, "v1", "errors.jsonl"), "utf8").trim().split("\n")
    expect(errs).toHaveLength(1)
  })

  test("a batch retry runs only the missing cases and leaves one row per slot", async () => {
    const t = fresh()
    const command = `if [ -e "${t.dir}/second" ]; then cp "$RATCHET_CASES_FILE" "${t.dir}/retry-cases"; fi; while read c; do if [ "$c" = c ] && [ ! -e "${t.dir}/second" ]; then continue; fi; echo "{\\"case\\":\\"$c\\",\\"rep\\":$RATCHET_REP,\\"metrics\\":{\\"m\\":1}}"; done < "$RATCHET_CASES_FILE" > "$RATCHET_OUT/results.jsonl"`
    const base = { ...t, command, batch: true, cases: ["a", "b", "c"], reps: 1 }
    const first = await runMeasurement(config(base))
    expect(first.results.v1?.map((r) => r.case)).toEqual(["a", "b"])
    expect(first.errors.v1?.map((r) => r.case)).toEqual(["c"])
    writeFileSync(join(t.dir, "second"), "")
    const retry = await runMeasurement(config({ ...base, onlySlots: [{ case: "c", rep: 0 }] }))
    expect(readFileSync(join(t.dir, "retry-cases"), "utf8")).toBe("c\n")
    expect(retry.results.v1?.map((r) => r.case)).toEqual(["c"])
    const rows = readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8").trim().split("\n")
    expect(rows.map((l) => JSON.parse(l).case).sort()).toEqual(["a", "b", "c"])
    expect(readFileSync(join(t.runDir, "v1", "errors.jsonl"), "utf8")).toBe("")
  })

  test("every execution gets its own empty output directory", async () => {
    const t = fresh()
    const command = `echo "$RATCHET_OUT" >> "$LAUNCH_LOG"; ls "$RATCHET_OUT" | wc -l | tr -d ' ' >> "$LAUNCH_LOG"; echo old > "$RATCHET_OUT/leftover"; echo METRIC m=1`
    await runMeasurement(config({ ...t, command, reps: 1 }))
    await runMeasurement(config({ ...t, command, reps: 1 }))
    const lines = launches(t.dir)
    expect(lines[0]).not.toBe(lines[2])
    // Only the runner's own attempt record is there: nothing an earlier execution left.
    expect([lines[1], lines[3]]).toEqual(["1", "1"])
  })

  test("case ids that sanitize alike get distinct output directories", async () => {
    const t = fresh()
    const command = `echo "$RATCHET_OUT" >> "$LAUNCH_LOG"; echo METRIC m=1`
    const res = await runMeasurement(config({ ...t, command, cases: ["a/b", "a_b", "a b"], reps: 1 }))
    expect(new Set(launches(t.dir)).size).toBe(3)
    expect(res.results.v1).toHaveLength(3)
  })
})

describe("explicit errors and metric capture", () => {
  test("an error row written by the harness is not replaced by partial METRIC output", async () => {
    const t = fresh()
    const command = `echo METRIC partial=1; echo '{"case":"default","rep":0,"class":"harness_failed"}' > "$RATCHET_OUT/errors.jsonl"`
    const res = await runMeasurement(config({ ...t, command, reps: 1 }))
    expect(res.results.v1).toEqual([])
    expect(res.errors.v1?.map((e) => e.class)).toEqual(["harness_failed"])
  })

  test("METRIC lines after output larger than the log cap are still scored", async () => {
    const t = fresh()
    const command = `yes xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx | head -c 6500000; echo; echo METRIC late=7`
    const res = await runMeasurement(config({ ...t, command, reps: 1 }))
    expect(res.results.v1?.[0]?.metrics.late).toBe(7)
  })
})

describe("process lifetime", () => {
  test("a timeout kills a descendant in the same group, not just the shell", async () => {
    const t = fresh()
    const command = `sleep 30 & echo $! > "${t.dir}/child"; sleep 30`
    await runMeasurement(config({ ...t, command, timeoutMs: 300, reps: 1 }))
    const pid = Number(readFileSync(join(t.dir, "child"), "utf8").trim())
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0)
      } catch {
        break
      }
      await Bun.sleep(20)
    }
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test("a descendant in another session that keeps the pipes open does not hold the measurement", async () => {
    const t = fresh()
    const command = `setsid sleep 30 & echo $! > "${t.dir}/far"; echo METRIC m=1`
    const started = Date.now()
    try {
      const res = await runMeasurement(config({ ...t, command, reps: 1 }))
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(res.results.v1?.[0]?.metrics.m).toBe(1)
    } finally {
      try {
        process.kill(Number(readFileSync(join(t.dir, "far"), "utf8").trim()), "SIGKILL")
      } catch {
        // Already gone.
      }
    }
  })

  test("a shell that exits before the deadline is scored even when a helper holds stdout past it", async () => {
    const t = fresh()
    const command = `sleep 30 & echo $! > "${t.dir}/held"; echo '{"case":"default","rep":0,"metrics":{"m":1}}' > "$RATCHET_OUT/results.jsonl"`
    const res = await runMeasurement(config({ ...t, command, timeoutMs: 200, reps: 1 }))
    expect(res.results.v1?.[0]?.metrics.m).toBe(1)
    const pid = Number(readFileSync(join(t.dir, "held"), "utf8").trim())
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0)
      } catch {
        break
      }
      await Bun.sleep(20)
    }
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test("a timeout with such a descendant also returns", async () => {
    const t = fresh()
    const command = `setsid sleep 30 & echo $! > "${t.dir}/far"; sleep 30`
    const started = Date.now()
    try {
      const res = await runMeasurement(config({ ...t, command, timeoutMs: 300, reps: 1 }))
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(res.errors.v1?.[0]?.class).toBe("timeout")
    } finally {
      try {
        process.kill(Number(readFileSync(join(t.dir, "far"), "utf8").trim()), "SIGKILL")
      } catch {
        // Already gone.
      }
    }
  })

  test("a stop request seen while a command runs kills it", async () => {
    const t = fresh()
    const began = Date.now()
    const res = await runMeasurement(
      config({ ...t, command: "sleep 30", reps: 1, shouldStop: () => Date.now() - began > 300 }),
    )
    expect(res.stopped).toBe(true)
    expect(Date.now() - began).toBeLessThan(10_000)
    expect(res.results.v1).toEqual([])
  })

  test("a stop seen by one worker cancels the executions running beside it", async () => {
    const t = fresh()
    const began = Date.now()
    const res = await runMeasurement(
      config({
        ...t,
        command: `if [ "$RATCHET_REP" = 0 ]; then echo METRIC m=1; else sleep 30; fi`,
        reps: 2,
        concurrency: 2,
        shouldStop: () => Date.now() - began > 400,
      }),
    )
    expect(res.stopped).toBe(true)
    expect(Date.now() - began).toBeLessThan(10_000)
  })
})

describe("traces", () => {
  test("a trace written for a case that is not a trace case is reported", async () => {
    const t = fresh()
    const command = `echo '[]' > "$RATCHET_OUT/trace.json"; echo METRIC m=1`
    const res = await runMeasurement(config({ ...t, command, cases: ["train", "test"], reps: 1, traceCases: ["train"] }))
    expect(res.traceViolations.map((v) => `${v.variant}/${v.case}/${v.rep}`)).toEqual(["v1/test/0"])
    expect(res.traceViolations[0]?.path).toMatch(/trace\.json$/)
  })

  test("a trace directory counts, and a batch with a test case reports that case", async () => {
    const t = fresh()
    const command = `mkdir "$RATCHET_OUT/trace"; echo x > "$RATCHET_OUT/trace/m.txt"; while read c; do echo "{\\"case\\":\\"$c\\",\\"rep\\":0,\\"metrics\\":{\\"m\\":1}}"; done < "$RATCHET_CASES_FILE" > "$RATCHET_OUT/results.jsonl"`
    const res = await runMeasurement(
      config({ ...t, command, batch: true, cases: ["train", "test"], reps: 1, traceCases: ["train"] }),
    )
    expect(res.traceViolations.map((v) => v.case)).toEqual(["test"])
  })

  test("no trace, no finding", async () => {
    const t = fresh()
    const res = await runMeasurement(config({ ...t, reps: 1 }))
    expect(res.traceViolations).toEqual([])
  })
})

describe("arms that share one checkout", () => {
  const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

  function repoWithTwoCommits(dir: string): { ws: RunWorkspace; a: string; b: string } {
    const repo = join(dir, "repo")
    mkdirSync(repo)
    sh(repo, "init", "-q", "-b", "main")
    sh(repo, "config", "user.name", "T")
    sh(repo, "config", "user.email", "t@example.com")
    sh(repo, "config", "commit.gpgsign", "false")
    writeFileSync(join(repo, "score.txt"), "METRIC score=1\n")
    sh(repo, "add", "-A")
    sh(repo, "commit", "-q", "-m", "a")
    const a = sh(repo, "rev-parse", "HEAD")
    const ws = createRunWorkspace({ repo, run: "r1", base: a, useWt: false, worktreePath: join(dir, "run-wt") })
    writeFileSync(join(ws.path, "score.txt"), "METRIC score=2\n")
    const b = commitAttempt(ws, "b")
    return { ws, a, b }
  }

  test("each arm reads its own commit under interleaving, one execution at a time", async () => {
    const t = fresh()
    const { ws, a, b } = repoWithTwoCommits(t.dir)
    const command = `echo start >> "${t.dir}/ev"; cat score.txt; sleep 0.1; echo end >> "${t.dir}/ev"`
    const res = await runMeasurement(
      config({
        ...t,
        command,
        arms: [
          { variant: "best", cwd: ws.path, commit: a },
          { variant: "cand", cwd: ws.path, commit: b },
        ],
        reps: 4,
        interleave: true,
        concurrency: 4,
        checkout: (arm) => checkoutCommit(ws, arm.commit),
        release: () => restoreBranch(ws),
      }),
    )
    expect(res.results.best?.map((r) => r.metrics.score)).toEqual([1, 1, 1, 1])
    expect(res.results.cand?.map((r) => r.metrics.score)).toEqual([2, 2, 2, 2])
    expect(readFileSync(join(t.dir, "ev"), "utf8").trim().split("\n").join(",")).toBe(
      "start,end,start,end,start,end,start,end,start,end,start,end,start,end,start,end",
    )
    expect(sh(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ratchet/r1")
  })

  test("arms sharing a directory need commits and a checkout function", async () => {
    const t = fresh()
    const arms = [
      { variant: "x", cwd: t.cwd },
      { variant: "y", cwd: t.cwd },
    ]
    await expect(runMeasurement(config({ ...t, arms }))).rejects.toThrow(/commit/)
    const withCommits = arms.map((a, i) => ({ ...a, commit: `c${i}` }))
    await expect(runMeasurement(config({ ...t, arms: withCommits }))).rejects.toThrow(/checkout/)
  })

  test("a failed checkout is an error row and the command does not run", async () => {
    const t = fresh()
    const res = await runMeasurement(
      config({
        ...t,
        reps: 1,
        arms: [
          { variant: "x", cwd: t.cwd, commit: "c0" },
          { variant: "y", cwd: t.cwd, commit: "c1" },
        ],
        checkout: () => {
          throw new Error("no such commit")
        },
      }),
    )
    expect(res.results.x).toEqual([])
    expect(res.errors.x?.[0]?.class).toBe("checkout_failed")
    expect(existsSync(join(t.dir, "launch.log"))).toBe(false)
  })

  test("interleaving is serial even when concurrency is higher", async () => {
    const t = fresh()
    const dirs = ["p", "q"].map((n) => {
      const d = join(t.dir, n)
      mkdirSync(d)
      return d
    })
    const command = `echo start >> "${t.dir}/ev2"; sleep 0.1; echo end >> "${t.dir}/ev2"; echo METRIC m=1`
    await runMeasurement(
      config({
        ...t,
        command,
        arms: [
          { variant: "p", cwd: dirs[0] as string },
          { variant: "q", cwd: dirs[1] as string },
        ],
        reps: 2,
        interleave: true,
        concurrency: 4,
      }),
    )
    const ev = readFileSync(join(t.dir, "ev2"), "utf8").trim().split("\n")
    expect(ev.join(",")).toBe("start,end,start,end,start,end,start,end")
  })
})

function existsPid(dir: string): boolean {
  try {
    return readFileSync(join(dir, "pid"), "utf8").trim() !== ""
  } catch {
    return false
  }
}

describe("review fixes: pinning, stops, retries and protocol output", () => {
  const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

  function twoCommits(dir: string): { ws: RunWorkspace; a: string; b: string } {
    const repo = join(dir, "repo")
    mkdirSync(repo)
    sh(repo, "init", "-q", "-b", "main")
    sh(repo, "config", "user.name", "T")
    sh(repo, "config", "user.email", "t@example.com")
    sh(repo, "config", "commit.gpgsign", "false")
    writeFileSync(join(repo, "score.txt"), "METRIC score=1\n")
    sh(repo, "add", "-A")
    sh(repo, "commit", "-q", "-m", "a")
    const a = sh(repo, "rev-parse", "HEAD")
    const ws = createRunWorkspace({ repo, run: "r1", base: a, useWt: false, worktreePath: join(dir, "run-wt") })
    writeFileSync(join(ws.path, "score.txt"), "METRIC score=2\n")
    return { ws, a, b: commitAttempt(ws, "b") }
  }

  test("a runDir inside the worktree root is refused for a cwd in a subdirectory; prior results survive", async () => {
    const t = fresh()
    const { ws } = twoCommits(t.dir)
    const sub = join(ws.path, "packages", "app")
    mkdirSync(sub, { recursive: true })
    const inTree = join(ws.path, ".ratchet")
    mkdirSync(join(inTree, "v1"), { recursive: true })
    writeFileSync(join(inTree, "v1", "results.jsonl"), "prior\n")
    await expect(runMeasurement(config({ ...t, runDir: inTree, arms: [{ variant: "v1", cwd: sub }] }))).rejects.toThrow(/inside the measured tree/)
    expect(readFileSync(join(inTree, "v1", "results.jsonl"), "utf8")).toBe("prior\n")
  })

  test("arms in sibling subdirectories of one worktree: a pinned arm and an unpinned arm are refused", async () => {
    const t = fresh()
    const { ws, a } = twoCommits(t.dir)
    const subA = join(ws.path, "a")
    const subB = join(ws.path, "b")
    mkdirSync(subA, { recursive: true })
    mkdirSync(subB, { recursive: true })
    const arms = [
      { variant: "A", cwd: subA, commit: a },
      { variant: "B", cwd: subB },
    ]
    await expect(runMeasurement(config({ ...t, arms, checkout: (arm) => checkoutCommit(ws, arm.commit) }))).rejects.toThrow(/each needs a commit/)
  })

  test("arms in sibling subdirectories of one worktree, both pinned, each read their own commit", async () => {
    const t = fresh()
    const { ws } = twoCommits(t.dir)
    const subA = join(ws.path, "a")
    const subB = join(ws.path, "b")
    mkdirSync(subA, { recursive: true })
    mkdirSync(subB, { recursive: true })
    writeFileSync(join(subA, "keep"), "")
    writeFileSync(join(subB, "keep"), "")
    const c1 = commitAttempt(ws, "c1")
    writeFileSync(join(ws.path, "score.txt"), "METRIC score=3\n")
    const c2 = commitAttempt(ws, "c2")
    const res = await runMeasurement(
      config({
        ...t,
        command: "cat ../score.txt",
        arms: [
          { variant: "A", cwd: subA, commit: c1 },
          { variant: "B", cwd: subB, commit: c2 },
        ],
        reps: 2,
        checkout: (arm) => checkoutCommit(ws, arm.commit),
        release: () => restoreBranch(ws),
      }),
    )
    expect(res.results.A?.map((r) => r.metrics.score)).toEqual([2, 2])
    expect(res.results.B?.map((r) => r.metrics.score)).toEqual([3, 3])
  })

  test("git run from RATCHET_OUT finds no repository; git -C the start directory reads the pinned commit", async () => {
    const t = fresh()
    const { ws, a, b } = twoCommits(t.dir)
    expect(a).not.toBe(b)
    const res = await runMeasurement(
      config({
        ...t,
        runDir: ws.runDir,
        env: { EXPECT: b, MAIN: a },
        command: `sh -c 'start=$PWD; [ "$(git -C "$start" rev-parse HEAD)" = "$EXPECT" ] && echo "METRIC pinned=1" || echo "METRIC pinned=0"; if (cd "$RATCHET_OUT" && git rev-parse HEAD >/dev/null 2>&1); then echo "METRIC leak=1"; else echo "METRIC leak=0"; fi; echo "METRIC score=1"'`,
        arms: [{ variant: "v1", cwd: ws.path, commit: b }],
        reps: 1,
        checkout: (arm) => checkoutCommit(ws, arm.commit),
        release: () => restoreBranch(ws),
      }),
    )
    expect(res.results.v1?.[0]?.metrics.pinned).toBe(1)
    expect(res.results.v1?.[0]?.metrics.leak).toBe(0)
  })

  test("a runDir that passes through a symlink inside the worktree is refused even when it points outside", async () => {
    const t = fresh()
    const { ws } = twoCommits(t.dir)
    const outside = join(t.dir, "outside-run")
    mkdirSync(outside)
    const link = join(ws.path, ".ratchet")
    symlinkSync(outside, link)
    await expect(runMeasurement(config({ ...t, runDir: link, arms: [{ variant: "v1", cwd: ws.path }] }))).rejects.toThrow(/symlink/)
    expect(readdirSync(outside)).toEqual([])
    expect(readdirSync(ws.path).sort()).toEqual(expect.arrayContaining([".ratchet"]))
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
  })

  test("a single arm that names a commit needs a checkout function", async () => {
    const t = fresh()
    await expect(
      runMeasurement(config({ ...t, arms: [{ variant: "x", cwd: t.cwd, commit: "abc" }] })),
    ).rejects.toThrow(/checkout function/)
  })

  test("a symlink alias of a checkout counts as a shared checkout", async () => {
    const t = fresh()
    const alias = join(t.dir, "alias")
    symlinkSync(t.cwd, alias)
    const arms = [
      { variant: "x", cwd: t.cwd },
      { variant: "y", cwd: alias },
    ]
    await expect(runMeasurement(config({ ...t, arms }))).rejects.toThrow(/each needs a commit/)
  })

  test("every execution is checked out afresh, so one never reads what the last left behind", async () => {
    const t = fresh()
    const { ws, a, b } = twoCommits(t.dir)
    let calls = 0
    const res = await runMeasurement(
      config({
        ...t,
        command: `cat score.txt; echo junk >> score.txt; touch stray.txt`,
        arms: [
          { variant: "best", cwd: ws.path, commit: a },
          { variant: "cand", cwd: ws.path, commit: b },
        ],
        reps: 3,
        checkout: (arm) => {
          calls++
          checkoutCommit(ws, arm.commit)
        },
        release: () => restoreBranch(ws),
      }),
    )
    expect(calls).toBe(6)
    expect(res.results.best?.map((r) => r.metrics.score)).toEqual([1, 1, 1])
    expect(res.results.cand?.map((r) => r.metrics.score)).toEqual([2, 2, 2])
  })

  test("a stop that arrives during the checkout keeps the harness from starting", async () => {
    const t = fresh()
    let stop = false
    const res = await runMeasurement(
      config({
        ...t,
        arms: [{ variant: "v1", cwd: t.cwd, commit: "c" }],
        reps: 1,
        checkout: () => {
          stop = true
        },
        shouldStop: () => stop,
      }),
    )
    expect(res.stopped).toBe(true)
    expect(existsSync(join(t.dir, "launch.log"))).toBe(false)
  })

  test("a failing worker aborts its siblings and they are gone before the release", async () => {
    const t = fresh()
    const pids = join(t.dir, "pids")
    let aliveAtRelease: boolean | undefined
    const cwdB = join(t.dir, "wt-b")
    mkdirSync(cwdB)
    await expect(
      runMeasurement(
        config({
          ...t,
          command: `if [ "$RATCHET_VARIANT" = a ]; then while [ ! -s "${pids}" ]; do sleep 0.01; done; echo METRIC m=1; else echo $$ > "${pids}"; sleep 30; fi`,
          arms: [
            { variant: "a", cwd: t.cwd },
            { variant: "b", cwd: cwdB },
          ],
          reps: 1,
          concurrency: 2,
          onExecution: (u) => {
            if (u.variant === "a") throw new Error("worker failed")
          },
          release: () => {
            const pid = Number(readFileSync(pids, "utf8").trim())
            try {
              process.kill(pid, 0)
              aliveAtRelease = true
            } catch {
              aliveAtRelease = false
            }
          },
        }),
      ),
    ).rejects.toThrow(/worker failed/)
    expect(aliveAtRelease).toBe(false)
  })

  test("a retry qualified by variant leaves the other arm's successful row alone", async () => {
    const t = fresh()
    const cwdB = join(t.dir, "wt-b")
    mkdirSync(cwdB)
    const base = { ...t, reps: 1, arms: [{ variant: "v1", cwd: t.cwd }, { variant: "v2", cwd: cwdB }] }
    await runMeasurement(config(base))
    const before = readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")
    const retry = await runMeasurement(config({ ...base, onlySlots: [{ case: "default", rep: 0, variant: "v2" }] }))
    expect(retry.launched).toBe(1)
    expect(readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")).toBe(before)
  })

  test("an unqualified retry skips variants that already have a scored row", async () => {
    const t = fresh()
    const cwdB = join(t.dir, "wt-b")
    mkdirSync(cwdB)
    const base = { ...t, reps: 1, arms: [{ variant: "v1", cwd: t.cwd }, { variant: "v2", cwd: cwdB }] }
    await runMeasurement(config(base))
    rmSync(join(t.runDir, "v2", "results.jsonl"))
    const retry = await runMeasurement(config({ ...base, onlySlots: [{ case: "default", rep: 0 }] }))
    expect(retry.launched).toBe(1)
    expect(existsSync(join(t.runDir, "v2", "results.jsonl"))).toBe(true)
  })

  test("trace findings survive a retry of another slot and a clean rerun, until the trace is gone", async () => {
    const t = fresh()
    const command = `if [ "$RATCHET_CASE" = test ] && [ ! -e "${t.dir}/clean" ]; then echo '[]' > "$RATCHET_OUT/trace.json"; fi; echo METRIC m=1`
    const base = { ...t, command, cases: ["train", "test"], reps: 1, traceCases: ["train"] }
    const first = await runMeasurement(config(base))
    expect(first.traceViolations.map((v) => v.case)).toEqual(["test"])
    const retry = await runMeasurement(config({ ...base, onlySlots: [{ case: "train", rep: 0, variant: "v1" }] }))
    expect(retry.traceViolations.map((v) => v.case)).toEqual(["test"])
    writeFileSync(join(t.dir, "clean"), "")
    const rerun = await runMeasurement(config({ ...base, onlySlots: [{ case: "test", rep: 0, variant: "v1" }] }))
    // The earlier trace is still on disk, so the variant is still rejected.
    expect(rerun.traceViolations.map((v) => v.case)).toEqual(["test"])
    rmSync(first.traceViolations[0]?.path as string)
    const again = await runMeasurement(config({ ...base, onlySlots: [{ case: "test", rep: 0, variant: "v1" }] }))
    expect(again.traceViolations).toEqual([])
  })

  test("a trace written by an execution that is then stopped is still a finding", async () => {
    const t = fresh()
    const ctl = new AbortController()
    const command = `echo '[]' > "$RATCHET_OUT/trace.json"; sleep 5`
    setTimeout(() => ctl.abort(), 500)
    const res = await runMeasurement(config({ ...t, command, reps: 1, timeoutMs: 10_000, signal: ctl.signal }))
    expect(res.stopped).toBe(true)
    expect(res.traceViolations).toHaveLength(1)
    const again = await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1, onlySlots: [{ case: "other", rep: 9 }] }))
    expect(again.traceViolations).toHaveLength(1)
  })

  test("a silent successful command is scored on wall_s and exit_ok; a silent failure is not", async () => {
    const t = fresh()
    const ok = await runMeasurement(config({ ...t, command: "true", reps: 1 }))
    expect(ok.results.v1?.[0]?.gates).toEqual({ exit_ok: true })
    expect(Object.keys(ok.results.v1?.[0]?.metrics ?? {})).toEqual(["wall_s"])
    const bad = await runMeasurement(config({ ...t, command: "exit 3", reps: 1, runDir: join(t.dir, "run2") }))
    expect(bad.results.v1).toEqual([])
    expect(bad.errors.v1?.[0]?.class).toBe("exit_nonzero")
  })

  test("the tail of an oversized line is not parsed as a METRIC line", async () => {
    const t = fresh()
    const command = `head -c 70000 /dev/zero | tr '\\000' x; sleep 0.3; printf 'METRIC evil=9\\n'; echo METRIC real=1`
    const res = await runMeasurement(config({ ...t, command, reps: 1 }))
    const metrics = res.results.v1?.[0]?.metrics ?? {}
    expect(metrics.real).toBe(1)
    expect(metrics.evil).toBeUndefined()
  })

  test("a staged measurement leaves prior results alone until it is promoted", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 2 }))
    const before = readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")
    let polls = 0
    const stopped = await runMeasurement(
      config({ ...t, command: "echo METRIC m=5", reps: 2, stage: "re1", shouldStop: () => polls++ > 0 }),
    )
    expect(stopped.stopped).toBe(true)
    expect(readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")).toBe(before)
    const slots = [
      { case: "default", rep: 0 },
      { case: "default", rep: 1 },
    ]
    await runMeasurement(config({ ...t, command: "echo METRIC m=5", reps: 2, stage: "re1", onlySlots: slots }))
    expect(readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")).toBe(before)
    promoteStage(t.runDir, "re1")
    const now = readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")
    expect(now).not.toBe(before)
    expect(now.match(/"m":5/g)).toHaveLength(2)
    expect(existsSync(join(t.runDir, ".staging", "re1"))).toBe(false)
  })

  test("a dropped stage never touches the variants' results", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1 }))
    const before = readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")
    await runMeasurement(config({ ...t, command: "echo METRIC m=9", reps: 1, stage: "x" }))
    dropStage(t.runDir, "x")
    expect(readFileSync(join(t.runDir, "v1", "results.jsonl"), "utf8")).toBe(before)
    expect(existsSync(join(t.runDir, ".staging", "x"))).toBe(false)
  })

  test("reps of one pinned arm never overlap checkout and harness, whatever the concurrency", async () => {
    const t = fresh()
    const log = join(t.dir, "order.log")
    const checkout = async () => {
      appendFileSync(log, "checkout\n")
      await new Promise((r) => setTimeout(r, 30))
    }
    const res = await runMeasurement(
      config({
        ...t,
        command: `echo start >> "${log}"; sleep 0.1; echo end >> "${log}"`,
        reps: 3,
        concurrency: 3,
        arms: [{ variant: "v1", cwd: t.cwd, commit: "abc" }],
        checkout,
      }),
    )
    expect(res.launched).toBe(3)
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(Array(3).fill(["checkout", "start", "end"]).flat())
  })

  test("the harness does not inherit repository-local git variables", async () => {
    const t = fresh()
    const quiet = { ...process.env }
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) Reflect.deleteProperty(quiet, k)
    execFileSync("git", ["init", "-q"], { cwd: t.cwd, env: quiet })
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], {
      cwd: t.cwd,
      env: quiet,
    })
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE }
    process.env.GIT_DIR = "/nonexistent/git"
    process.env.GIT_WORK_TREE = "/nonexistent/tree"
    process.env.GIT_INDEX_FILE = "/nonexistent/index"
    try {
      const command = `echo METRIC head=$(git rev-parse HEAD >/dev/null 2>&1 && echo 1 || echo 0); echo "METRIC leaked=$(env | grep -cE '^GIT_(DIR|WORK_TREE|INDEX_FILE)=')"`
      const res = await runMeasurement(config({ ...t, command, reps: 1, env: { GIT_DIR: "/nonexistent/git2" } }))
      expect(res.results.v1?.[0]?.metrics.head).toBe(1)
      expect(res.results.v1?.[0]?.metrics.leaked).toBe(0)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k)
        else process.env[k] = v
      }
    }
  })

  test("METRIC output past the protocol cap is an error, not a partial score", async () => {
    const t = fresh()
    const command = `yes "METRIC score=1" | head -c 6000000; echo "METRIC late=2"`
    const res = await runMeasurement(config({ ...t, command, reps: 1 }))
    expect(res.results.v1).toEqual([])
    expect(res.errors.v1?.[0]?.class).toBe("protocol_overflow")
  })
})

describe("review fixes: generations, leases and trace paths", () => {
  const live = (t: { runDir: string }, variant: string) => join(t.runDir, variant, "results.jsonl")

  test("a staged measurement holds only the variants it measured, so promotion keeps the live rows of the others", async () => {
    const t = fresh()
    const cwd2 = join(t.dir, "wt2")
    mkdirSync(cwd2)
    const two = [
      { variant: "v1", cwd: t.cwd },
      { variant: "v2", cwd: cwd2 },
    ]
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1, arms: two }))
    await runMeasurement(config({ ...t, command: "echo METRIC m=2", reps: 1, arms: [two[1] as never] }))
    const v1 = readFileSync(live(t, "v1"), "utf8")
    await runMeasurement(config({ ...t, command: "echo METRIC m=7", reps: 1, stage: "s", arms: two, onlySlots: [{ case: "default", rep: 0, variant: "v2" }] }))
    expect(existsSync(join(t.runDir, ".staging", "s", "v1"))).toBe(false)
    promoteStage(t.runDir, "s")
    expect(readFileSync(live(t, "v1"), "utf8")).toBe(v1)
    expect(readFileSync(live(t, "v2"), "utf8")).toContain('"m":7')
  })

  test("promotion refuses a stage that lacks scheduled slots and changes nothing", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 2 }))
    const before = readFileSync(live(t, "v1"), "utf8")
    let polls = 0
    await runMeasurement(config({ ...t, command: "echo METRIC m=5", reps: 2, stage: "part", shouldStop: () => polls++ > 0 }))
    expect(() => promoteStage(t.runDir, "part")).toThrow(/incomplete/)
    expect(readFileSync(live(t, "v1"), "utf8")).toBe(before)
    expect(existsSync(join(t.runDir, ".staging", "part"))).toBe(true)
  })

  test("a promotion that died after its commit record is finished by recovery, without losing rows", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1 }))
    await runMeasurement(config({ ...t, command: "echo METRIC m=5", reps: 1, stage: "r" }))
    mkdirSync(join(t.runDir, ".commits"), { recursive: true })
    writeFileSync(join(t.runDir, ".commits", "r.json"), JSON.stringify({ variants: ["v1"] }))
    recoverPromotions(t.runDir)
    recoverPromotions(t.runDir)
    expect(readFileSync(live(t, "v1"), "utf8")).toContain('"m":5')
    expect(existsSync(join(t.runDir, ".staging", "r"))).toBe(false)
    expect(existsSync(join(t.runDir, ".commits", "r.json"))).toBe(false)
  })

  test("promoting a partial retry replaces only its slots and keeps the other reps and their artifacts", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 2 }))
    const outs = (rep: number) => readdirSync(join(t.runDir, "v1", "out"), { recursive: true }).filter((p) => String(p).endsWith(`${sep}${rep}${sep}0`))
    const rep1Before = outs(1)
    await runMeasurement(config({ ...t, command: "echo METRIC m=5", reps: 2, stage: "retry", onlySlots: [{ case: "default", rep: 0 }] }))
    promoteStage(t.runDir, "retry")
    const rows = readFileSync(live(t, "v1"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { rep: number; metrics: { m: number } })
    expect(rows.map((r) => [r.rep, r.metrics.m]).sort()).toEqual([[0, 5], [1, 1]])
    expect(outs(1)).toEqual(rep1Before)
    expect(outs(0)).toHaveLength(1)
    // The staged attempt took an id that no other attempt of the run uses: the live rep 0 keeps its own.
    const ids = readdirSync(join(t.runDir, "v1", "out"), { recursive: true }).filter((p) => /\/[0-9]+\/[0-9]+$/.test(String(p))).map((p) => String(p).split(sep).pop())
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toHaveLength(3)
  })

  test("a restarted stage first finishes a promotion that died after the variant moved live", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1 }))
    await runMeasurement(config({ ...t, command: "echo METRIC m=5", reps: 1, stage: "r" }))
    mkdirSync(join(t.runDir, ".commits"), { recursive: true })
    writeFileSync(
      join(t.runDir, ".commits", "r.json"),
      JSON.stringify({ variants: ["v1"], slots: { v1: [{ case: "default", rep: 0 }] } }),
    )
    recoverPromotions(t.runDir)
    expect(readFileSync(live(t, "v1"), "utf8")).toContain('"m":5')
    // Interrupted state: the accepted rows are live, the journal was not cleared, the stage was recreated empty.
    mkdirSync(join(t.runDir, ".staging", "r", "v1"), { recursive: true })
    writeFileSync(
      join(t.runDir, ".commits", "r.json"),
      JSON.stringify({ variants: ["v1"], slots: { v1: [{ case: "default", rep: 0 }] } }),
    )
    let polls = 0
    await runMeasurement(config({ ...t, command: "echo METRIC m=9", reps: 1, stage: "r", shouldStop: () => polls++ >= 0 }))
    dropStage(t.runDir, "r")
    expect(readFileSync(live(t, "v1"), "utf8")).toContain('"m":5')
    expect(readFileSync(live(t, "v1"), "utf8")).not.toContain('"m":9')
    expect(existsSync(join(t.runDir, ".commits", "r.json"))).toBe(false)
  })

  test("a trace found in a staged measurement is still found after promotion", async () => {
    const t = fresh()
    const command = 'echo "{}" > "$RATCHET_OUT/trace.json"; echo METRIC m=1'
    const first = await runMeasurement(config({ ...t, command, reps: 1, stage: "tr" }))
    expect(first.traceViolations).toHaveLength(1)
    promoteStage(t.runDir, "tr")
    const after = await runMeasurement(config({ ...t, command, reps: 1, onlySlots: [] }))
    expect(after.traceViolations).toHaveLength(1)
    expect(existsSync(after.traceViolations[0]?.path ?? "")).toBe(true)
  })

  test("the lease on a pinned worktree lasts until release: a second measurement waits for it", async () => {
    const t = fresh()
    const log: string[] = []
    const run = (name: string, extra: Partial<RunnerConfig> = {}) =>
      runMeasurement(
        config({
          ...t,
          command: "echo METRIC m=1",
          reps: 1,
          arms: [{ variant: name, cwd: t.cwd, commit: "abc" }],
          checkout: () => void log.push(`${name} checkout`),
          release: async () => {
            await new Promise((r) => setTimeout(r, 80))
            log.push(`${name} release`)
          },
          ...extra,
        }),
      )
    await Promise.all([run("a"), run("b")])
    expect(log).toEqual(["a checkout", "a release", "b checkout", "b release"])
  })

  test("a measurement that is told to stop while it waits for the lease checks nothing out and launches nothing", async () => {
    const t = fresh()
    let checkouts = 0
    let stop = false
    const slow = runMeasurement(
      config({ ...t, command: "sleep 0.2; echo METRIC m=1", reps: 1, arms: [{ variant: "a", cwd: t.cwd, commit: "abc" }], checkout: () => void checkouts++ }),
    )
    const waiting = runMeasurement(
      config({ ...t, command: "echo METRIC m=1", reps: 1, arms: [{ variant: "b", cwd: t.cwd, commit: "abc" }], checkout: () => void checkouts++, shouldStop: () => stop }),
    )
    stop = true
    const [, res] = await Promise.all([slow, waiting])
    expect(res.launched).toBe(0)
    expect(res.stopped).toBe(true)
    expect(checkouts).toBe(1)
  })
})

describe("review 943ba937: promotion cleanup, attempt ids and staged traces", () => {
  const liveFile = (t: { runDir: string }, variant: string, name = "results.jsonl") => join(t.runDir, variant, name)
  const BOTH = `echo '{"case":"default","rep":0,"metrics":{"m":5}}' > "$RATCHET_OUT/results.jsonl"; echo '{"case":"default","rep":0,"class":"late"}' > "$RATCHET_OUT/errors.jsonl"`
  const leftovers = (runDir: string): string[] => {
    const dir = join(runDir, ".commits")
    return existsSync(dir) ? readdirSync(dir) : []
  }

  for (const step of ["merged", "staged-renamed", "old-removed", "trash-removed"] as const) {
    test(`an interruption after "${step}" keeps the live score of a slot with a result and an error, and recovery finishes cleanly`, async () => {
      const t = fresh()
      await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1 }))
      await runMeasurement(config({ ...t, command: BOTH, reps: 1, stage: "r" }))
      expect(() =>
        promoteStage(t.runDir, "r", (s) => {
          if (s === step) throw new Error("interrupted")
        }),
      ).toThrow("interrupted")
      recoverPromotions(t.runDir)
      recoverPromotions(t.runDir)
      expect(readFileSync(liveFile(t, "v1"), "utf8")).toContain('"m":5')
      expect(readFileSync(liveFile(t, "v1", "errors.jsonl"), "utf8")).toContain('"late"')
      expect(existsSync(join(t.runDir, ".staging", "r"))).toBe(false)
      expect(leftovers(t.runDir)).toEqual([])
    })
  }

  test("a stage that was deleted only in part is never replayed: the live score stays", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1 }))
    await runMeasurement(config({ ...t, command: BOTH, reps: 1, stage: "r" }))
    expect(() =>
      promoteStage(t.runDir, "r", (s) => {
        if (s === "staged-renamed") throw new Error("interrupted")
      }),
    ).toThrow("interrupted")
    // The recursive delete of the renamed stage died after `results.jsonl` and before `errors.jsonl`.
    const trash = leftovers(t.runDir).filter((n) => n.includes(".trash-"))
    expect(trash).toHaveLength(1)
    rmSync(join(t.runDir, ".commits", trash[0] as string, "v1", "results.jsonl"))
    expect(existsSync(join(t.runDir, ".commits", trash[0] as string, "v1", "errors.jsonl"))).toBe(true)
    recoverPromotions(t.runDir)
    expect(readFileSync(liveFile(t, "v1"), "utf8")).toContain('"m":5')
    expect(leftovers(t.runDir)).toEqual([])
  })

  test("dropping a stage moves it out of the way before deleting it", async () => {
    const t = fresh()
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1, stage: "d" }))
    dropStage(t.runDir, "d")
    expect(existsSync(join(t.runDir, ".staging", "d"))).toBe(false)
    expect(leftovers(t.runDir)).toEqual([])
  })

  test("attempt ids are unique across stages created before either is promoted, in batch mode too", async () => {
    const t = fresh()
    const command = `while read c; do echo "{\\"case\\":\\"$c\\",\\"rep\\":0,\\"metrics\\":{\\"m\\":1}}"; done < "$RATCHET_CASES_FILE" > "$RATCHET_OUT/results.jsonl"`
    const base = { ...t, command, batch: true, cases: ["a", "b"], reps: 1 }
    await runMeasurement(config(base))
    await runMeasurement(config({ ...base, stage: "one", onlySlots: [{ case: "a", rep: 0, variant: "v1" }] }))
    await runMeasurement(config({ ...base, stage: "two", onlySlots: [{ case: "b", rep: 0, variant: "v1" }] }))
    const attempts = () => readdirSync(join(t.runDir, "v1", "out", "_batch", "0"))
    promoteStage(t.runDir, "one")
    const afterOne = attempts()
    promoteStage(t.runDir, "two")
    const all = attempts()
    expect(all).toHaveLength(3)
    expect(new Set(all).size).toBe(3)
    // Promoting the second stage deleted nothing of the first.
    for (const id of afterOne) expect(all).toContain(id)
    expect(readFileSync(liveFile(t, "v1"), "utf8").trim().split("\n")).toHaveLength(2)
    // The run-level counter recorded every id that was drawn.
    expect(Number(readFileSync(join(t.runDir, ".attempts"), "utf8"))).toBe(2)
  })

  test("an id already used in another stage's directory is skipped", async () => {
    const t = fresh()
    mkdirSync(join(t.runDir, ".staging", "old", "v1", "out"), { recursive: true })
    await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1 }))
    const outRel = readdirSync(join(t.runDir, "v1", "out"))[0] as string
    const counter = readFileSync(join(t.runDir, ".attempts"), "utf8")
    // A stage of an older run already holds attempt `counter + 1` for this slot.
    mkdirSync(join(t.runDir, ".staging", "old", "v1", "out", outRel, "0", String(Number(counter) + 1)), { recursive: true })
    await runMeasurement(config({ ...t, command: "echo METRIC m=2", reps: 1, stage: "new" }))
    const ids = readdirSync(join(t.runDir, ".staging", "new", "v1", "out", outRel, "0"))
    expect(ids).toEqual([String(Number(counter) + 2)])
  })

  test("a clean staged retry is still judged with the live trace that remains on disk, and promotion keeps the finding", async () => {
    const t = fresh()
    const command = `if [ "$RATCHET_CASE" = test ] && [ ! -e "${t.dir}/clean" ]; then echo '[]' > "$RATCHET_OUT/trace.json"; fi; echo METRIC m=1`
    const base = { ...t, command, cases: ["train", "test"], reps: 1, traceCases: ["train"] }
    const first = await runMeasurement(config(base))
    const trace = first.traceViolations[0]?.path as string
    expect(first.traceViolations.map((v) => v.case)).toEqual(["test"])
    writeFileSync(join(t.dir, "clean"), "")
    const retry = await runMeasurement(config({ ...base, stage: "clean", onlySlots: [{ case: "test", rep: 0, variant: "v1" }] }))
    expect(retry.traceViolations.map((v) => v.path)).toEqual([trace])
    promoteStage(t.runDir, "clean")
    const after = await runMeasurement(config({ ...base, onlySlots: [] }))
    expect(after.traceViolations.map((v) => v.path)).toEqual([trace])
    expect(existsSync(trace)).toBe(true)
    rmSync(trace)
    const gone = await runMeasurement(config({ ...base, onlySlots: [] }))
    expect(gone.traceViolations).toEqual([])
  })
})

describe("review 754c6bfc: crash recovery, retained traces and journaled retries", () => {
  const RUNNER = join(import.meta.dir, "runner.ts")
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const waitFor = async (what: string, ok: () => boolean, ms = 15_000): Promise<void> => {
    for (let waited = 0; !ok(); waited += 25) {
      if (waited > ms) throw new Error(`timed out waiting for ${what}`)
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  const records = (runDir: string): string[] => {
    const dir = join(runDir, ".inflight")
    return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : []
  }

  test("a crashed runner's harness is killed and its trace judged before the next checkout", async () => {
    const t = fresh()
    const pidFile = join(t.dir, "harness.pid")
    const command = `echo $$ > "${pidFile}"; echo '[]' > "$RATCHET_OUT/trace.json"; sleep 60`
    const script = `import { runMeasurement } from ${JSON.stringify(RUNNER)}
await runMeasurement({ run: "r1", command: ${JSON.stringify(command)}, runDir: ${JSON.stringify(t.runDir)}, arms: [{ variant: "v1", cwd: ${JSON.stringify(t.cwd)} }], cases: ["default"], reps: 1, interleave: false, batch: false, timeoutMs: 120000, concurrency: 1 })`
    const child = Bun.spawn(["bun", "-e", script], { stdout: "ignore", stderr: "ignore" })
    await waitFor("the harness to start", () => existsSync(pidFile) && records(t.runDir).length === 1)
    const harness = Number(readFileSync(pidFile, "utf8").trim())
    await waitFor(
      "the record to name the process group",
      () => JSON.parse(readFileSync(join(t.runDir, ".inflight", records(t.runDir)[0] as string), "utf8")).pid === harness,
    )
    child.kill("SIGKILL") // the crash: the harness, in its own process group, survives
    await child.exited
    expect(alive(harness)).toBe(true)

    const sawAlive: boolean[] = []
    const next = () =>
      runMeasurement(
        config({
          ...t,
          command: "echo METRIC m=1",
          reps: 1,
          arms: [{ variant: "v1", cwd: t.cwd, commit: "abc" }],
          checkout: () => {
            sawAlive.push(alive(harness))
          },
        }),
      )
    if (!hostHasProc) {
      // Without /proc the group id cannot be proven to be the recorded harness (README.md, Runner): fail closed.
      try {
        await expect(next()).rejects.toThrow("no /proc to prove it is the recorded harness")
        expect(sawAlive).toEqual([])
        expect(records(t.runDir)).toHaveLength(1)
      } finally {
        killGroup(harness) // the group this test's child started
      }
      return
    }
    const result = await next()
    expect(sawAlive).toEqual([false])
    expect(records(t.runDir)).toEqual([])
    // The orphan's held-out trace was found although nothing had indexed it, and it still counts after a clean run.
    expect(result.traceViolations.map((v) => v.case)).toEqual(["default"])
    expect(existsSync(result.traceViolations[0]?.path as string)).toBe(true)
    expect(readFileSync(join(t.runDir, "v1", "traces.jsonl"), "utf8")).toContain('"default"')
  })

  test("a group that ignores SIGTERM is killed with SIGKILL after the grace period, and confirmed gone", async () => {
    const t = fresh()
    const leader = Bun.spawn(["sh", "-c", "trap '' TERM; while :; do sleep 1; done"], { detached: true, stdout: "ignore", stderr: "ignore" })
    await new Promise((r) => setTimeout(r, 200)) // let the trap install
    const attemptDir = join(t.runDir, "v1", "out", "seg", "0", "0")
    mkdirSync(attemptDir, { recursive: true })
    writeFileSync(join(attemptDir, "attempt.json"), JSON.stringify({ variant: "v1", cases: ["x"], traceCases: [], rep: 0 }))
    writeFileSync(join(attemptDir, "trace.json"), "[]")
    mkdirSync(join(t.runDir, ".inflight"), { recursive: true })
    const rec = { owner: { pid: 2_000_000_000 }, pid: leader.pid, startedAt: new Date().toISOString(), attemptDir, variant: "v1", cases: ["x"], rep: 0 }
    writeFileSync(join(t.runDir, ".inflight", "0.json"), JSON.stringify(rec))
    if (!hostHasProc) {
      // Without /proc the group id cannot be proven to be the recorded harness (README.md, Runner): fail closed.
      try {
        await expect(settleInflight(t.runDir, 200)).rejects.toThrow("no /proc to prove it is the recorded harness")
        expect(alive(leader.pid)).toBe(true)
        expect(records(t.runDir)).toEqual(["0.json"])
      } finally {
        try {
          killGroup(leader.pid) // the group this test started
        } finally {
          await leader.exited
        }
      }
      return
    }
    await settleInflight(t.runDir, 200)
    await leader.exited
    expect(alive(leader.pid)).toBe(false)
    expect(records(t.runDir)).toEqual([])
    expect(readFileSync(join(t.runDir, "v1", "traces.jsonl"), "utf8")).toContain('"x"')
  })

  test("a record whose owner is another running process is refused, not killed", async () => {
    const t = fresh()
    mkdirSync(join(t.runDir, ".inflight"), { recursive: true })
    const rec = { owner: { pid: process.ppid }, pid: null, startedAt: "", attemptDir: join(t.runDir, "none"), variant: "v1", cases: [], rep: 0 }
    writeFileSync(join(t.runDir, ".inflight", "0.json"), JSON.stringify(rec))
    await expect(settleInflight(t.runDir)).rejects.toThrow("refusing to touch the worktree")
    expect(records(t.runDir)).toEqual(["0.json"])
  })

  test("a normal execution leaves no in-flight record, and an attempt records its slots before it runs", async () => {
    const t = fresh()
    const r = await runMeasurement(config({ ...t, command: 'cat "$RATCHET_OUT/attempt.json" > "$LAUNCH_LOG.meta"; echo METRIC m=1', reps: 1 }))
    expect(r.results.v1).toHaveLength(1)
    expect(records(t.runDir)).toEqual([])
    expect(JSON.parse(readFileSync(join(t.dir, "launch.log.meta"), "utf8"))).toEqual({ variant: "v1", cases: ["default"], traceCases: [], rep: 0 })
  })

  test("recovery scans every retained attempt directory, indexed or not, live or staged", async () => {
    const t = fresh()
    const plant = (base: string, id: string, traceCases: string[]) => {
      const dir = join(base, "v1", "out", "seg", "0", id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "attempt.json"), JSON.stringify({ variant: "v1", cases: ["test"], traceCases, rep: 0 }))
      writeFileSync(join(dir, "trace.json"), "[]")
      return join(dir, "trace.json")
    }
    const live = plant(t.runDir, "40", [])
    const staged = plant(join(t.runDir, ".staging", "s"), "41", [])
    plant(join(t.runDir, ".staging", "other"), "42", ["test"]) // a trace case may have one
    const r = await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1 }))
    expect(r.traceViolations.map((v) => v.path)).toEqual([live])
    // The staged finding is indexed in its stage, so a measurement of that stage, and its promotion, carry it.
    expect(readFileSync(join(t.runDir, ".staging", "s", "v1", "traces.jsonl"), "utf8")).toContain('"test"')
    const inStage = await runMeasurement(config({ ...t, command: "echo METRIC m=1", reps: 1, stage: "s", onlySlots: [] }))
    expect(inStage.traceViolations.map((v) => v.path).sort()).toEqual([live, staged].sort())
    expect(existsSync(join(t.runDir, ".staging", "other", "v1", "traces.jsonl"))).toBe(false)
    // A later clean retry does not hide them.
    const again = await runMeasurement(config({ ...t, command: "echo METRIC m=2", reps: 1, onlySlots: [{ case: "default", rep: 0, variant: "v1" }] }))
    expect(again.traceViolations.map((v) => v.path)).toContain(live)
  })

  for (const step of ["journaled", "results-published", "errors-published"] as const) {
    test(`a retry of a scored slot that times out, interrupted after "${step}", leaves the old score or the new timeout row, never neither`, async () => {
      const t = fresh()
      const base = { ...t, reps: 1 }
      await runMeasurement(config({ ...base, command: "echo METRIC m=1" }))
      const retry = { ...base, command: "sleep 5", timeoutMs: 200, onlySlots: [{ case: "default", rep: 0, variant: "v1" }] }
      await expect(
        runMeasurement(
          config({
            ...retry,
            onPublishStep: (s) => {
              if (s === step) throw new Error("crash")
            },
          }),
        ),
      ).rejects.toThrow("crash")
      const read = (name: string) => (existsSync(join(t.runDir, "v1", name)) ? readFileSync(join(t.runDir, "v1", name), "utf8") : "")
      // Before the restart a crash after the journal may have applied half of it; recovery repairs that.
      if (step === "journaled") expect(read("results.jsonl")).toContain('"m":1')
      // The restart: any call on the run directory replays the journal.
      await runMeasurement(config({ ...base, command: "echo METRIC m=9", onlySlots: [] }))
      expect(read("results.jsonl")).not.toContain('"m":1')
      expect(read("errors.jsonl")).toContain('"timeout"')
      expect(existsSync(join(t.runDir, ".journal")) ? readdirSync(join(t.runDir, ".journal")) : []).toEqual([])
    })
  }
})

describe("review round 10: path components, detached helpers", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const waitDead = async (pid: number): Promise<boolean> => {
    for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(20)
    return !alive(pid)
  }

  test("a run directory reached through a symlinked parent into the measured tree is refused before anything is written", async () => {
    const t = fresh()
    const link = join(t.dir, "link")
    symlinkSync(t.cwd, link)
    const runDir = join(link, "newrun") // does not exist yet; its parent resolves into the tree
    await expect(runMeasurement(config({ ...t, runDir, reps: 1 }))).rejects.toThrow("inside the measured tree")
    expect(readdirSync(t.cwd)).toEqual([])
  })

  test("a run directory named like '..ratchet' beside the tree is not inside it", async () => {
    const t = fresh()
    const runDir = join(t.dir, "..ratchet")
    mkdirSync(runDir)
    const res = await runMeasurement(config({ ...t, runDir, reps: 1 }))
    expect(res.results.v1?.length).toBe(1)
  })

  test("a fixture path with an apostrophe reaches the script as a positional argument", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "it's-")))
    try {
      const far = join(dir, "far")
      execFileSync("sh", ["-c", pidScriptCall("sh", far, "true")])
      expect(Number(readFileSync(far, "utf8").trim())).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const helperCases: [string, (far: string) => string][] = [
    ["environment marker", (far) => `(cd "$RATCHET_OUT" && setsid ${pidScriptCall("sh", far)} >/dev/null 2>&1 &)`],
    ["working directory only", (far) => `(cd "$RATCHET_OUT" && env -i setsid ${pidScriptCall("/bin/sh", far)} >/dev/null 2>&1 &)`],
  ]
  for (const [name, spawnHelper] of helperCases) {
    // Linux only: finding a helper outside the group needs /proc, and macOS has no setsid (README.md, Runner).
    test.skipIf(!hostHasProc || !hostHasSetsid)(`a daemonized helper with its cwd in RATCHET_OUT is stopped before the record goes (${name})`, async () => {
      const t = fresh()
      const far = join(t.dir, "far")
      const command = `${spawnHelper(far)}; sleep 0.3; echo METRIC m=1`
      let pid = 0
      try {
        const res = await runMeasurement(config({ ...t, command, reps: 1 }))
        pid = Number(readFileSync(far, "utf8").trim())
        expect(res.results.v1?.[0]?.metrics.m).toBe(1)
        expect(await waitDead(pid)).toBe(true)
        expect(existsSync(join(t.runDir, ".inflight")) ? readdirSync(join(t.runDir, ".inflight")) : []).toEqual([])
      } finally {
        if (pid) {
          try {
            process.kill(pid, "SIGKILL")
          } catch {
            // Already gone.
          }
        }
      }
    })
  }

  // Linux only: finding a marked helper outside the recorded group needs /proc (README.md, Runner).
  test.skipIf(!hostHasProc)("recovery stops a marked helper although the recorded group is long gone", async () => {
    const t = fresh()
    const attemptDir = join(t.runDir, "v1", "out", "seg", "0", "0")
    mkdirSync(attemptDir, { recursive: true })
    writeFileSync(join(attemptDir, "attempt.json"), JSON.stringify({ variant: "v1", cases: ["x"], traceCases: [], rep: 0 }))
    const gone = Bun.spawn(["true"])
    await gone.exited
    const helper = Bun.spawn(["sleep", "30"], { detached: true, cwd: attemptDir, env: { ...process.env, RATCHET_OUT: attemptDir }, stdout: "ignore", stderr: "ignore" })
    try {
      mkdirSync(join(t.runDir, ".inflight"), { recursive: true })
      const rec = { owner: { pid: 2_000_000_000 }, pid: gone.pid, startedAt: new Date().toISOString(), attemptDir, variant: "v1", cases: ["x"], rep: 0 }
      writeFileSync(join(t.runDir, ".inflight", "0.json"), JSON.stringify(rec))
      await settleInflight(t.runDir, 200)
      expect(await waitDead(helper.pid)).toBe(true)
      expect(readdirSync(join(t.runDir, ".inflight"))).toEqual([])
    } finally {
      helper.kill("SIGKILL")
    }
  })
})
