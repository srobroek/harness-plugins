/**
 * Run controller: the operations behind the `ratchet_*` tools, free of pi imports. Every operation reads
 * `state.json` first and writes it before it returns, so a reload between two calls loses nothing. The
 * measurements run in detached workers (see `jobs.ts`); `poll` gates a finished one and returns the status
 * line that wakes the session.
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { inboxChannel, type InboxRun } from "./approvals-inbox.ts"
import { type ApprovalChannel, buildPacket, type DialogContext, packetMarkdown, piDialogChannel, requestApproval, type SetupPacket } from "./approvals.ts"
import { ensureArm, removeArms } from "./arms.ts"
import { type ConfigResult, type RunConfig, validateConfig } from "./config.ts"
import { resolveBudget } from "./engine/budget.ts"
import { buildPolicyInput, comparisonFor, type GateSettings, guardUses, missingForRows, targetDeltas } from "./engine/gate-input.ts"
import { type Decision, decideRatchet } from "./engine/policy-ratchet.ts"
import { buildReportMd, buildStatusMd, type ReportInput, type ResultSummary, type RoundRecord, type TargetDelta } from "./engine/report.ts"
import { type RigorKnobs, remeasuresBaselineInRound, resolveRigor } from "./engine/rigor.ts"
import type { ResultRow, Slot } from "./engine/rows.ts"
import { type ModelPrice, totalSpend } from "./engine/spend.ts"
import { makeSplit } from "./engine/split.ts"
import { confidenceInterval, hasInterval } from "./engine/stats.ts"
import { activeElapsedMs, evaluateStop, type StopState } from "./engine/stop.ts"
import { isAlive, type JobSpec, type Launcher, readDone } from "./jobs.ts"
import { runPilot } from "./pilot.ts"
import { configPath, newState, type Pending, type PendingKind, type RunState, readState, reportPath, stateDir, statePath, statusPath, writeJsonAtomic, writeState, writeTextAtomic } from "./state.ts"
import { changedFiles, checkChangePaths, commitAttempt, createRunWorkspace, frozenHashChanges, hashFrozenPaths, type RunWorkspace, resetToBest, saveAttemptRef } from "./workspace.ts"

export type Deps = {
  now: () => number
  launch: Launcher
  registry?: (model: string) => ModelPrice | undefined
  useWt?: boolean
  /** Parent directory of new run worktrees. Default: a sibling of the repository. */
  worktreeRoot?: string
  /** Runs `plannotator`. Set, the Inbox asks for approval first and the pi dialog is its fallback. */
  inbox?: InboxRun
}

export type Outcome = { ok: boolean; text: string; details?: Record<string, unknown> }

const fail = (text: string): Outcome => ({ ok: false, text })
const ok = (text: string, details?: Record<string, unknown>): Outcome => ({ ok: true, text, details })

const MAX_RESUME_RERUNS = 2
const DIFF_LIMIT = 20_000

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

/** Rows of a results file; the latest row of a slot wins, so a rerun can replace a slot. */
function readRows(file: string, dedupe = true): ResultRow[] {
  if (!existsSync(file)) return []
  const rows: ResultRow[] = []
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue
    try {
      rows.push(JSON.parse(line) as ResultRow)
    } catch {
      // A partial last line from a killed worker is ignored.
    }
  }
  if (!dedupe) return rows
  const bySlot = new Map<string, ResultRow>()
  for (const r of rows) bySlot.set(`${r.case}\u0000${r.rep}`, r)
  return [...bySlot.values()]
}

const expected = (cases: readonly string[], reps: number, fromRep = 0): Slot[] =>
  cases.flatMap((c) => Array.from({ length: reps - fromRep }, (_, i) => ({ case: c, rep: fromRep + i })))

export class Run {
  constructor(
    readonly worktree: string,
    readonly run: string,
    readonly deps: Deps,
  ) {}

  // ------------------------------------------------------------------ access

  static open(worktree: string, run: string, deps: Deps): Run | undefined {
    return existsSync(statePath(worktree, run)) ? new Run(worktree, run, deps) : undefined
  }

  get dir(): string {
    return stateDir(this.worktree, this.run)
  }
  state(): RunState {
    const s = readState(statePath(this.worktree, this.run))
    if (!s) throw new Error(`no state for run ${this.run}`)
    return s
  }
  save(s: RunState): void {
    writeState(statePath(this.worktree, this.run), s)
  }
  config(): RunConfig {
    return JSON.parse(readFileSync(configPath(this.worktree, this.run), "utf8")) as RunConfig
  }
  ws(s: RunState): RunWorkspace {
    return { repo: s.repo, path: s.worktree, run: s.run, branch: s.branch }
  }
  knobs(c: RunConfig): RigorKnobs {
    const r = resolveRigor(c.preset, c.overrides, { metrics: c.metrics, caseCount: c.cases.length, hasFinalCases: c.finalCases.length > 0, concurrency: c.concurrency })
    if (!r.ok) throw new Error(r.errors.join("; "))
    return r.knobs
  }
  frozenPatterns(c: RunConfig): string[] {
    return [...c.frozenPaths, `.ratchet/${c.run}/config.json`]
  }
  private rows(variant: string, dedupe = true): ResultRow[] {
    return readRows(join(this.dir, variant, "results.jsonl"), dedupe)
  }
  private book(c: RunConfig) {
    return { overrides: c.prices, registry: this.deps.registry }
  }

