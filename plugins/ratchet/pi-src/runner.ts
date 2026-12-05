/**
 * Runner (spec: Measurement contract, Rigor). Starts the approved command for each
 * (variant, case, rep) in a scheduled order, enforces timeouts and concurrency, captures stdout and
 * stderr, and writes `results.jsonl` and `errors.jsonl` for each variant. It has no pi imports.
 *
 * `buildSchedule` and `armsForRound` are pure. `runMeasurement` does the process and file work.
 * Row parsing and the METRIC reader come from the engine, so there is one definition of a row.
 *
 * Every execution gets a fresh output directory, so a retry never reads what an earlier execution
 * left. The variant's `results.jsonl` and `errors.jsonl` hold one current outcome per slot: an
 * execution replaces the rows of the slots it ran.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { StringDecoder } from "node:string_decoder"
import {
  type ErrorRow,
  invalidatesResults,
  parseErrorRows,
  parseResultRows,
  type ResultRow,
  type RowIssue,
  rowFromMetricLines,
  type Slot,
  slotKey,
  withWallSeconds,
} from "./engine/rows.ts"
import { isInside } from "./paths.ts"
import { groupLiveMembers, pidsWithEnv, procAvailable, waitWorktreeIdle, worktreeHolders } from "./proc.ts"
import { stripGitLocalVars } from "./workspace.ts"

/**
 * A variant and the directory where the command runs for it. `commit` is the commit the command must
 * read there. An arm that names a commit needs `RunnerConfig.checkout`, which the runner calls before
 * every execution to put a clean checkout of that commit at `cwd`. Arms that share a `cwd` (compared
 * by real path) must each name a commit.
 */
export type Arm = { variant: string; cwd: string; commit?: string }

/** One execution: one rep of one case, or in batch mode one rep of every case. */
export type Unit = { variant: string; cwd: string; commit?: string; rep: number; cases: string[] }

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
    ...(arm.commit === undefined ? {} : { commit: arm.commit }),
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
  /** Directory for this measurement's per-variant output. Must lie outside every arm's tree: use `RunWorkspace.runDir` (`paths.ts`). */
  runDir: string
  arms: readonly Arm[]
  cases: readonly string[]
  reps: number
  interleave: boolean
  batch: boolean
  timeoutMs: number
  /** Executions side by side. Forced to 1 when `interleave` is set or arms share a `cwd`. */
  concurrency: number
  /** Cases that get `RATCHET_TRACE=1`. */
  traceCases?: readonly string[]
  /** Extra environment for the command. The `RATCHET_*` variables win. */
  env?: Record<string, string>
  /**
   * Run only these slots (a rerun of missing slots). In batch mode only their cases run. A slot with a
   * `variant` reruns for that variant only. A slot without one reruns for every variant that has no
   * scored row for it yet, so a retry never replaces a successful row of another arm.
   */
  onlySlots?: readonly (Slot & { variant?: string })[]
  /** Polled before each launch and while an execution runs. When it returns true the runner stops. */
  shouldStop?: () => boolean
  /** Aborting stops new launches and kills the processes this runner started. */
  signal?: AbortSignal
  /** Called after each execution finishes, with the unit that ran. */
  onExecution?: (unit: Unit) => void
  /**
   * Puts the arm's `cwd` at its `commit` and verifies the tree is clean and pinned. Called before
   * every execution. Required for any arm that names a commit.
   */
  checkout?: (arm: Required<Arm>) => void | Promise<void>
  /**
   * Called with the scored rows of every execution that ran, including one that was aborted or timed
   * out and so is not published. Spend is counted from these, so it survives a rerun that replaces rows.
   */
  onSpend?: (rows: ResultRow[]) => void
  /**
   * Write this measurement's rows, traces and logs under `<runDir>/.staging/<stage>` instead of the
   * variants' own files. A stopped or failed measurement then leaves the prior results untouched, and
   * a retry with the same `stage` resumes the staged slots. `promoteStage` makes the result current;
   * `dropStage` throws it away.
   */
  stage?: string
  /** Called once when the measurement ends, for example to return the worktree to its branch. */
  release?: () => void | Promise<void>
  /** Called at each step of a journaled row publication. A throw simulates a crash there (tests). */
  onPublishStep?: (step: PublishStep) => void
  /** Writes an in-flight record. Default: an atomic write. A throw simulates a full disk (tests). */
  writeRecord?: (file: string, text: string) => void
  /** How long a process outside the harness's group may take to end before the worktree is refused. Default 2000. */
  idleWaitMs?: number
  /** Whether a process group has a live member. Default: `/proc` or `kill(-pgid, 0)`. A test replaces it. */
  groupAlive?: (pgid: number) => boolean
  /** How long the harness's group may take to disappear after teardown before the execution is refused. Default 5000. */
  groupGoneMs?: number
}

/** Points of a journaled row publication where an interruption can be simulated (tests). */
export type PublishStep = "journaled" | "results-published" | "errors-published"

/** A trace found in the output of a case that must not have one (spec: Traces). */
export type TraceFinding = { variant: string; case: string; rep: number; path: string }

export type MeasurementResult = {
  /** Scored rows by variant, in completion order. Every arm has an entry. */
  results: Record<string, ResultRow[]>
  /** Error rows by variant. A slot with only an error row is never scored. */
  errors: Record<string, ErrorRow[]>
  issues: RowIssue[]
  /**
   * Traces in the output of cases that are not trace cases, including those found by earlier calls on
   * the same run directory and not since replaced. The gate rejects a variant with any.
   */
  traceViolations: TraceFinding[]
  /** Executions started. */
  launched: number
  /** Elapsed seconds of each launch, from start to the process group's end. Not the `wall_s` of any row. */
  launchSeconds: number[]
  /** True when a stop request or an abort kept the runner from finishing the schedule. */
  stopped: boolean
}

const KILL_GRACE_MS = 1000
/** How long output may keep arriving after the command has exited or been killed. */
const DRAIN_MS = 500
const STOP_POLL_MS = 200
const MAX_CAPTURE_BYTES = 5_000_000
const MAX_PARTIAL_LINE = 65_536

/** A directory name for a case id: readable, and distinct ids never share one. */
export const caseSegment = (id: string): string =>
  `${id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60)}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`

/** Signal the process group of a child this runner started, never any other process. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // The group is already gone.
  }
}

type Exit = {
  code: number
  timedOut: boolean
  aborted: boolean
  stdout: string
  stderr: string
  /** Every METRIC and GATE line, kept apart from the capped logs. */
  metricText: string
  /** True when a METRIC or GATE line was dropped for size, so the protocol output is incomplete. */
  protocolOverflow: boolean
  /** The durable record of the process group could not be written: the group was killed and the execution did not count. */
  recordError?: Error
}

const KEPT_LINE = /^\s*(?:METRIC|GATE)\s/

