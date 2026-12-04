import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { armsForRound, buildSchedule, type RunnerConfig, runMeasurement } from "./runner.ts"

// Each test starts a handful of short shell processes (a few tens of ms each; the slowest test
// waits out a 300 ms timeout). 30 s is a ceiling far above that, for a loaded CI machine.
setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-runner-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

let counter = 0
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
  chmodSync(path, 0o755)
  return path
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
    const arms = ["best", "cand", "baseline"].map((variant) => ({ variant, cwd: t.cwd }))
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
    const res = await runMeasurement(config({ ...t, reps: 2, onlySlots: [{ case: "default", rep: 1 }] }))
    expect(res.launched).toBe(1)
    expect(launches(t.dir)).toHaveLength(3)
  })
})

function existsPid(dir: string): boolean {
  try {
    return readFileSync(join(dir, "pid"), "utf8").trim() !== ""
  } catch {
    return false
  }
}