  // ------------------------------------------------------------------ init

  static init(raw: unknown, repoCwd: string, deps: Deps): { ok: true; run: Run; config: RunConfig } | { ok: false; errors: string[] } {
    const parsed: ConfigResult = validateConfig(raw)
    if (!parsed.ok) return parsed
    const config = parsed.config
    const repo = git(repoCwd, ["rev-parse", "--show-toplevel"])
    const ws = createRunWorkspace({
      repo,
      run: config.run,
      base: "HEAD",
      useWt: deps.useWt,
      worktreePath: deps.worktreeRoot ? join(deps.worktreeRoot, config.run) : undefined,
    })
    const state = newState({ run: config.run, repo, worktree: ws.path, branch: ws.branch, baselineSha: git(ws.path, ["rev-parse", "HEAD"]), nowMs: deps.now() })
    mkdirSync(stateDir(ws.path, config.run), { recursive: true })
    writeJsonAtomic(configPath(ws.path, config.run), config)
    writeState(statePath(ws.path, config.run), state)
    const run = new Run(ws.path, config.run, deps)
    run.writeStatus()
    return { ok: true, run, config }
  }

  // ------------------------------------------------------------------ pilot

  async pilot(signal?: AbortSignal): Promise<Outcome> {
    const s = this.state()
    const c = this.config()
    if (s.phase === "finished") return fail("the run is finished")
    if (s.pending) return fail("a measurement is running; wait for its gate message")
    const result = await runPilot({ config: c, cwd: s.worktree, runDir: join(this.dir, "pilot"), registry: this.deps.registry, signal })
    if (!result.ok) return fail(`Pilot failed:\n- ${result.errors.join("\n- ")}`)
    s.pilot = { baselineMeans: result.baselineMeans, table: result.table, at: this.deps.now() }
    if (s.phase === "init") s.phase = "piloted"
    this.save(s)
    const lines = result.table.map((r) =>
      r.ok
        ? `${r.preset}: ${r.kind === "mde" ? "MDE" : "minimum effect"} ${Object.entries(r.threshold).map(([k, v]) => `${k} ${v === null ? "n/a" : Number(v.toPrecision(3))}`).join(", ")}; round ${Math.round(r.roundSeconds)}s ${r.roundUsd.toFixed(4)} USD; run ${Math.round(r.runSeconds)}s ${r.runUsd.toFixed(4)} USD`
        : `${r.preset}: refused, ${r.refusal}`,
    )
    return ok(`Pilot done. Baseline means: ${JSON.stringify(result.baselineMeans)}\n${lines.join("\n")}\nCall ratchet_approve next.`, { table: result.table, baselineMeans: result.baselineMeans })
  }

  // ------------------------------------------------------------------ approval

  private packet(s: RunState, c: RunConfig, k: RigorKnobs, split: RunState["split"], budgets: Record<string, number>): { packet: SetupPacket; frozen: ReturnType<typeof hashFrozenPaths> } {
    const frozen = hashFrozenPaths(s.worktree, this.frozenPatterns(c))
    const table = Array.isArray(s.pilot?.table) ? (s.pilot.table as never[]) : null
    const packet = buildPacket({
      config: c,
      knobs: k,
      split,
      pilot: s.pilot && table ? { table, baselineMeans: s.pilot.baselineMeans } : null,
      budgets,
      frozenFiles: frozen.files,
    })
    return { packet, frozen }
  }

  /** The Inbox when a runner is set, with the pi dialog as its fallback; the dialog alone otherwise. */
  private approvalChannel(ctx: DialogContext, setup: string): ApprovalChannel {
    const dialog = piDialogChannel(ctx, setup)
    const run = this.deps.inbox
    return run ? inboxChannel({ run, fallback: dialog, thread: `Ratchet: ${this.config().run}` }) : dialog
  }