/** Captures a stream: a capped log, plus every complete METRIC/GATE line whatever the log cap. */
function captureStream() {
  const decoder = new StringDecoder("utf8")
  let log = ""
  let partial = ""
  let kept = ""
  let overflow = false
  /** True while the rest of an oversized line is being skipped, up to its newline. */
  let skipping = false
  const takeLine = (line: string) => {
    if (!KEPT_LINE.test(line)) return
    if (kept.length < MAX_CAPTURE_BYTES) kept += `${line}\n`
    else overflow = true
  }
  return {
    write(chunk: Buffer) {
      const text = decoder.write(chunk)
      if (log.length < MAX_CAPTURE_BYTES) log += text
      let rest = text
      if (skipping) {
        // The tail of an oversized line is not a line of its own, whatever it starts with.
        const nl = rest.indexOf("\n")
        if (nl < 0) return
        rest = rest.slice(nl + 1)
        skipping = false
      }
      const lines = (partial + rest).split("\n")
      partial = lines.pop() ?? ""
      for (const line of lines) takeLine(line)
      if (partial.length > MAX_PARTIAL_LINE) {
        if (KEPT_LINE.test(partial)) overflow = true
        partial = ""
        skipping = true
      }
    },
    end() {
      const rest = decoder.end()
      if (rest) partial += rest
      if (partial && !skipping) takeLine(partial)
      partial = ""
      return { log, kept, overflow }
    },
  }
}

function runProcess(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onSpawn?: (pid: number) => void,
): Promise<Exit> {
  return new Promise((resolveExit) => {
    const child = spawn("sh", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    const out = captureStream()
    const err = captureStream()
    child.stdout?.on("data", (c: Buffer) => out.write(c))
    child.stderr?.on("data", (c: Buffer) => err.write(c))
    let timedOut = false
    let aborted = false
    let exitCode: number | undefined
    let done = false
    let recordError: Error | undefined
    let terminating = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const startDrain = () => {
      drainTimer ??= setTimeout(() => finish(exitCode ?? 1), DRAIN_MS)
    }
    // Single-shot: one SIGTERM, one escalation to SIGKILL, then a bounded wait for the pipes.
    const terminate = () => {
      if (terminating || done) return
      terminating = true
      signalGroup(child, "SIGTERM")
      killTimer = setTimeout(() => {
        signalGroup(child, "SIGKILL")
        startDrain()
      }, KILL_GRACE_MS)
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
      if (done) return
      done = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (drainTimer) clearTimeout(drainTimer)
      signal?.removeEventListener("abort", onAbort)
      // Make sure no member of the group outlives the execution, and stop waiting on its pipes.
      signalGroup(child, "SIGKILL")
      child.stdout?.destroy()
      child.stderr?.destroy()
      const o = out.end()
      const e = err.end()
      resolveExit({
        code,
        timedOut,
        aborted,
        stdout: o.log,
        stderr: e.log,
        metricText: `${o.kept}${e.kept}`,
        protocolOverflow: o.overflow || e.overflow,
        ...(recordError ? { recordError } : {}),
      })
    }
    child.on("error", (e) => {
      err.write(Buffer.from(String(e)))
      finish(127)
    })
    // `exit` fires when the shell ends, `close` when its pipes close. A descendant that keeps a pipe
    // open must not keep the measurement pending, so output is only awaited for `DRAIN_MS` after `exit`.
    child.on("exit", (code) => {
      exitCode = code ?? 1
      // The shell finished within its deadline; only the bounded drain below may still delay the result.
      clearTimeout(timer)
      startDrain()
    })
    child.on("close", (code) => finish(code ?? exitCode ?? 1))
    // The durable record of the process group is written last and synchronously, so no await separates the
    // spawn from it, and every teardown above is installed first. When the write fails the group is killed
    // at once and the execution fails: a harness that nobody recorded must not run on.
    if (child.pid !== undefined) {
      try {
        onSpawn?.(child.pid)
      } catch (e) {
        recordError = e instanceof Error ? e : new Error(String(e))
        finish(1)
      }
    }
  })
}

type Outcome = {
  rows: ResultRow[]
  errors: ErrorRow[]
  issues: RowIssue[]
  /** Valid cost-bearing rows of an execution that is not scored (a timeout): charged, never published. */
  chargeOnly?: ResultRow[]
}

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
    // A harness that wrote its result and then hung still spent the money: charge those rows, keep the slot timed out.
    const written = join(outDir, "results.jsonl")
    let chargeOnly: ResultRow[] = []
    if (existsSync(written)) {
      try {
        chargeOnly = parseResultRows(readFileSync(written, "utf8"), slots).rows
      } catch {
        // An unreadable file has no cost to charge.
      }
    }
    return { rows, errors, issues, chargeOnly }
  }
  const resultsPath = join(outDir, "results.jsonl")
  const errorsPath = join(outDir, "errors.jsonl")
  const hasResultsFile = existsSync(resultsPath)
  const hasErrorsFile = existsSync(errorsPath)
  if (!hasResultsFile && !hasErrorsFile) {
    // No canonical file: the METRIC lines are the harness's only report.
    if (exit.protocolOverflow) {
      failAll("protocol_overflow", "METRIC or GATE output exceeded its capture limit; refusing to score partial output")
    } else if (batch) {
      failAll(exit.code === 0 ? "no_results" : "exit_nonzero", `exit code ${exit.code}, no results.jsonl`)
    } else {
      const slot = slots[0] as Slot
      const { row, issues: metricIssues } = rowFromMetricLines(exit.metricText, slot, exit.code)
      issues.push(...metricIssues)
      // A silent command that succeeded is scored on the runner's own `wall_s` and `exit_ok`.
      if (Object.keys(row.metrics).length > 0 || (exit.code === 0 && metricIssues.length === 0)) rows = [row]
      else failAll(exit.code === 0 ? "no_metrics" : "exit_nonzero", `exit code ${exit.code}, no METRIC lines`)
    }
    return { rows: rows.map((r) => withWallSeconds(r, wallS)), errors, issues }
  }
  // Canonical files win over METRIC lines: an explicit error is never scored from partial output.
  let chargeOnly: ResultRow[] | undefined
  if (hasResultsFile) {
    const parsed = parseResultRows(readFileSync(resultsPath, "utf8"), slots)
    rows = parsed.rows
    issues.push(...parsed.issues)
    // A results file with a duplicate or malformed line cannot say which row is the real one: score none of it, but charge what it reports.
    if (invalidatesResults(parsed.issues)) {
      chargeOnly = rows
      rows = []
    }
  }
  if (hasErrorsFile) {
    const parsed = parseErrorRows(readFileSync(errorsPath, "utf8"), slots)
    errors.push(...parsed.rows)
    issues.push(...parsed.issues)
  }
  const covered = new Set([...rows, ...errors].map(slotKey))
  const uncovered = chargeOnly
    ? { class: "invalid_rows", message: `results.jsonl had invalid lines (${[...new Set(issues.map((i) => i.code))].join(", ")}); none of its rows were scored` }
    : { class: "missing_row" }
  for (const s of slots) if (!covered.has(slotKey(s))) errors.push({ ...s, ...uncovered })
  return { rows: rows.map((r) => withWallSeconds(r, wallS)), errors, issues, ...(chargeOnly ? { chargeOnly } : {}) }
}

