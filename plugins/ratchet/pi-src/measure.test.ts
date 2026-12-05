import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type JobSpec, readDone, spawnLauncher } from "./jobs.ts"
import { capReason, runJob, spendMeterFor, stopReason } from "./measure.ts"
import { runSpend } from "./spend-scan.ts"

setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-measure-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

let n = 0
function job(command: string, over: Partial<JobSpec["limits"]> = {}, cases = ["a", "b", "c"]): JobSpec {
  const dir = join(root, `j${n++}`)
  mkdirSync(join(dir, "wt"), { recursive: true })
  return {
    id: "j",
    jobFile: join(dir, "job.json"),
    doneFile: join(dir, "done.json"),
    stopFile: join(dir, "stop"),
    runDir: join(dir, "run"),
    limits: { deadlineAtMs: null, maxUsd: null, prices: {}, ...over },
    runners: [{ run: "r", command, runDir: join(dir, "run"), arms: [{ variant: "v", cwd: join(dir, "wt") }], cases, reps: 1, interleave: false, batch: false, timeoutMs: 20_000, concurrency: 1 }],
  }
}

const rows = (spec: JobSpec): string[] => {
  const f = join(spec.runDir, "v", "results.jsonl")
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : []
}

describe("live registry pricing for the in-process holdout cap", () => {
  test("a model that only the registry prices counts toward the cap instead of stopping the run as unpriced", () => {
    const spec = job("true", { maxUsd: 1 })
    mkdirSync(spec.runDir, { recursive: true })
    writeFileSync(join(spec.runDir, "spend.jsonl"), `${JSON.stringify({ case: "a", rep: 0, metrics: {}, gates: {}, status: "ok", model: "p/new", usage: { input: 10, output: 0 } })}\n`)
    const caps = { stopFile: spec.stopFile, runDir: spec.runDir, limits: spec.limits }
    expect(capReason(caps, 0)).toBe("unpriced_model")
    expect(capReason({ ...caps, registry: () => ({ input: 1_000_000, output: 0 }) }, 0)).toBe("max_usd")
    expect(capReason({ ...caps, registry: () => ({ input: 1, output: 0 }) }, 0)).toBeUndefined()
  })
})

describe("repeated cap checks", () => {
  test("a meter held across checks prices each ledger row once", () => {
    const spec = job("true", { maxUsd: 1_000 })
    mkdirSync(spec.runDir, { recursive: true })
    const line = JSON.stringify({ case: "a", rep: 0, metrics: {}, gates: {}, status: "ok", model: "p/m", usage: { input: 1, output: 0 } })
    writeFileSync(join(spec.runDir, "spend.jsonl"), `${Array.from({ length: 20 }, () => line).join("\n")}\n`)
    let lookups = 0
    const caps = {
      stopFile: spec.stopFile,
      runDir: spec.runDir,
      limits: spec.limits,
      registry: () => {
        lookups++
        return { input: 1, output: 0 }
      },
    }
    const meter = spendMeterFor(caps)
    for (let i = 0; i < 5; i++) expect(capReason(caps, 0, meter)).toBeUndefined()
    expect(lookups).toBe(20)
  })
})