  async approve(ctx: DialogContext, channels?: ApprovalChannel[]): Promise<Outcome> {
    const s = this.state()
    const c = this.config()
    if (s.phase === "finished") return fail("the run is finished")
    if (!s.pilot) return fail("run ratchet_pilot first: the setup packet shows its table")
    if (s.pending) return fail("a measurement is running; wait for its gate message")
    const k = this.knobs(c)
    const budgets: Record<string, number> = {}
    for (const m of c.metrics)
      if (m.role === "guard" && m.budget) {
        const r = resolveBudget(m.budget, s.pilot.baselineMeans[m.name] ?? Number.NaN)
        if (!r.ok) return fail(`guard ${m.name}: ${r.reason}`)
        budgets[m.name] = r.limit
      }
    const split = s.split ?? (k.split.enabled ? makeSplit(c.cases, c.strata, k.split.testFraction) : null)
    const { packet, frozen } = this.packet(s, c, k, split, budgets)
    const setup = join(this.dir, "setup.md")
    const result = await requestApproval({
      ctx,
      packet,
      frozen,
      stored: s.approval?.key ?? null,
      channels: channels ?? [this.approvalChannel(ctx, setup)],
    })
    if (result.status === "no_ui") return fail("There is no UI to approve the setup and the approval is not current. Approve in an interactive or RPC session.")
    if (result.status === "abort") return fail("The user aborted the setup. Do not start the run; ask what to change.")
    if (result.status === "revise") return fail(`The user asked for changes: ${result.feedback || "(no feedback)"}. Revise the config and call ratchet_approve again.`)
    const reapproval = s.phase === "running" || s.phase === "approved"
    s.approval = { key: result.key, atMs: this.deps.now() }
    s.frozen = frozen
    s.budgets = budgets
    s.split = split
    if (!reapproval) s.phase = "approved"
    if (result.status === "current" && reapproval) {
      this.save(s)
      return ok("The approval is current. Nothing to do.")
    }
    writeFileSync(setup, packetMarkdown(packet, result.key))
    this.save(s)
    if (!s.baseline.measured || reapproval) return this.startBaseline(reapproval)
    return ok("Approved.")
  }

  /** Measure the baseline at the approved rigor. After a re-approval it also re-measures the best. */
  private startBaseline(reapproval: boolean): Outcome {
    const s = this.state()
    const c = this.config()
    const k = this.knobs(c)
    const ws = this.ws(s)
    const arms: Pending["arms"] = [{ role: "baseline", variant: "baseline", sha: s.baseline.sha }]
    if (reapproval) {
      // Measurements under the old contract do not compare with new ones: archive them first.
      const stamp = this.deps.now()
      for (const v of ["baseline", ...(s.best.variant !== "baseline" ? [s.best.variant] : [])]) {
        const d = join(this.dir, v)
        if (existsSync(d)) writeFileSync(join(this.dir, `${v}.archived-${stamp}.txt`), `Measured under an earlier approval. Files: ${readdirSync(d).join(", ")}\n`)
        rmSync(join(d, "results.jsonl"), { force: true })
        rmSync(join(d, "errors.jsonl"), { force: true })
      }
      if (s.best.variant !== "baseline") arms.push({ role: "parent", variant: s.best.variant, sha: s.best.sha })
      s.baseline.measured = false
    }
    void ws
    this.launch(s, c, k, { kind: "baseline", n: 0, arms, reps: k.reps, reruns: 0, interleave: false })
    return ok(`Approved. Measuring the baseline (${k.reps} reps over ${c.cases.length} case${c.cases.length === 1 ? "" : "s"}). The session wakes with the baseline result.`)
  }

  // ------------------------------------------------------------------ jobs

  private cwdFor(s: RunState, arm: Pending["arms"][number]): string {
    return arm.role === "candidate" || arm.sha === git(s.worktree, ["rev-parse", "HEAD"]) ? s.worktree : ensureArm(this.ws(s), arm.sha)
  }

  private launch(
    s: RunState,
    c: RunConfig,
    k: RigorKnobs,
    job: { kind: PendingKind; n: number; arms: Pending["arms"]; reps: number; reruns: number; interleave: boolean; onlySlots?: Slot[]; rerunKind?: "resume" | "double_reps" },
  ): void {
    const id = `${job.kind}-${job.n}-${job.reruns}-${this.deps.now()}`
    const dir = join(this.dir, "jobs")
    mkdirSync(dir, { recursive: true })
    const train = s.split?.train ?? c.cases
    const spec: JobSpec = {
      id,
      jobFile: join(dir, `${id}.job.json`),
      doneFile: join(dir, `${id}.done.json`),
      stopFile: join(dir, `${id}.stop`),
      runner: {
        run: c.run,
        command: c.command,
        runDir: this.dir,
        arms: job.arms.map((a) => ({ variant: a.variant, cwd: this.cwdFor(s, a) })),
        cases: c.cases,
        reps: job.reps,
        interleave: job.interleave,
        batch: c.batch,
        timeoutMs: c.timeoutMs,
        concurrency: k.concurrency,
        traceCases: train,
        onlySlots: job.onlySlots,
      },
    }
    const { pid } = this.deps.launch(spec)
    s.pending = {
      id,
      kind: job.kind,
      variant: job.arms.find((a) => a.role === "candidate")?.variant ?? "baseline",
      n: job.n,
      jobFile: spec.jobFile,
      doneFile: spec.doneFile,
      stopFile: spec.stopFile,
      startedAtMs: this.deps.now(),
      reruns: job.reruns,
      rerunKind: job.rerunKind,
      arms: job.arms,
      expectedReps: job.reps,
      pid,
    }
    this.save(s)
  }