/** Replace the rows of `slots` in a JSONL file with `fresh`, keeping every other line. Atomic. */
function publishRows(file: string, slots: ReadonlySet<string>, fresh: readonly object[]): void {
  const kept: string[] = []
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim() === "") continue
      try {
        const row = JSON.parse(line) as { case?: unknown; rep?: unknown }
        if (typeof row.case === "string" && typeof row.rep === "number" && slots.has(slotKey(row as Slot))) continue
      } catch {
        // Keep a line this runner did not write.
      }
      kept.push(line)
    }
  }
  for (const row of fresh) kept.push(JSON.stringify(row))
  const tmp = `${file}.tmp`
  writeFileSync(tmp, kept.length > 0 ? `${kept.join("\n")}\n` : "")
  renameSync(tmp, file)
}

const ATTEMPTS_FILE = ".attempts"

/**
 * The next attempt id of the run: a counter in `<run>/.attempts`, replaced atomically on every draw.
 * Ids are unique across every stage and the live tree of one run, so promoting one stage can never
 * collide with, or delete, the artifacts of another attempt.
 */
function nextAttemptId(runRoot: string): number {
  const file = join(runRoot, ATTEMPTS_FILE)
  let last = -1
  try {
    const n = Number.parseInt(readFileSync(file, "utf8"), 10)
    if (Number.isSafeInteger(n) && n >= 0) last = n
  } catch {
    // No counter yet: the first id is 0.
  }
  const id = last + 1
  mkdirSync(runRoot, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, String(id))
  renameSync(tmp, file)
  return id
}

/**
 * A fresh, empty output directory for one execution, named by a run-wide attempt id. `outRel` is the
 * directory of the slot under a variant; an id that is already used there, live or in any stage (a
 * run that predates the counter), is skipped.
 */
function freshOutDir(runRoot: string, base: string, outRel: string): string {
  const parent = join(base, outRel)
  mkdirSync(parent, { recursive: true })
  for (;;) {
    const id = String(nextAttemptId(runRoot))
    const places = [join(runRoot, outRel, id), ...subdirs(join(runRoot, ".staging")).map((s) => join(runRoot, ".staging", s, outRel, id))]
    if (places.some((p) => existsSync(p))) continue
    const dir = join(parent, id)
    try {
      mkdirSync(dir)
      return dir
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
    }
  }
}

/** The real path of a directory, so a symlink alias of a checkout counts as the same checkout. */
const canonical = (dir: string): string => {
  try {
    return realpathSync(dir)
  } catch {
    return resolve(dir)
  }
}

/** The real path of the Git worktree root that holds `dir`; `dir` itself when it is not in a worktree. */
function worktreeRoot(dir: string): string {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: stripGitLocalVars(process.env),
    }).trim()
    return canonical(top)
  } catch {
    return canonical(dir)
  }
}

/** The first existing component of `path` that is a symlink located inside `tree`, or undefined. */
function symlinkInside(tree: string, path: string): string | undefined {
  const full = resolve(path)
  const parts = full.split(sep).filter((p) => p !== "")
  let cur: string = sep
  for (const part of parts) {
    cur = join(cur, part)
    let link = false
    try {
      link = lstatSync(cur).isSymbolicLink()
    } catch {
      return undefined
    }
    if (link && isInside(tree, dirname(cur))) return cur
  }
  return undefined
}

/**
 * A named commit needs a checkout function, and arms that share a real `cwd` read one checkout, so each
 * needs a commit. Returns whether a checkout is shared.
 */
function checkArms(cfg: RunnerConfig): boolean {
  // Durable data inside a measured tree is deleted by the harness's own `git clean` and staged by its `git add`.
  // The tree is the Git worktree root, not the command's cwd: a cwd in a subdirectory still checks out the root.
  for (const arm of cfg.arms) {
    const tree = worktreeRoot(arm.cwd)
    if (isInside(arm.cwd, cfg.runDir) || isInside(tree, cfg.runDir))
      throw new Error(`run directory ${cfg.runDir} is inside the measured tree ${tree} of ${arm.variant}; keep run data outside every worktree (see paths.ts: runDir)`)
    // A symlink that lives in the tree is removed by a checkout even when it points outside: refuse any such component.
    const link = symlinkInside(tree, cfg.runDir)
    if (link !== undefined)
      throw new Error(`run directory ${cfg.runDir} passes through the symlink ${link} inside the measured tree ${tree} of ${arm.variant}; use a real path outside every worktree`)
  }
  for (const arm of cfg.arms)
    if (arm.commit !== undefined && !cfg.checkout)
      throw new Error(`arm ${arm.variant} names commit ${arm.commit}; a checkout function is required to pin it`)
  // Arms are grouped by Git worktree root: arms in sibling subdirectories read, and check out, one tree.
  const byCwd = new Map<string, Arm[]>()
  for (const arm of cfg.arms) {
    const root = worktreeRoot(arm.cwd)
    byCwd.set(root, [...(byCwd.get(root) ?? []), arm])
  }
  let shared = false
  for (const [cwd, group] of byCwd) {
    if (group.length < 2) continue
    shared = true
    if (group.some((a) => a.commit === undefined))
      throw new Error(`arms ${group.map((a) => a.variant).join(", ")} share ${cwd}; each needs a commit`)
  }
  return shared
}

/** Slots with a scored row in the variant's `results.jsonl`. */
function scoredSlots(runDir: string, variant: string): Set<string> {
  const file = join(runDir, variant, "results.jsonl")
  const keys = new Set<string>()
  if (!existsSync(file)) return keys
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const row = JSON.parse(line) as { case?: unknown; rep?: unknown }
      if (typeof row.case === "string" && typeof row.rep === "number") keys.add(slotKey(row as Slot))
    } catch {
      // Not a row this runner wrote.
    }
  }
  return keys
}

/** Trace findings recorded by earlier calls, by variant. */
export function loadTraceFindings(runDir: string, variants: readonly string[]): TraceFinding[] {
  const found: TraceFinding[] = []
  for (const variant of variants) {
    const file = join(runDir, variant, "traces.jsonl")
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, "utf8").split("\n")) {
      try {
        const f = JSON.parse(line) as TraceFinding
        if (typeof f.case !== "string" || typeof f.rep !== "number" || typeof f.path !== "string") continue
        // A stored path is relative to the variant's directory, so it stays valid when a staged measurement is promoted.
        const path = isAbsolute(f.path) ? f.path : join(runDir, variant, f.path)
        if (existsSync(path)) found.push({ ...f, variant, path })
      } catch {
        // Skip a line that is not a finding.
      }
    }
  }
  return found
}

const STAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function stageDir(runDir: string, stage: string): string {
  if (!STAGE_NAME.test(stage) || stage.includes("..")) throw new Error(`stage ${JSON.stringify(stage)} is not a safe name`)
  return join(resolve(runDir), ".staging", stage)
}

/** Slots of each variant that a staged measurement scheduled, kept in `manifest.json` beside the variants. */
type Manifest = { variants: Record<string, { case: string; rep: number }[]> }

const MANIFEST = "manifest.json"

function readManifest(staged: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(staged, MANIFEST), "utf8")) as Manifest
  } catch {
    return undefined
  }
}