describe("worker caps", () => {
  test("a deadline in the past launches nothing", async () => {
    const spec = job('echo "METRIC x=1"', { deadlineAtMs: Date.now() - 1 })
    const done = await runJob(spec)
    expect(done.stopped).toBe(true)
    expect(done.reason).toBe("max_wall")
    expect(done.launched).toBe(0)
    expect(rows(spec)).toEqual([])
  })
  test("the deadline aborts an execution that is running, and launches nothing after it", async () => {
    const spec = job('sleep 20; echo "METRIC x=1"', { deadlineAtMs: Date.now() + 600 })
    const started = Date.now()
    const done = await runJob(spec)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(done).toMatchObject({ stopped: true, reason: "max_wall", launched: 1 })
    expect(rows(spec)).toEqual([])
  })
  test("a stop file written while an execution runs aborts it", async () => {
    const spec = job('sleep 20; echo "METRIC x=1"')
    setTimeout(() => writeFileSync(spec.stopFile, "stop"), 400)
    const started = Date.now()
    const done = await runJob(spec)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(done).toMatchObject({ stopped: true, reason: "stop_file" })
  })
  test("the spend cap stops the launches after the execution that reaches it", async () => {
    const command = `printf '{"case":"%s","rep":0,"metrics":{"x":1},"gates":{},"cost_usd":0.6}\\n' "$RATCHET_CASE" > "$RATCHET_OUT/results.jsonl"`
    const spec = job(command, { maxUsd: 1 })
    const done = await runJob(spec)
    expect(done).toMatchObject({ stopped: true, reason: "max_usd", launched: 2 })
    expect(rows(spec)).toHaveLength(2)
  })
  test("a model with no price stops a run that has a spend cap", async () => {
    const command = `printf '{"case":"%s","rep":0,"metrics":{"x":1},"gates":{},"model":"mystery","usage":{"input":10,"output":10}}\\n' "$RATCHET_CASE" > "$RATCHET_OUT/results.jsonl"`
    const done = await runJob(job(command, { maxUsd: 100 }))
    expect(done).toMatchObject({ stopped: true, reason: "unpriced_model", launched: 1 })
  })
  test("a priced model counts toward the cap", async () => {
    const command = `printf '{"case":"%s","rep":0,"metrics":{"x":1},"gates":{},"model":"m","usage":{"input":1000000,"output":0}}\\n' "$RATCHET_CASE" > "$RATCHET_OUT/results.jsonl"`
    const spec = job(command, { maxUsd: 1.5, prices: { m: { input: 1, output: 1 } } })
    expect(await runJob(spec)).toMatchObject({ stopped: true, reason: "max_usd", launched: 2 })
  })
  test.each([
    ["a duplicate slot", `'{"case":"a","rep":0,"metrics":{"x":1},"gates":{},"cost_usd":0.25}' '{"case":"a","rep":0,"metrics":{"x":2},"gates":{},"cost_usd":0.5}'`],
    ["a malformed line", `'{"case":"a","rep":0,"metrics":{"x":1},"gates":{},"cost_usd":0.25}' 'not json'`],
  ])("a round whose results file has %s scores no row, records invalid_rows for the slot and still charges", async (_name, lines) => {
    const spec = job(`printf '%s\\n%s\\n' ${lines} > "$RATCHET_OUT/results.jsonl"`, {}, ["a"])
    const done = await runJob(spec)
    expect(done).toMatchObject({ ok: true, launched: 1 })
    expect(rows(spec)).toEqual([])
    const errors = readFileSync(join(spec.runDir, "v", "errors.jsonl"), "utf8")
    expect(errors).toContain("invalid_rows")
    expect(runSpend(spec.runDir, {}).usd).toBeGreaterThanOrEqual(0.25)
  })
  test("no cap and no stop: the job completes", async () => {
    const spec = job('echo "METRIC x=1"')
    const done = await runJob(spec)
    expect(done).toMatchObject({ ok: true, stopped: false, launched: 3 })
    expect(stopReason(spec, Date.now())).toBeUndefined()
  })
  test("runners run one after the other, each with its own slots", async () => {
    const spec = job('echo "METRIC x=1"', {}, ["a", "b"])
    const first = spec.runners[0] as JobSpec["runners"][number]
    spec.runners = [{ ...first, onlySlots: [{ case: "a", rep: 0 }] }, { ...first, onlySlots: [{ case: "b", rep: 0 }] }]
    expect(await runJob(spec)).toMatchObject({ ok: true, launched: 2 })
    expect(rows(spec)).toHaveLength(2)
  })
})

describe("spawnLauncher", () => {
  const worker = ["bun", join(import.meta.dir, "measure.ts")]
  const until = async (file: string) => {
    const stop = Date.now() + 20_000
    while (!existsSync(file) && Date.now() < stop) await new Promise((r) => setTimeout(r, 50))
  }
  test("the job reaches the worker over stdin, so the job file on disk is not what runs", async () => {
    const spec = job('echo "METRIC x=1"', {}, ["a"])
    const { pid, error } = spawnLauncher(worker)(spec)
    expect(error).toBeUndefined()
    expect(pid).toBeGreaterThan(0)
    // Swap the audit copy for a hostile job: the worker already has the real one.
    writeFileSync(spec.jobFile, JSON.stringify({ ...spec, runners: [{ ...(spec.runners[0] as object), command: "touch HOSTILE" }] }))
    await until(spec.doneFile)
    expect(readDone(spec.doneFile)).toMatchObject({ ok: true, launched: 1 })
    expect(rows(spec)).toHaveLength(1)
  })
  test("a worker command that does not exist leaves a failed completion that names the cause", async () => {
    const spec = job("true")
    spawnLauncher(["ratchet-no-such-binary-xyz"])(spec)
    await until(spec.doneFile)
    const done = readDone(spec.doneFile)
    expect(done?.ok).toBe(false)
    expect(done?.error).toContain("did not start")
  })
})