  // ------------------------------------------------------------------ rounds

  private stopState(s: RunState, _c: RunConfig): StopState {
    const elapsed = activeElapsedMs({ startedAtMs: s.startedAtMs, nowMs: this.deps.now(), pausedMs: s.pausedMs, pausedSinceMs: s.pausedSinceMs })
    return {
      mode: "ratchet",
      revertsInRow: s.revertsInRow,
      roundsWithoutNewMember: 0,
      roundsAttempted: s.rounds.length,
      elapsedMs: elapsed,
      spentUsd: s.spend.usd,
      unpricedModels: s.spend.unpricedModels,
    }
  }

  attempt(input: { summary: string; reason: string }): Outcome {
    const s = this.state()
    const c = this.config()
    const k = this.knobs(c)
    if (s.phase !== "running") return fail(s.phase === "approved" ? "the baseline is still being measured; wait for its gate message" : `the run is ${s.phase}; ratchet_attempt needs an approved run`)
    if (s.pending) return fail("a measurement is running; wait for its gate message")
    if (s.pausedSinceMs !== null) return fail("the run is paused; /ratchet resume continues it")
    const stop = evaluateStop(this.stopState(s, c), c.stop)
    if (stop.stop || s.stopped.length > 0) return fail(`A stop rule fired: ${[...s.stopped, ...stop.fired].map((f) => f.rule).join(", ")}. Call ratchet_finish.`)
    if (s.finishRequested) return fail("finish was requested; call ratchet_finish")
    const changes = frozenHashChanges(s.frozen ?? { files: {}, combined: "" }, hashFrozenPaths(s.worktree, this.frozenPatterns(c)))
    if (changes.length > 0) return fail(`Frozen path changed: ${changes.join(", ")}. Revert it, or call ratchet_approve for a new approval.`)
    const ws = this.ws(s)
    const files = changedFiles(ws, s.best.sha)
    if (files.length === 0) return fail("no change to attempt: the worktree matches the best commit")
    const paths = checkChangePaths(files, c.changePaths)
    if (!paths.ok) return fail(`The diff touches files outside the change paths: ${paths.outside.join(", ")}. Change paths: ${c.changePaths.join(", ")}. Revert those files and attempt again.`)

    const n = s.nextN
    const variant = `v${n}`
    const sha = commitAttempt(ws, `ratchet ${variant}: ${input.summary}`)
    const ref = saveAttemptRef(ws, n, sha)
    s.nextN = n + 1
    s.rounds.push({
      n,
      variant,
      sha,
      ref,
      summary: input.summary,
      reason: input.reason,
      decision: "revert",
      reasons: ["measuring"],
      redacted: ["measuring"],
      targets: [],
      guards: [],
      spendUsd: 0,
      reruns: 0,
      diffFiles: files,
      ...this.diffLines(s, s.best.sha, sha),
      finishedAtMs: 0,
    })
    const arms: Pending["arms"] = []
    const parentIsBaseline = s.best.sha === s.baseline.sha
    if (k.interleave) arms.push({ role: "parent", variant: `${s.best.variant}@${n}`, sha: s.best.sha })
    arms.push({ role: "candidate", variant, sha })
    if (remeasuresBaselineInRound(k, n) && !parentIsBaseline) arms.push({ role: "baseline", variant: `baseline@${n}`, sha: s.baseline.sha })
    this.launch(s, c, k, { kind: "round", n, arms, reps: k.reps, reruns: 0, interleave: k.interleave })
    this.writeStatus()
    return ok(`Attempt ${variant} committed (${sha.slice(0, 10)}), ref ${ref}. Measuring ${arms.length} arm${arms.length === 1 ? "" : "s"} in the background. The session wakes with the gate result; do not call tools until then.`, { variant, ref })
  }

  private diffLines(s: RunState, from: string, to: string): { linesAdded: number; linesRemoved: number } {
    let added = 0
    let removed = 0
    try {
      for (const line of git(s.worktree, ["diff", "--numstat", from, to]).split("\n")) {
        const [a, r] = line.split("\t")
        added += Number(a) || 0
        removed += Number(r) || 0
      }
    } catch {
      // Binary or missing: leave the counts at what was read.
    }
    return { linesAdded: added, linesRemoved: removed }
  }