/** Record what this call scheduled, joined with what earlier calls of the same stage scheduled. */
function writeManifest(staged: string, schedule: readonly Unit[]): void {
  const merged = new Map<string, Map<string, { case: string; rep: number }>>()
  for (const [variant, slots] of Object.entries(readManifest(staged)?.variants ?? {}))
    merged.set(variant, new Map(slots.map((s) => [slotKey(s), s])))
  for (const u of schedule) {
    const slots = merged.get(u.variant) ?? new Map()
    for (const c of u.cases) slots.set(slotKey({ case: c, rep: u.rep }), { case: c, rep: u.rep })
    merged.set(u.variant, slots)
  }
  const manifest: Manifest = { variants: Object.fromEntries([...merged].map(([v, slots]) => [v, [...slots.values()]])) }
  const tmp = join(staged, `${MANIFEST}.tmp`)
  mkdirSync(staged, { recursive: true })
  writeFileSync(tmp, JSON.stringify(manifest))
  renameSync(tmp, join(staged, MANIFEST))
}

/** Slot keys that have a row, scored or error, in a staged variant. */
function stagedSlots(dir: string): Set<string> {
  const keys = new Set<string>()
  for (const name of ["results.jsonl", "errors.jsonl"]) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, "utf8").split("\n")) {
      try {
        const row = JSON.parse(line) as { case?: unknown; rep?: unknown }
        if (typeof row.case === "string" && typeof row.rep === "number") keys.add(slotKey(row as Slot))
      } catch {
        // Not a row this runner wrote.
      }
    }
  }
  return keys
}

const commitFile = (runDir: string, stage: string): string => join(resolve(runDir), ".commits", `${stage}.json`)
const oldDir = (runDir: string, stage: string): string => join(resolve(runDir), ".commits", `${stage}.old`)

type CommitRecord = { variants: string[]; slots?: Record<string, { case: string; rep: number }[]> }

/** Rows of `file` that belong to `slots`. */
function rowsOf(file: string, slots: ReadonlySet<string>): object[] {
  if (!existsSync(file)) return []
  const rows: object[] = []
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const row = JSON.parse(line) as { case?: unknown; rep?: unknown }
      if (typeof row.case === "string" && typeof row.rep === "number" && slots.has(slotKey(row as Slot))) rows.push(row)
    } catch {
      // Not a row this runner wrote.
    }
  }
  return rows
}

const subdirs = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []

/** Live trace findings of `slots` whose trace file still exists and that `fresh` does not already record. */
function survivingFindings(file: string, variantDir: string, slots: ReadonlySet<string>, fresh: readonly object[]): object[] {
  const recorded = new Set(fresh.map((r) => resolve(variantDir, String((r as { path?: unknown }).path ?? ""))))
  return rowsOf(file, slots).filter((r) => {
    const path = resolve(variantDir, String((r as { path?: unknown }).path ?? ""))
    return existsSync(path) && !recorded.has(path)
  })
}

/**
 * Merge one staged variant into the live one, slot by slot. Each staged attempt directory
 * (`out/<case>/<rep>/<n>`) moves live with one rename, then the rows of the staged slots replace the
 * live rows of the same slots, one atomic file replacement per rows file. Nothing else in the live
 * variant is touched, so slots the stage did not measure keep their rows and artifacts. Repeating it
 * after an interruption gives the same result: a moved attempt is gone from the stage, and the rows
 * merge reads the stage's rows again.
 */
function mergeVariant(staged: string, live: string, old: string, scheduled: ReadonlySet<string>): void {
  if (!existsSync(live)) {
    mkdirSync(dirname(live), { recursive: true })
    renameSync(staged, live)
    return
  }
  const out = join(staged, "out")
  for (const seg of subdirs(out))
    for (const rep of subdirs(join(out, seg)))
      for (const attempt of subdirs(join(out, seg, rep))) {
        const from = join(out, seg, rep, attempt)
        const target = join(live, "out", seg, rep, attempt)
        mkdirSync(dirname(target), { recursive: true })
        if (existsSync(target)) {
          // An attempt number that the live variant already uses: set it aside rather than delete it in place.
          const aside = join(old, "out", seg, rep, attempt)
          mkdirSync(dirname(aside), { recursive: true })
          rmSync(aside, { recursive: true, force: true })
          renameSync(target, aside)
        }
        renameSync(from, target)
      }
  // A slot without a staged row is not replaced: an empty staged variant must never erase live rows.
  const have = stagedSlots(staged)
  const slots = new Set([...scheduled].filter((k) => have.has(k)))
  for (const name of ["results.jsonl", "errors.jsonl", "traces.jsonl"]) {
    const from = join(staged, name)
    const to = join(live, name)
    if (!existsSync(from) && !existsSync(to)) continue
    const fresh = rowsOf(from, slots)
    // A live finding whose trace file still exists is never dropped by a retry that did not see it.
    if (name === "traces.jsonl") fresh.push(...survivingFindings(to, live, slots, fresh))
    publishRows(to, slots, fresh)
  }
}

/**
 * Finish the promotion of a stage whose commit record exists. It is safe to repeat. A staged variant
 * merges into the live one slot by slot (`mergeVariant`); live slots the stage did not measure are
 * never replaced, and an interrupted call never deletes live rows that were not replaced.
 */
function applyCommit(runDir: string, stage: string, onStep?: (step: PromotionStep) => void): void {
  let record: CommitRecord
  try {
    record = JSON.parse(readFileSync(commitFile(runDir, stage), "utf8")) as CommitRecord
  } catch {
    return
  }
  const staged = stageDir(runDir, stage)
  const old = oldDir(runDir, stage)
  // A record from before slots were journaled falls back to the stage's manifest.
  const scheduled = record.slots ?? readManifest(staged)?.variants ?? {}
  for (const variant of record.variants) {
    if (!STAGE_NAME.test(variant) || variant.includes("..")) continue
    const from = join(staged, variant)
    if (!existsSync(from)) continue
    const slots = new Set((scheduled[variant] ?? []).map(slotKey))
    mergeVariant(from, join(resolve(runDir), variant), join(old, variant), slots)
  }
  onStep?.("merged")
  // The merge is complete. Move the stage out of the replay path with one rename before deleting it: a
  // recursive delete that stops half way would leave a stage that replay reads as covering a slot whose
  // rows are already gone, and replay would then erase the live score of that slot.
  if (existsSync(staged)) renameSync(staged, trashPath(runDir, stage))
  onStep?.("staged-renamed")
  rmSync(old, { recursive: true, force: true })
  onStep?.("old-removed")
  removeTrash(runDir)
  onStep?.("trash-removed")
  rmSync(commitFile(runDir, stage), { force: true })
}

/** Points of a promotion where an interruption can be simulated (tests). */
export type PromotionStep = "merged" | "staged-renamed" | "old-removed" | "trash-removed"

const TRASH_MARK = ".trash-"
const trashDir = (runDir: string): string => join(resolve(runDir), ".commits")

