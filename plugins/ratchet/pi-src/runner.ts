/**
 * Runner (spec: Measurement contract, Rigor). Starts the approved command for each
 * (variant, case, rep) in a scheduled order, enforces timeouts and concurrency, captures stdout and
 * stderr, and writes `results.jsonl` and `errors.jsonl` for each variant. It has no pi imports.
 *
 * `buildSchedule` and `armsForRound` are pure. `runMeasurement` does the process and file work.
 * Row parsing and the METRIC reader come from the engine, so there is one definition of a row.
 */

import { type ChildProcess, spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  type ErrorRow,
  parseErrorRows,
  parseResultRows,
  type ResultRow,
  type RowIssue,
  rowFromMetricLines,
  type Slot,
  slotKey,
  withWallSeconds,
} from "./engine/rows.ts"

/** A variant and the directory where the command runs for it (the run worktree at that commit). */
export type Arm = { variant: string; cwd: string }

/** One execution: one rep of one case, or in batch mode one rep of every case. */
export type Unit = { variant: string; cwd: string; rep: number; cases: string[] }

export type ScheduleOptions = {
  arms: readonly Arm[]
  cases: readonly string[]
  reps: number
  interleave: boolean
  batch: boolean
}

/**
 * Arms of one round: the parent (best), the candidate, and the baseline when the round re-measures
 * it. The baseline arm is dropped when the parent is the baseline, so it is not run twice.
 */
export function armsForRound(opts: { parent: Arm; candidate: Arm; baseline?: Arm }): Arm[] {
  const arms = [opts.parent, opts.candidate]
  if (opts.baseline && opts.baseline.variant !== opts.parent.variant) arms.push(opts.baseline)
  return arms
}

/** Rep `r` runs the arms forward when `r mod 4` is 0 or 3 and reversed otherwise: ABBA, then BAAB. */
const runsForward = (rep: number): boolean => rep % 4 === 0 || rep % 4 === 3

/**
 * Execution order. Interleaved: for each case and rep the arms run in one balanced serial block, so
 * two arms give `A B B A B A A B`. Serial: one arm finishes all its slots before the next starts.
 * Batch mode has one execution per variant and rep, and the case list travels in a file.
 */
export function buildSchedule(opts: ScheduleOptions): Unit[] {
  const { arms, cases, reps, interleave, batch } = opts
  const units: Unit[] = []
  const caseGroups: string[][] = batch ? [[...cases]] : cases.map((c) => [c])
  const unit = (arm: Arm, rep: number, group: string[]): Unit => ({
    variant: arm.variant,
    cwd: arm.cwd,
    rep,
    cases: group,
  })
  if (interleave) {
    for (const group of caseGroups)
      for (let rep = 0; rep < reps; rep++) {
        const ordered = runsForward(rep) ? [...arms] : [...arms].reverse()
        for (const arm of ordered) units.push(unit(arm, rep, group))
      }
    return units
  }
  for (const arm of arms)
    for (const group of caseGroups) for (let rep = 0; rep < reps; rep++) units.push(unit(arm, rep, group))
  return units
}

export type RunnerConfig = {
  run: string
  /** Shell command, run with `sh -c` in each arm's `cwd`. */
  command: string
  /** Directory for this measurement's per-variant output. */
  runDir: string
  arms: readonly Arm[]
  cases: readonly string[]
  reps: number
  interleave: boolean
  batch: boolean
  timeoutMs: number
  concurrency: number
  /** Cases that get `RATCHET_TRACE=1`. */
  traceCases?: readonly string[]
  /** Extra environment for the command. The `RATCHET_*` variables win. */
  env?: Record<string, string>
  /** Run only these slots (a rerun of missing slots). In batch mode a slot selects its rep. */
  onlySlots?: readonly Slot[]
  /** Polled before each launch. When it returns true nothing new starts. */
  shouldStop?: () => boolean
  /** Aborting stops new launches and kills the processes this runner started. */
  signal?: AbortSignal
  /** Called after each execution finishes, with the unit that ran. */
  onExecution?: (unit: Unit) => void
}

export type MeasurementResult = {
  /** Scored rows by variant, in completion order. Every arm has an entry. */
  results: Record<string, ResultRow[]>
  /** Error rows by variant. A slot with only an error row is never scored. */
  errors: Record<string, ErrorRow[]>
  issues: RowIssue[]
  /** Executions started. */
  launched: number
  /** True when a stop request or an abort kept the runner from finishing the schedule. */
  stopped: boolean
}

const KILL_GRACE_MS = 1000
const MAX_CAPTURE_BYTES = 5_000_000

const safeSegment = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, "_")