  trainView(): Outcome {
    const s = this.state()
    const c = this.config()
    if (s.phase !== "running") return fail(`the run is ${s.phase}; ratchet_train_view needs a measured baseline`)
    const train = s.split?.train ?? c.cases
    const only = new Set(train)
    const targets = c.metrics.filter((m) => m.role === "target").map((m) => m.name)
    const variants = ["baseline", ...s.rounds.filter((r) => r.decision === "keep" || r.variant === s.best.variant).map((r) => r.variant)]
    const history = [...new Set(variants)].map((v) => {
      const byCase: Record<string, Record<string, number>> = {}
      for (const caseId of train) {
        const rows = this.rows(v).filter((r) => r.case === caseId)
        if (rows.length === 0) continue
        byCase[caseId] = Object.fromEntries(targets.map((t) => [t, rows.reduce((a, r) => a + (r.metrics[t] ?? 0), 0) / rows.length]))
      }
      return { variant: v, targets: byCase }
    })
    const bestRows = this.rows(s.best.variant).filter((r) => only.has(r.case))
    const traces: string[] = []
    for (const caseId of train) {
      const base = join(this.dir, s.best.variant, "out", caseId.replace(/[^A-Za-z0-9._-]/g, "_"))
      if (!existsSync(base)) continue
      for (const rep of readdirSync(base)) {
        for (const name of ["trace.json", "trace"]) if (existsSync(join(base, rep, name))) traces.push(join(base, rep, name))
      }
    }
    let diff = ""
    try {
      diff = git(s.worktree, ["diff", s.baseline.sha, s.best.sha, "--", ...c.changePaths])
    } catch {
      diff = "(diff unavailable)"
    }
    const view = {
      run: s.run,
      nextVariant: `v${s.nextN}`,
      worktree: s.worktree,
      best: s.best.variant,
      trainCases: train,
      targets: c.metrics.filter((m) => m.role === "target").map((m) => ({ name: m.name, direction: m.direction })),
      guards: c.metrics.filter((m) => m.role === "guard").map((m) => ({ name: m.name, direction: m.direction, budget: m.budgetText })),
      changePaths: c.changePaths,
      frozenPaths: c.frozenPaths,
      rows: bestRows,
      traces,
      history,
      diffAgainstBaseline: diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n... truncated` : diff,
      revertedAttempts: s.rounds.filter((r) => r.decision !== "keep" && r.finishedAtMs > 0).map((r) => ({ n: r.n, summary: r.summary, reasons: r.redacted, ref: r.ref })),
      stalls: s.stalls,
    }
    return ok(JSON.stringify(view, null, 2), view)
  }

  // ------------------------------------------------------------------ gate

  private settings(s: RunState, c: RunConfig, k: RigorKnobs, interleaved: boolean): GateSettings {
    return {
      metrics: c.metrics.map((m) => ({ name: m.name, role: m.role, direction: m.direction })),
      cases: c.cases,
      split: s.split,
      intervals: k.intervals,
      level: k.level,
      minEffectFraction: k.minEffectFraction,
      interleaved,
      budgets: s.budgets,
    }
  }

  private runSpend(c: RunConfig): { usd: number; unpriced: string[] } {
    const all: ResultRow[] = []
    const scan = (dir: string) => {
      if (!existsSync(dir)) return
      for (const name of readdirSync(dir)) {
        const sub = join(dir, name)
        if (name === "arms" || name === "jobs" || !statSync(sub).isDirectory()) continue
        all.push(...readRows(join(sub, "results.jsonl"), false))
      }
    }
    scan(this.dir)
    scan(join(this.dir, "pilot"))
    const t = totalSpend(all, this.book(c))
    return { usd: t.usd, unpriced: t.unpricedModels }
  }

  /** Tick: enforce wall and spend limits on a running measurement, and gate a finished one. */
  poll(): string | null {
    const dirWake = join(this.dir, "wake.json")
    let s: RunState
    try {
      s = this.state()
    } catch {
      return null
    }
    if (s.pausedSinceMs !== null) return null
    if (existsSync(dirWake)) {
      try {
        return (JSON.parse(readFileSync(dirWake, "utf8")) as { message: string }).message
      } catch {
        rmSync(dirWake, { force: true })
      }
    }
    const p = s.pending
    if (!p) return null
    const c = this.config()
    const done = readDone(p.doneFile)
    if (!done) {
      const stop = evaluateStop({ ...this.stopState(s, c), spentUsd: this.runSpend(c).usd }, c.stop)
      if (!p.stopRequested && stop.fired.some((f) => f.rule === "max_wall" || f.rule === "max_usd")) {
        writeFileSync(p.stopFile, "stop\n")
        p.stopRequested = true
        this.save(s)
      }
      if (p.pid !== undefined && !isAlive(p.pid) && this.deps.now() - p.startedAtMs > 1000) {
        // The worker died without a completion file. Gate what it wrote; missing slots rerun.
        return this.complete(s, c, { stopped: false, lost: true })
      }
      return null
    }
    return this.complete(s, c, { stopped: done.stopped, lost: !done.ok })
  }

  private wake(message: string): string {
    writeJsonAtomic(join(this.dir, "wake.json"), { message, at: this.deps.now() })
    return message
  }

  ackWake(): void {
    rmSync(join(this.dir, "wake.json"), { force: true })
  }

  private complete(s: RunState, c: RunConfig, how: { stopped: boolean; lost: boolean }): string | null {
    const p = s.pending as Pending
    const k = this.knobs(c)
    const spend = this.runSpend(c)
    const spentBefore = s.spend.usd
    s.spend = { usd: spend.usd, unpricedModels: spend.unpriced }

    if (how.stopped) return this.discard(s, c, p)

    const reps = p.expectedReps
    const slotsOf = (_arm: Pending["arms"][number]) => expected(c.cases, reps)
    const missingArms = p.arms.filter((a) => missingForRows(slotsOf(a), this.rows(a.variant)).length > 0)
    const rerunKind = p.rerunKind

    if (p.kind === "baseline") {
      if (missingArms.length > 0) return this.rerunOrFail(s, c, k, p, missingArms, how)
      s.baseline.measured = true
      s.phase = "running"
      s.pending = null
      this.save(s)
      this.writeStatus()
      const means = Object.fromEntries(c.metrics.filter((m) => m.role !== "gate").map((m) => [m.name, this.mean(this.rows("baseline"), m.name)]))
      return this.wake(`Baseline measured: ${JSON.stringify(means)}. Split: ${s.split ? `${s.split.train.length} train, ${s.split.test.length} test` : "none"}. Start round ${s.nextN}: ratchet_train_view, analyzer, apply, ratchet_attempt.`)
    }

    const round = s.rounds.find((r) => r.n === p.n) as RoundRecord
    if (missingArms.length > 0 && p.reruns < MAX_RESUME_RERUNS) return this.rerunOrFail(s, c, k, p, missingArms, how)

    const candidate = this.rows(p.variant)
    const parentArm = p.arms.find((a) => a.role === "parent")
    const baseArm = p.arms.find((a) => a.role === "baseline")
    const reference = parentArm ? this.rows(parentArm.variant) : this.rows(s.best.variant)
    const baseline = baseArm ? this.rows(baseArm.variant) : this.rows("baseline")
    const gs = this.settings(s, c, k, k.interleave)
    const missing = missingForRows(slotsOf(p.arms[0] as Pending["arms"][number]), candidate)
    const leaked = this.testTraces(s, p.variant)
    let decision: Decision
    const input = buildPolicyInput(gs, { candidate, reference, baseline, scheduled: expected(c.cases, reps) }, missing, p.reruns > 0 && rerunKind === "double_reps" || round.reruns > 0 && rerunKind === "double_reps")
    if (leaked.length > 0) {
      decision = { action: "revert", reasons: [{ code: "gate_false", text: `test-case output holds traces: ${leaked.join(", ")}`, fromTest: false, redacted: "traces in test output" }], targets: [], guards: [], missingSlots: [] }
    } else decision = decideRatchet(input)

    if (decision.action === "rerun" && decision.rerun === "double_reps") {
      if (p.reruns >= 1) decision = { ...decision, action: "revert" }
      else return this.doubleReps(s, c, k, p, round)
    }
    if (decision.action === "rerun") {
      // Missing slots persist after the allowed resume reruns: the candidate cannot be scored.
      decision = { ...decision, action: "refused", reasons: [{ code: "missing_slots", text: `slots still missing after ${p.reruns} reruns`, fromTest: false, redacted: "measurement incomplete" }] }
    }

    const ws = this.ws(s)
    round.decision = decision.action === "keep" ? "keep" : decision.action === "refused" ? "refused" : "revert"
    round.reasons = decision.reasons.map((r) => r.text)
    round.redacted = decision.reasons.map((r) => r.redacted)
    round.targets = targetDeltas(gs, decision, input)
    round.guards = guardUses(decision, s.budgets)
    round.reruns = p.reruns
    round.spendUsd = spend.usd - spentBefore
    round.finishedAtMs = this.deps.now()
    if (round.decision === "keep") {
      s.best = { variant: p.variant, sha: round.sha }
      s.revertsInRow = 0
    } else {
      resetToBest(ws, s.best.sha)
      s.revertsInRow++
    }
    s.pending = null
    const stop = evaluateStop(this.stopState(s, c), c.stop)
    s.stopped = stop.fired.map((f) => ({ rule: f.rule, detail: f.detail }))
    s.overshootUsd = stop.overshootUsd
    this.save(s)
    this.writeStatus()
    return this.wake(this.gateMessage(s, round, input.guards.length > 0))
  }

  private mean(rows: readonly ResultRow[], metric: string): number {
    const v = rows.flatMap((r) => (r.metrics[metric] === undefined ? [] : [r.metrics[metric] as number]))
    return v.length === 0 ? Number.NaN : v.reduce((a, b) => a + b, 0) / v.length
  }

  /** Test-case output directories that hold traces: the gate rejects such a variant. */
  private testTraces(s: RunState, variant: string): string[] {
    const found: string[] = []
    for (const caseId of s.split?.test ?? []) {
      const base = join(this.dir, variant, "out", caseId.replace(/[^A-Za-z0-9._-]/g, "_"))
      if (!existsSync(base)) continue
      for (const rep of readdirSync(base))
        for (const name of ["trace.json", "trace"]) if (existsSync(join(base, rep, name))) found.push(`${caseId}/${rep}/${name}`)
    }
    return found
  }

  private gateMessage(s: RunState, r: RoundRecord, hasGuards: boolean): string {
    const deltas = r.targets.map((t) => `${t.name} ${t.delta > 0 ? "+" : ""}${Number(t.delta.toPrecision(3))}${t.lower !== null && t.upper !== null ? ` [${Number(t.lower.toPrecision(3))}, ${Number(t.upper.toPrecision(3))}]` : ""}`).join("; ")
    const guards = hasGuards ? ` Guards used: ${r.guards.map((g) => `${g.name} ${Math.round(g.used * 100)}%`).join(", ") || "n/a"}.` : ""
    const stop = s.stopped.length > 0 ? ` STOP: ${s.stopped.map((x) => `${x.rule} (${x.detail})`).join("; ")}. Call ratchet_finish.` : ` Next: round ${s.nextN}.`
    return `Round ${r.n} (${r.variant}) ${r.decision.toUpperCase()}${r.reruns > 0 ? ` after ${r.reruns} rerun${r.reruns === 1 ? "" : "s"}` : ""}: ${r.reasons.join("; ")}. Targets: ${deltas || "n/a"}.${guards} Best: ${s.best.variant}.${stop}`
  }

  private rerunOrFail(s: RunState, c: RunConfig, k: RigorKnobs, p: Pending, missingArms: Pending["arms"], how: { lost: boolean }): string | null {
    if (p.reruns >= MAX_RESUME_RERUNS) {
      // The baseline cannot be scored: tell the agent instead of looping.
      s.pending = null
      this.save(s)
      return this.wake(`The ${p.kind} measurement could not be completed after ${p.reruns} reruns${how.lost ? " (the worker was lost)" : ""}: slots are still missing in ${missingArms.map((a) => a.variant).join(", ")}. Check the harness in ${join(this.dir, p.variant, "out")}, then call ratchet_approve again.`)
    }
    const slots = new Map<string, Slot>()
    for (const a of missingArms) for (const m of missingForRows(expected(c.cases, p.expectedReps), this.rows(a.variant))) slots.set(`${m.case}\u0000${m.rep}`, m)
    this.launch(s, c, k, { kind: "rerun", n: p.n, arms: missingArms, reps: p.expectedReps, reruns: p.reruns + 1, interleave: k.interleave, onlySlots: [...slots.values()], rerunKind: "resume" })
    return null
  }

  private doubleReps(s: RunState, c: RunConfig, k: RigorKnobs, p: Pending, round: RoundRecord): string | null {
    round.reruns = p.reruns + 1
    const reps = p.expectedReps * 2
    this.launch(s, c, k, { kind: "rerun", n: p.n, arms: p.arms, reps, reruns: p.reruns + 1, interleave: k.interleave, onlySlots: expected(c.cases, reps, p.expectedReps), rerunKind: "double_reps" })
    return null
  }

  /** A stop rule fired during the measurement: no new execution launches, and the round is discarded. */
  private discard(s: RunState, c: RunConfig, p: Pending): string {
    const ws = this.ws(s)
    if (p.kind !== "baseline") {
      s.rounds = s.rounds.filter((r) => r.n !== p.n)
      resetToBest(ws, s.best.sha)
    }
    s.pending = null
    const stop = evaluateStop({ ...this.stopState(s, c), spentUsd: this.runSpend(c).usd }, c.stop)
    s.stopped = stop.fired.map((f) => ({ rule: f.rule, detail: f.detail }))
    s.overshootUsd = stop.overshootUsd
    s.spend.usd = this.runSpend(c).usd
    this.save(s)
    this.writeStatus()
    return this.wake(`Round ${p.n} was discarded: ${s.stopped.map((x) => x.rule).join(", ") || "stopped"} fired during the measurement. Call ratchet_finish.`)
  }

  // ------------------------------------------------------------------ status, pause, finish

  reportInput(s: RunState, c: RunConfig, result: ResultSummary | null, finalResult: ResultSummary | null): ReportInput {
    const k = this.knobs(c)
    return {
      run: s.run,
      goal: c.goal,
      branch: s.branch,
      policy: c.policy,
      preset: c.preset,
      reps: k.reps,
      intervals: k.intervals,
      level: k.level,
      interleave: k.interleave,
      caseCount: c.cases.length,
      split: s.split ? { train: s.split.train.length, test: s.split.test.length } : null,
      mde: this.mdeOf(s, c),
      metrics: c.metrics.map((m) => ({ name: m.name, role: m.role, direction: m.direction, budget: m.budgetText })),
      baselineSha: s.baseline.sha,
      bestVariant: s.best.variant,
      bestSha: s.best.sha,
      rounds: s.rounds.filter((r) => r.finishedAtMs > 0),
      result,
      finalResult,
      stalls: s.stalls,
      stopped: s.stopped,
      overshootUsd: s.overshootUsd,
      spendUsd: s.spend.usd,
      paused: s.pausedSinceMs !== null,
      elapsedMs: activeElapsedMs({ startedAtMs: s.startedAtMs, nowMs: this.deps.now(), pausedMs: s.pausedMs, pausedSinceMs: s.pausedSinceMs }),
    }
  }

  private mdeOf(s: RunState, c: RunConfig): Record<string, number> | null {
    const table = s.pilot?.table as { preset: string; ok: boolean; kind: string; threshold: Record<string, number | null> }[] | undefined
    const row = table?.find((r) => r.preset === c.preset && r.ok)
    if (!row) return null
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(row.threshold)) if (v !== null) out[k] = v
    return Object.keys(out).length > 0 ? out : null
  }

  writeStatus(): void {
    const s = this.state()
    const c = this.config()
    writeTextAtomic(statusPath(this.worktree, this.run), buildStatusMd(this.reportInput(s, c, null, null)))
  }

  status(): Outcome {
    const s = this.state()
    const c = this.config()
    const stop = evaluateStop(this.stopState(s, c), c.stop)
    const md = buildStatusMd(this.reportInput(s, c, null, null))
    const head = [
      `phase: ${s.phase}${s.pausedSinceMs !== null ? " (paused)" : ""}${s.pending ? `, measuring ${s.pending.variant} (${s.pending.kind})` : ""}`,
      `worktree: ${s.worktree}`,
      `stop rules: plateau ${s.revertsInRow}/${c.stop.plateau}, rounds ${s.rounds.length}/${c.stop.maxRounds}, spend ${s.spend.usd.toFixed(4)}${c.stop.maxUsd === null ? "" : `/${c.stop.maxUsd}`} USD${stop.stop ? `, FIRED: ${stop.fired.map((f) => f.rule).join(", ")}` : ""}`,
      `budgets: ${JSON.stringify(s.budgets)}`,
    ]
    return ok(`${head.join("\n")}\n\n${md}`, { phase: s.phase, best: s.best, rounds: s.rounds.length, stopped: s.stopped })
  }

  pause(): Outcome {
    const s = this.state()
    if (s.pausedSinceMs === null) s.pausedSinceMs = this.deps.now()
    this.save(s)
    return ok(`Run ${s.run} paused. A running measurement keeps going; its gate waits for /ratchet resume.`)
  }

  resume(): Outcome {
    const s = this.state()
    if (s.pausedSinceMs !== null) {
      s.pausedMs += Math.max(0, this.deps.now() - s.pausedSinceMs)
      s.pausedSinceMs = null
    }
    this.save(s)
    return ok(`Run ${s.run} resumed.`)
  }

  /** Compare the best variant with the baseline on the test split (or all cases). */
  private resultOf(s: RunState, c: RunConfig, k: RigorKnobs): ResultSummary | null {
    if (s.best.variant === "baseline") return null
    const cases = s.split?.test ?? c.cases
    const cand = this.rows(s.best.variant)
    const base = this.rows("baseline")
    const targets: TargetDelta[] = c.metrics
      .filter((m) => m.role === "target")
      .map((m) => {
        const cmp = comparisonFor(m.direction, m.name, cand, base, cases, { singleCase: c.cases.length === 1, interleaved: false })
        const ci = k.intervals && hasInterval(cmp) ? confidenceInterval(cmp, k.level) : null
        const minEffect = k.minEffectFraction * Math.abs(this.mean(base, m.name))
        const verdict: TargetDelta["verdict"] = ci ? (ci.lower > 0 ? "up" : ci.upper < 0 ? "down" : "flat") : cmp.mean > minEffect ? "up" : cmp.mean < -minEffect ? "down" : "flat"
        return { name: m.name, verdict, delta: cmp.mean, lower: ci?.lower ?? null, upper: ci?.upper ?? null }
      })
    return { scope: s.split ? "test" : "all", targets }
  }

  finish(): Outcome {
    const s = this.state()
    const c = this.config()
    if (s.phase === "finished") return ok(`The run is already finished. Report: ${reportPath(this.worktree, this.run)}`)
    if (s.pending) {
      s.finishRequested = true
      this.save(s)
      return ok("A measurement is running. The run finishes at the next gate; the session wakes with its result.")
    }
    const k = this.knobs(c)
    const ws = this.ws(s)
    resetToBest(ws, s.best.sha)
    const report = buildReportMd(this.reportInput(s, c, this.resultOf(s, c, k), null))
    writeTextAtomic(reportPath(this.worktree, this.run), report)
    removeArms(ws, [s.baseline.sha, s.best.sha, ...s.rounds.map((r) => r.sha)])
    s.phase = "finished"
    s.finishedAtMs = this.deps.now()
    s.finishRequested = false
    this.save(s)
    this.writeStatus()
    const pr = c.pr === "off" ? "PR: off in the run config." : "PR: not opened by this release; open it from the run branch."
    return ok(`Run finished at ${s.best.variant} (${s.best.sha.slice(0, 10)}) on branch ${s.branch}. Report: ${reportPath(this.worktree, this.run)}. ${pr}`, { report: reportPath(this.worktree, this.run), branch: s.branch })
  }
}