/** A fresh name outside the replay path for a stage that is being deleted. */
const trashPath = (runDir: string, stage: string): string => {
  mkdirSync(trashDir(runDir), { recursive: true })
  return join(trashDir(runDir), `${stage}${TRASH_MARK}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}

/** Delete every stage that was moved out of the replay path. Safe to repeat. */
function removeTrash(runDir: string): void {
  const dir = trashDir(runDir)
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) if (name.includes(TRASH_MARK)) rmSync(join(dir, name), { recursive: true, force: true })
}

/** Complete every promotion that an earlier process started and did not finish. */
export function recoverPromotions(runDir: string): void {
  replayJournals(runDir)
  const dir = join(resolve(runDir), ".commits")
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir))
    if (name.endsWith(".json")) {
      const stage = name.slice(0, -".json".length)
      if (STAGE_NAME.test(stage)) applyCommit(runDir, stage)
    }
  removeTrash(runDir)
}

/**
 * Make a staged measurement current. Every variant it measured must hold a row for every slot it
 * scheduled, else it throws and nothing changes. The commit record is written once, atomically; from
 * then on the promotion completes even if this process dies (`recoverPromotions`). Only the staged slots
 * merge into the live variant, each with atomic renames; every other slot and variant is never touched. Call it only for a measurement that was accepted.
 */
export function promoteStage(runDir: string, stage: string, onStep?: (step: PromotionStep) => void): void {
  recoverPromotions(runDir)
  const staged = stageDir(runDir, stage)
  if (!existsSync(staged)) return
  const manifest = readManifest(staged)
  if (!manifest) throw new Error(`stage ${stage} has no manifest: it was not written by runMeasurement; refusing to promote`)
  const variants = Object.keys(manifest.variants)
  for (const variant of variants) {
    if (!STAGE_NAME.test(variant) || variant.includes("..")) throw new Error(`stage ${stage} names the unsafe variant ${JSON.stringify(variant)}`)
    const have = stagedSlots(join(staged, variant))
    const lacking = (manifest.variants[variant] ?? []).filter((s) => !have.has(slotKey(s)))
    if (lacking.length > 0) throw new Error(`stage ${stage} is incomplete: ${variant} lacks ${lacking.length} scheduled slot(s); finish the measurement or drop the stage`)
  }
  const file = commitFile(runDir, stage)
  mkdirSync(join(resolve(runDir), ".commits"), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify({ variants, slots: manifest.variants } satisfies CommitRecord))
  renameSync(tmp, file)
  applyCommit(runDir, stage, onStep)
}

/** Throw away a staged measurement. The variants' own results stay as they were. */
export function dropStage(runDir: string, stage: string): void {
  recoverPromotions(runDir)
  const staged = stageDir(runDir, stage)
  // Rename first, so an interrupted delete never leaves a half-deleted stage that a retry would resume.
  if (existsSync(staged)) renameSync(staged, trashPath(runDir, stage))
  removeTrash(runDir)
}

/** Write a file with one rename, so a reader or a crash sees the old content or the new, never part. */
function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

const JOURNAL = ".journal"

type Journal = { dir: string; slots: string[]; files: { name: string; rows: object[] }[] }

function applyJournal(journal: Journal, onStep?: (step: PublishStep) => void): void {
  // A stage that was dropped since: replaying would recreate its directory.
  if (!existsSync(journal.dir)) return
  const slots = new Set(journal.slots)
  for (const f of journal.files) {
    publishRows(join(journal.dir, f.name), slots, f.rows)
    onStep?.(f.name === "results.jsonl" ? "results-published" : "errors-published")
  }
}

/**
 * Replace the rows of some slots in `results.jsonl` and `errors.jsonl` as one unit. Two renames are two
 * crash points, and a crash between them would leave a slot with neither its old score nor its new
 * error row. The intended content of both files is journaled with one atomic write first, and a restart
 * replays the journal (`replayJournals`), so after recovery both updates are in place, or neither is.
 */
function publishJournaled(
  runRoot: string,
  id: string,
  dir: string,
  slots: ReadonlySet<string>,
  files: { name: string; rows: object[] }[],
  onStep?: (step: PublishStep) => void,
): void {
  const journal: Journal = { dir, slots: [...slots], files }
  const file = join(runRoot, JOURNAL, `${id}.json`)
  writeAtomic(file, JSON.stringify(journal))
  onStep?.("journaled")
  applyJournal(journal, onStep)
  rmSync(file, { force: true })
}

/** Finish every journaled publication that an earlier process started. Safe to repeat. */
export function replayJournals(runDir: string): void {
  const dir = join(resolve(runDir), JOURNAL)
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue
    const file = join(dir, name)
    let journal: Journal | undefined
    try {
      journal = JSON.parse(readFileSync(file, "utf8")) as Journal
    } catch {
      journal = undefined
    }
    if (journal !== undefined && typeof journal.dir === "string" && Array.isArray(journal.slots) && Array.isArray(journal.files)) applyJournal(journal)
    rmSync(file, { force: true })
  }
}

const INFLIGHT = ".inflight"
const ATTEMPT_META = "attempt.json"
const REAP_CONFIRM_MS = 5000
const POLL_MS = 25
/** How long a process that left the harness's group may take to end before the worktree is refused. */
const IDLE_WAIT_MS = 2000

/** What an attempt directory records before its harness starts: which slots it measures and which may trace. */
type AttemptMeta = { variant: string; cases: string[]; traceCases: string[]; rep: number }

/** The harness process group of one execution, recorded before it is spawned and removed after its teardown. */
type Inflight = {
  /** The runner that started it. */
  owner: { pid: number; start?: string }
  /** Process group id (the group leader's pid); null until the spawn returns. */
  pid: number | null
  /** Start time of the leader as the OS reports it, to tell a reused pid from the original. */
  start?: string
  startedAt: string
  attemptDir: string
  variant: string
  cases: string[]
  traceCases: string[]
  rep: number
}

/** Inflight record paths owned by this process: another runner's settle pass must not kill them. */
const ownedRecords = new Set<string>()

/** The OS start time of a process (Linux `/proc`), or undefined where that is unavailable. */
function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat
      .slice(stat.lastIndexOf(")") + 2)
      .split(" ")[19]
  } catch {
    return undefined
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Whether any live member of the process group exists. A defunct member (exited, not yet reaped) does not
 * count, so a group of zombies is gone. Without `/proc` a defunct member cannot be told from a live one,
 * so any member counts.
 */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
  const live = groupLiveMembers(pgid)
  return live === undefined || live.length > 0
}

/** The recorded group is still the original one: its leader is gone, or has the recorded start time. */
function groupIsRecorded(rec: Inflight): boolean {
  if (rec.pid === null) return false
  const leader = processStart(rec.pid)
  return rec.start === undefined || leader === undefined || leader === rec.start
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function waitGone(pgid: number, ms: number, alive: (pgid: number) => boolean = groupAlive): Promise<boolean> {
  for (let waited = 0; ; waited += POLL_MS) {
    if (!alive(pgid)) return true
    if (waited >= ms) return false
    await sleep(POLL_MS)
  }
}

/** SIGTERM the recorded group, SIGKILL it after the grace period, and wait until it is confirmed gone. */
async function reapGroup(rec: Inflight, graceMs: number): Promise<boolean> {
  if (rec.pid === null || !groupAlive(rec.pid)) return true
  // Without /proc a numeric group id proves nothing about identity (pid reuse): do not signal an ambiguous group.
  if (!procAvailable())
    throw new Error(`process group ${rec.pid} is alive, but this host has no /proc to prove it is the recorded harness; not signalling it, and refusing to touch the worktree until it is resolved`)
  if (!groupIsRecorded(rec)) return true
  try {
    process.kill(-rec.pid, "SIGTERM")
  } catch {
    // Gone between the check and the signal.
  }
  if (await waitGone(rec.pid, graceMs)) return true
  try {
    process.kill(-rec.pid, "SIGKILL")
  } catch {
    // Gone between the check and the signal.
  }
  return waitGone(rec.pid, REAP_CONFIRM_MS)
}

/**
 * A record with no process group: the runner died, or could not write the group, between the spawn and the
 * record. Fail closed. Every process of the attempt carries `RATCHET_OUT=<attempt dir>` in its environment, so
 * on Linux those processes are found and killed whatever their group or session; if none is left the record is
 * resolved. Without `/proc` nothing can prove the harness is gone, so the worktree stays refused until the
 * record is removed by hand.
 */
async function resolveUnrecorded(rec: Inflight, file: string, graceMs: number): Promise<void> {
  if (!procAvailable())
    throw new Error(`in-flight record ${file} names no process group and this host has no /proc to find the harness; refusing to touch the worktree until it is resolved (remove the record once no harness of ${rec.attemptDir} runs)`)
  await reapMarked(rec, file, graceMs)
}

/**
 * Processes of this user that belong to the attempt whatever their group or session: those whose environment
 * holds `RATCHET_OUT=<attempt dir>`, and those with their working directory or an open file under the attempt
 * directory (a helper that cleared its environment). Empty without `/proc`.
 */
const attemptProcesses = (attemptDir: string): number[] => [
  ...new Set([...pidsWithEnv(`RATCHET_OUT=${attemptDir}`), ...worktreeHolders(attemptDir).map((h) => h.pid)]),
]

/**
 * Kill every process of the attempt that is still alive (SIGTERM, SIGKILL after the grace period) and wait
 * until none is left; throw when one survives. A harness may have left its process group (`setsid`, a
 * daemonizing helper) and keep writing to `RATCHET_OUT` after the group is gone, so this runs after a normal
 * teardown and in recovery, also when the group was recorded. A no-op without `/proc`.
 */
async function reapMarked(rec: Inflight, file: string, graceMs: number): Promise<void> {
  if (!procAvailable()) return
  const remaining = (): number[] => attemptProcesses(rec.attemptDir)
  const gone = async (ms: number): Promise<boolean> => {
    for (let waited = 0; ; waited += POLL_MS) {
      if (remaining().length === 0) return true
      if (waited >= ms) return false
      await sleep(POLL_MS)
    }
  }
  const signalAll = (signal: NodeJS.Signals) => {
    for (const pid of remaining()) {
      try {
        process.kill(pid, signal)
      } catch {
        // Gone between the scan and the signal.
      }
    }
  }
  if (remaining().length === 0) return
  signalAll("SIGTERM")
  if (await gone(graceMs)) return
  signalAll("SIGKILL")
  if (await gone(REAP_CONFIRM_MS)) return
  throw new Error(`harness processes ${remaining().join(", ")} of the in-flight execution ${file} are still alive; its record is kept, and nothing is published or restored until they are gone`)
}

/** Record `finding` in the variant's `traces.jsonl` unless that trace is already recorded. */
function addFinding(variantDir: string, finding: TraceFinding): void {
  const file = join(variantDir, "traces.jsonl")
  const slot = new Set([slotKey(finding)])
  const path = relative(variantDir, finding.path)
  const have = rowsOf(file, slot)
  if (have.some((r) => String((r as { path?: unknown }).path) === path || resolve(variantDir, String((r as { path?: unknown }).path)) === finding.path)) return
  publishRows(file, slot, [...have, { ...finding, path }])
}

/** The variant directory above `<variant>/out/<segment>/<rep>/<attempt>`. */
const variantOfAttempt = (attemptDir: string): string => dirname(dirname(dirname(dirname(attemptDir))))

/** Record the traces of an attempt directory that must not have one. Returns how many were new. */
function scanAttempt(attemptDir: string, fallback?: AttemptMeta): void {
  const path = ["trace.json", "trace"].map((n) => join(attemptDir, n)).find((p) => existsSync(p))
  if (path === undefined) return
  let meta: AttemptMeta
  try {
    meta = JSON.parse(readFileSync(join(attemptDir, ATTEMPT_META), "utf8")) as AttemptMeta
  } catch {
    // The harness removed or damaged the record: the in-flight record holds the same facts.
    if (fallback === undefined) return
    meta = fallback
  }
  if (!Array.isArray(meta.cases) || typeof meta.rep !== "number") return
  const allowed = new Set(meta.traceCases ?? [])
  for (const c of meta.cases)
    if (!allowed.has(c)) addFinding(variantOfAttempt(attemptDir), { variant: meta.variant, case: c, rep: meta.rep, path })
}

/** Scan every retained attempt directory, live and staged, for traces that nothing has indexed. */
function scanRetained(runRoot: string): void {
  const roots = [runRoot, ...subdirs(join(runRoot, ".staging")).map((s) => join(runRoot, ".staging", s))]
  for (const root of roots)
    for (const variant of subdirs(root).filter((v) => !v.startsWith(".")))
      for (const seg of subdirs(join(root, variant, "out")))
        for (const rep of subdirs(join(root, variant, "out", seg)))
          for (const attempt of subdirs(join(root, variant, "out", seg, rep))) scanAttempt(join(root, variant, "out", seg, rep, attempt))
}

/**
 * Make sure no harness from an earlier runner is still running, then judge what it left. For every
 * in-flight record: if its process group is alive it is killed (SIGTERM, SIGKILL after the grace
 * period) and awaited until confirmed gone; if that fails this throws, and the caller must not touch
 * the worktree. The record's attempt directory is then scanned for prohibited traces. Records that
 * this process owns, because their execution is still running here, are left alone.
 */
export async function settleInflight(runDir: string, graceMs = KILL_GRACE_MS): Promise<void> {
  const dir = join(resolve(runDir), INFLIGHT)
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue
    const file = join(dir, name)
    if (ownedRecords.has(file)) continue
    let rec: Inflight
    try {
      rec = JSON.parse(readFileSync(file, "utf8")) as Inflight
    } catch {
      throw new Error(`in-flight record ${file} is unreadable; refusing to touch the worktree until it is resolved`)
    }
    const other = rec.owner.pid !== process.pid && pidAlive(rec.owner.pid) && (rec.owner.start === undefined || processStart(rec.owner.pid) === rec.owner.start)
    if (other) throw new Error(`in-flight execution ${name} belongs to the running process ${rec.owner.pid}; refusing to touch the worktree`)
    if (rec.pid === null) await resolveUnrecorded(rec, file, graceMs)
    else if (!(await reapGroup(rec, graceMs)))
      throw new Error(`the harness process group ${rec.pid} from an earlier run is still alive; refusing to touch the worktree`)
    // A recorded group that is gone does not prove the attempt is: a detached helper may still write to RATCHET_OUT.
    if (rec.pid !== null) await reapMarked(rec, file, graceMs)
    scanAttempt(rec.attemptDir, { variant: rec.variant, cases: rec.cases, traceCases: rec.traceCases ?? [], rep: rec.rep })
    rmSync(file, { force: true })
  }
}

/** Executions that read one pinned worktree run one at a time, from checkout until the process is gone. */
const worktreeLocks = new Map<string, Promise<void>>()

async function lockWorktree(key: string): Promise<() => void> {
  const before = worktreeLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((r) => {
    release = r
  })
  const tail = before.then(() => mine)
  worktreeLocks.set(key, tail)
  await before
  return () => {
    release()
    if (worktreeLocks.get(key) === tail) worktreeLocks.delete(key)
  }
}

/** Run a measurement: every scheduled unit, at most `concurrency` at a time. */
export async function runMeasurement(cfg: RunnerConfig): Promise<MeasurementResult> {
  // Validate before anything is written: recovery writes into the run directory.
  const sharedCheckout = checkArms(cfg)
  // A promotion that an earlier process left half done finishes before any stage or live state is read or created.
  recoverPromotions(cfg.runDir)
  const runRoot = resolve(cfg.runDir)
  // A harness that an earlier, crashed runner left running is stopped, and every retained attempt
  // directory is scanned for held-out traces, before any state is read or any worktree is touched.
  await settleInflight(runRoot)
  scanRetained(runRoot)
  const runDir = cfg.stage === undefined ? resolve(cfg.runDir) : stageDir(cfg.runDir, cfg.stage)
  const scored = new Map<string, Set<string>>()
  const scoredFor = (variant: string): Set<string> => {
    const known = scored.get(variant) ?? scoredSlots(runDir, variant)
    scored.set(variant, known)
    return known
  }
  const wanted = (variant: string, slot: Slot): boolean =>
    (cfg.onlySlots ?? []).some(
      (o) =>
        slotKey(o) === slotKey(slot) &&
        (o.variant === undefined ? !scoredFor(variant).has(slotKey(slot)) : o.variant === variant),
    )
  const schedule = buildSchedule(cfg).flatMap((u): Unit[] => {
    if (!cfg.onlySlots) return [u]
    const cases = u.cases.filter((c) => wanted(u.variant, { case: c, rep: u.rep }))
    return cases.length > 0 ? [{ ...u, cases }] : []
  })
  const trace = new Set(cfg.traceCases ?? [])
  const out: MeasurementResult = {
    results: {},
    errors: {},
    issues: [],
    traceViolations: [],
    launched: 0,
    launchSeconds: [],
    stopped: false,
  }
  // A staged measurement holds only the variants it measures: an empty staged directory for an arm that
  // `onlySlots` skipped would replace that arm's live rows at promotion.
  const measured = new Set(schedule.map((u) => u.variant))
  for (const arm of cfg.arms) {
    out.results[arm.variant] = []
    out.errors[arm.variant] = []
    if (cfg.stage === undefined || measured.has(arm.variant)) mkdirSync(join(runDir, arm.variant), { recursive: true })
  }
  if (cfg.stage !== undefined) writeManifest(runDir, schedule)
  // A staged retry is judged with the findings that survive in the live tree too: a clean retry must not
  // hide a held-out trace that is still on disk. Findings are keyed by their trace file.
  const liveRoot = resolve(cfg.runDir)
  const variantNames = cfg.arms.map((a) => a.variant)
  const seenTraces = new Set<string>()
  out.traceViolations = [...loadTraceFindings(runDir, variantNames), ...(cfg.stage === undefined ? [] : loadTraceFindings(liveRoot, variantNames))].filter(
    (f) => !seenTraces.has(f.path) && seenTraces.add(f.path),
  )

  // One controller stops everything: the caller's abort, or a stop request seen by any worker.
  /** Process groups that a teardown could not end: the worktree is left as it is. */
  const liveGroups: number[] = []
  const ctl = new AbortController()
  const onCallerAbort = () => ctl.abort()
  if (cfg.signal?.aborted) ctl.abort()
  else cfg.signal?.addEventListener("abort", onCallerAbort, { once: true })
  const stopNow = () => {
    out.stopped = true
    ctl.abort()
  }

  const runLocked = async (unit: Unit): Promise<void> => {
    const outRel = join(unit.variant, "out", cfg.batch ? "_batch" : caseSegment(unit.cases[0] as string), String(unit.rep))
    const outDir = freshOutDir(resolve(cfg.runDir), runDir, outRel)
    const slots = unit.cases.map((c) => ({ case: c, rep: unit.rep }))
    // Persisted before anything runs: after a crash the directory says which slots it measured.
    writeAtomic(
      join(outDir, ATTEMPT_META),
      JSON.stringify({ variant: unit.variant, cases: unit.cases, traceCases: unit.cases.filter((c) => trace.has(c)), rep: unit.rep } satisfies AttemptMeta),
    )
    // The harness never inherits variables that would send git to another repository.
    const env = stripGitLocalVars({
      ...process.env,
      ...cfg.env,
      RATCHET_RUN: cfg.run,
      RATCHET_VARIANT: unit.variant,
      RATCHET_CASE: cfg.batch ? "*" : (unit.cases[0] as string),
      RATCHET_REP: String(unit.rep),
      RATCHET_OUT: outDir,
      RATCHET_TRACE: !cfg.batch && trace.has(unit.cases[0] as string) ? "1" : "0",
    }) as Record<string, string>
    // `RATCHET_OUT` lies under the main `.git`: without a ceiling, git run from there finds the main checkout's HEAD.
    env.GIT_CEILING_DIRECTORIES = [env.GIT_CEILING_DIRECTORIES, dirname(realpathSync(cfg.runDir))].filter(Boolean).join(":")
    if (cfg.batch) {
      const file = join(outDir, "cases.txt")
      writeFileSync(file, `${unit.cases.join("\n")}\n`)
      env.RATCHET_CASES_FILE = file
    }
    let outcome: Outcome = { rows: [], errors: [], issues: [] }
    let checkoutFailed = false
    // A stop that arrived while the unit waited must not even check out.
    if (ctl.signal.aborted || cfg.shouldStop?.()) {
      stopNow()
      return
    }
    if (cfg.checkout && unit.commit !== undefined) {
      // Never check out under a harness an earlier runner left running.
      await settleInflight(runRoot)
      // A descendant that left the process group may still hold the worktree: refuse until none does.
      await waitWorktreeIdle(worktreeRoot(unit.cwd), cfg.idleWaitMs ?? IDLE_WAIT_MS)
      // Every execution gets a freshly restored and verified tree: nothing a previous one left is read.
      try {
        await cfg.checkout({ variant: unit.variant, cwd: unit.cwd, commit: unit.commit })
      } catch (e) {
        checkoutFailed = true
        outcome = {
          rows: [],
          errors: slots.map((s) => ({ ...s, class: "checkout_failed", message: String((e as Error).message ?? e) })),
          issues: [],
        }
      }
    }
    // A stop that arrived while the checkout was awaited must not start the harness.
    if (!checkoutFailed && (ctl.signal.aborted || cfg.shouldStop?.())) {
      stopNow()
      return
    }
    const found: TraceFinding[] = []
    const slotKeys = new Set(slots.map(slotKey))
    /** Findings of these slots: new ones, and earlier ones whose trace is still on disk. */
    const recordTraces = (): TraceFinding[] => {
      const kept = out.traceViolations.filter(
        (t) => t.variant === unit.variant && slotKeys.has(slotKey(t)) && existsSync(t.path) && !found.some((f) => f.path === t.path),
      )
      const all = [...kept, ...found]
      out.traceViolations = [
        ...out.traceViolations.filter((t) => !(t.variant === unit.variant && slotKeys.has(slotKey(t)))),
        ...all,
      ]
      const variantDir = join(runDir, unit.variant)
      // A finding that lives in the live tree stays recorded there; the promotion keeps it while its file exists.
      const liveVariant = join(liveRoot, unit.variant)
      const own = cfg.stage === undefined ? all : all.filter((f) => !isInside(liveVariant, f.path))
      publishRows(join(variantDir, "traces.jsonl"), slotKeys, own.map((f) => ({ ...f, path: relative(variantDir, f.path) })))
      return all
    }
    if (!checkoutFailed) {
      out.launched++
      const started = performance.now()
      const recPath = join(runRoot, INFLIGHT, `${basename(outDir)}.json`)
      const rec: Inflight = {
        owner: { pid: process.pid, start: processStart(process.pid) },
        pid: null,
        startedAt: new Date().toISOString(),
        attemptDir: outDir,
        variant: unit.variant,
        cases: unit.cases,
        traceCases: unit.cases.filter((c) => trace.has(c)),
        rep: unit.rep,
      }
      const writeRecord = cfg.writeRecord ?? writeAtomic
      writeRecord(recPath, JSON.stringify(rec))
      ownedRecords.add(recPath)
      let leader: number | undefined
      let exit: Exit
      try {
        exit = await runProcess(cfg.command, unit.cwd, env, cfg.timeoutMs, ctl.signal, (pid) => {
          leader = pid
          writeRecord(recPath, JSON.stringify({ ...rec, pid, start: processStart(pid) } satisfies Inflight))
        })
        // The record goes only once the group is confirmed gone (no live member; defunct ones hold nothing).
        if (leader !== undefined && !(await waitGone(leader, cfg.groupGoneMs ?? REAP_CONFIRM_MS, cfg.groupAlive))) {
          // Keep the record, and refuse to publish, check out or restore the branch while a harness process lives.
          liveGroups.push(leader)
          throw new Error(`the harness process group ${leader} still has live members after teardown; its in-flight record is kept, and nothing is published or restored until it is gone`)
        }
        // A helper that left the group (setsid, a daemon) must be gone too before anything is published.
        try {
          await reapMarked(rec, recPath, KILL_GRACE_MS)
        } catch (e) {
          liveGroups.push(leader ?? 0)
          throw e
        }
        rmSync(recPath, { force: true })
        if (exit.recordError) throw new Error(`the harness process group could not be recorded (${exit.recordError.message}); it was stopped and the execution did not count`)
      } finally {
        ownedRecords.delete(recPath)
      }
      const wallS = (performance.now() - started) / 1000
      out.launchSeconds.push(wallS)
      writeFileSync(join(outDir, "stdout.log"), exit.stdout)
      writeFileSync(join(outDir, "stderr.log"), exit.stderr)
      outcome = collectOutcome(slots, cfg.batch, outDir, exit, wallS)
      // Whatever the execution reported cost money, even when its rows are not kept.
      const charged = [...outcome.rows, ...(outcome.chargeOnly ?? [])]
      if (charged.length > 0) cfg.onSpend?.(charged)
      // A trace in a case that must not have one counts even when the execution was cut short.
      for (const c of unit.cases) {
        if (trace.has(c)) continue
        const path = ["trace.json", "trace"].map((n) => join(outDir, n)).find((p) => existsSync(p))
        if (path) found.push({ variant: unit.variant, case: c, rep: unit.rep, path })
      }
      if (exit.aborted) {
        if (found.length > 0) recordTraces()
        out.stopped = true
        return
      }
    }
    const done = outcome
    const replace = <T extends Slot>(list: T[] | undefined, fresh: T[]): T[] => [
      ...(list ?? []).filter((r) => !slotKeys.has(slotKey(r))),
      ...fresh,
    ]
    out.results[unit.variant] = replace(out.results[unit.variant], done.rows)
    out.errors[unit.variant] = replace(out.errors[unit.variant], done.errors)
    out.issues.push(...done.issues)
    const dir = join(runDir, unit.variant)
    recordTraces()
    publishJournaled(
      runRoot,
      basename(outDir),
      dir,
      slotKeys,
      [
        { name: "results.jsonl", rows: done.rows },
        { name: "errors.jsonl", rows: done.errors },
      ],
      cfg.onPublishStep,
    )
  }

  let next = 0
  const worker = async (): Promise<void> => {
    while (next < schedule.length) {
      if (ctl.signal.aborted || cfg.shouldStop?.()) {
        stopNow()
        return
      }
      const unit = schedule[next++] as Unit
      await runLocked(unit)
      cfg.onExecution?.(unit)
    }
  }
  const poll = cfg.shouldStop
    ? setInterval(() => {
        if (cfg.shouldStop?.()) stopNow()
      }, STOP_POLL_MS)
    : undefined
  // Interleaving is a balanced serial block, and shared checkouts cannot be read at once.
  // A pinned worktree is read by one execution at a time, from checkout until the process is gone.
  const pinned = cfg.arms.some((a) => a.commit !== undefined)
  const width = cfg.interleave || sharedCheckout || pinned ? 1 : Math.max(1, cfg.concurrency)
  // The lease on each pinned worktree lasts until the workspace is released, so another measurement never
  // checks out or starts its harness while this one restores the branch. Keys are taken in sorted order.
  const leaseKeys = [...new Set(cfg.arms.filter((a) => a.commit !== undefined).map((a) => worktreeRoot(a.cwd)))].sort()
  const leases: (() => void)[] = []
  try {
    for (const key of leaseKeys) leases.push(await lockWorktree(key))
    // A stop that arrived while this call waited for the lease.
    if (cfg.shouldStop?.() || ctl.signal.aborted) stopNow()
    // A failing worker aborts its siblings, and every worker is awaited before the workspace is released.
    const workers = Array.from({ length: width }, () =>
      worker().catch((e) => {
        ctl.abort()
        throw e
      }),
    )
    const settled = await Promise.allSettled(workers)
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected")
    if (failed) throw failed.reason
  } finally {
    if (poll) clearInterval(poll)
    cfg.signal?.removeEventListener("abort", onCallerAbort)
    try {
      // Restoring the branch rewrites the tree too: the same refusal applies. A group that is still live blocks it.
      if (liveGroups.length === 0) {
        for (const key of leaseKeys) await waitWorktreeIdle(key, cfg.idleWaitMs ?? IDLE_WAIT_MS)
        await cfg.release?.()
      }
    } finally {
      for (const unlock of leases.reverse()) unlock()
    }
  }
  return out
}