/** Signal the process group of a child this runner started, never any other process. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // The group is already gone.
  }
}

type Exit = { code: number; timedOut: boolean; aborted: boolean; stdout: string; stderr: string }

function runProcess(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Exit> {
  return new Promise((resolveExit) => {
    const child = spawn("sh", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let aborted = false
    const collect = (chunk: Buffer, current: string): string =>
      current.length < MAX_CAPTURE_BYTES ? current + chunk.toString("utf8") : current
    child.stdout?.on("data", (c: Buffer) => {
      stdout = collect(c, stdout)
    })
    child.stderr?.on("data", (c: Buffer) => {
      stderr = collect(c, stderr)
    })
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const terminate = () => {
      signalGroup(child, "SIGTERM")
      killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS)
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      terminate()
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
    const finish = (code: number) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener("abort", onAbort)
      // Make sure no member of the group outlives the execution.
      signalGroup(child, "SIGKILL")
      resolveExit({ code, timedOut, aborted, stdout, stderr })
    }
    child.on("error", (e) => {
      stderr += String(e)
      finish(127)
    })
    child.on("close", (code) => finish(code ?? 1))
  })
}

type Outcome = { rows: ResultRow[]; errors: ErrorRow[]; issues: RowIssue[] }

/** Turn one finished execution into rows. Pure over its inputs apart from reading the output files. */
function collectOutcome(slots: Slot[], batch: boolean, outDir: string, exit: Exit, wallS: number): Outcome {
  const errors: ErrorRow[] = []
  const issues: RowIssue[] = []
  let rows: ResultRow[] = []
  const failAll = (cls: string, message?: string) => {
    for (const s of slots) errors.push({ case: s.case, rep: s.rep, class: cls, ...(message ? { message } : {}) })
  }
  if (exit.timedOut) {
    failAll("timeout", "execution exceeded its time limit")
    return { rows, errors, issues }
  }
  const resultsPath = join(outDir, "results.jsonl")
  const errorsPath = join(outDir, "errors.jsonl")
  const hasResultsFile = existsSync(resultsPath)
  if (hasResultsFile) {
    const parsed = parseResultRows(readFileSync(resultsPath, "utf8"), slots)
    rows = parsed.rows
    issues.push(...parsed.issues)
  } else if (!batch) {
    const slot = slots[0] as Slot
    const { row, issues: metricIssues } = rowFromMetricLines(`${exit.stdout}\n${exit.stderr}`, slot, exit.code)
    issues.push(...metricIssues)
    if (Object.keys(row.metrics).length > 0) rows = [row]
    else failAll(exit.code === 0 ? "no_metrics" : "exit_nonzero", `exit code ${exit.code}, no METRIC lines`)
  } else {
    failAll(exit.code === 0 ? "no_results" : "exit_nonzero", `exit code ${exit.code}, no results.jsonl`)
  }
  if (hasResultsFile || rows.length > 0 || existsSync(errorsPath)) {
    if (existsSync(errorsPath)) {
      const parsed = parseErrorRows(readFileSync(errorsPath, "utf8"), slots)
      errors.push(...parsed.rows)
      issues.push(...parsed.issues)
    }
    const covered = new Set([...rows, ...errors].map(slotKey))
    for (const s of slots) if (!covered.has(slotKey(s))) errors.push({ ...s, class: "missing_row" })
  }
  return { rows: rows.map((r) => withWallSeconds(r, wallS)), errors, issues }
}

/** Run a measurement: every scheduled unit, at most `concurrency` at a time. */
export async function runMeasurement(cfg: RunnerConfig): Promise<MeasurementResult> {
  const runDir = resolve(cfg.runDir)
  const only = cfg.onlySlots ? new Set(cfg.onlySlots.map(slotKey)) : undefined
  const onlyReps = cfg.onlySlots ? new Set(cfg.onlySlots.map((s) => s.rep)) : undefined
  const schedule = buildSchedule(cfg).filter((u) =>
    only && onlyReps ? (cfg.batch ? onlyReps.has(u.rep) : only.has(slotKey({ case: u.cases[0] as string, rep: u.rep }))) : true,
  )
  const trace = new Set(cfg.traceCases ?? [])
  const out: MeasurementResult = { results: {}, errors: {}, issues: [], launched: 0, stopped: false }
  for (const arm of cfg.arms) {
    out.results[arm.variant] = []
    out.errors[arm.variant] = []
    mkdirSync(join(runDir, arm.variant), { recursive: true })
  }

  const runUnit = async (unit: Unit): Promise<void> => {
    const outDir = join(runDir, unit.variant, "out", cfg.batch ? "_batch" : safeSegment(unit.cases[0] as string), String(unit.rep))
    mkdirSync(outDir, { recursive: true })
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...cfg.env,
      RATCHET_RUN: cfg.run,
      RATCHET_VARIANT: unit.variant,
      RATCHET_CASE: cfg.batch ? "*" : (unit.cases[0] as string),
      RATCHET_REP: String(unit.rep),
      RATCHET_OUT: outDir,
      RATCHET_TRACE: !cfg.batch && trace.has(unit.cases[0] as string) ? "1" : "0",
    }
    if (cfg.batch) {
      const file = join(outDir, "cases.txt")
      writeFileSync(file, `${unit.cases.join("\n")}\n`)
      env.RATCHET_CASES_FILE = file
    }
    const slots = unit.cases.map((c) => ({ case: c, rep: unit.rep }))
    const started = performance.now()
    const exit = await runProcess(cfg.command, unit.cwd, env, cfg.timeoutMs, cfg.signal)
    const wallS = (performance.now() - started) / 1000
    writeFileSync(join(outDir, "stdout.log"), exit.stdout)
    writeFileSync(join(outDir, "stderr.log"), exit.stderr)
    if (exit.aborted) {
      out.stopped = true
      return
    }
    const outcome = collectOutcome(slots, cfg.batch, outDir, exit, wallS)
    out.results[unit.variant]?.push(...outcome.rows)
    out.errors[unit.variant]?.push(...outcome.errors)
    out.issues.push(...outcome.issues)
    const dir = join(runDir, unit.variant)
    if (outcome.rows.length > 0)
      appendFileSync(join(dir, "results.jsonl"), outcome.rows.map((r) => `${JSON.stringify(r)}\n`).join(""))
    if (outcome.errors.length > 0)
      appendFileSync(join(dir, "errors.jsonl"), outcome.errors.map((r) => `${JSON.stringify(r)}\n`).join(""))
  }

  let next = 0
  const worker = async (): Promise<void> => {
    while (next < schedule.length) {
      if (cfg.signal?.aborted || cfg.shouldStop?.()) {
        out.stopped = true
        return
      }
      const unit = schedule[next++] as Unit
      out.launched++
      await runUnit(unit)
      cfg.onExecution?.(unit)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, cfg.concurrency) }, worker))
  return out
}
