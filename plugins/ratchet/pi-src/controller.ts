/**
 * Run controller: the operations behind the `ratchet_*` tools, free of pi imports. Every operation reads
 * `state.json` first and writes it before it returns, so a reload between two calls loses nothing. The
 * measurements run in detached workers (see `jobs.ts`); `poll` gates a finished one and returns the status
 * line that wakes the session.
 */

import { execFileSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type ApprovalChannel, type BaselineIdentity, buildPacket, buildPilotPacket, canonicalJson, type DialogContext, packetMarkdown, piDialogChannel, requestApproval, type SetupPacket } from "./approvals.ts"
import { type InboxRun, inboxChannel } from "./approvals-inbox.ts"
import { type ApprovalAuthority, type ApprovedSnapshot, sameConfig } from "./authority.ts"
import { type ConfigResult, frontierSettings, type RunConfig, validateConfig } from "./config.ts"
import { resolveBudget } from "./engine/budget.ts"
import { buildPolicyInput, comparisonFor, type GateSettings, gateFailures, guardUses, missingForRows, targetDeltas } from "./engine/gate-input.ts"
import { decideFrontier } from "./engine/policy-frontier.ts"
import { type Decision, decideRatchet } from "./engine/policy-ratchet.ts"
import { buildReportMd, buildStatusMd, type FrontierReport, type ReportInput, type ResultSummary, type RoundRecord, type TargetDelta } from "./engine/report.ts"
import { type RigorKnobs, remeasuresBaselineInRound, resolveRigor } from "./engine/rigor.ts"
import type { ResultRow, Slot } from "./engine/rows.ts"
import type { ModelPrice } from "./engine/spend.ts"
import { makeSplit } from "./engine/split.ts"
import { confidenceInterval, hasInterval } from "./engine/stats.ts"
import { activeElapsedMs, evaluateStop, type StopState } from "./engine/stop.ts"
import { targetVerdict } from "./engine/verdict.ts"
import { createBranches, groupByFiles, keptCommitInfo, proposalText } from "./finalize.ts"
import { type CmdRunner, describeDestination, execRunner, type Forge, openPullRequest, resolveDestination } from "./finish.ts"
import { addContender, applyRemeasure, chooseParent, type FrontierMember, type FrontierState, memberBranch, memberById, noteFailedChild, pickPacket, pointEstimate, seedFrontier, suggestedMember, syncMemberBranches } from "./frontier.ts"
import { failedDone, isAlive, type JobSpec, type Launcher, readDone } from "./jobs.ts"
import { type Caps, capReason, spendMeterFor } from "./measure.ts"
import { runPilot } from "./pilot.ts"
import { caseSegment, loadTraceFindings, runMeasurement } from "./runner.ts"
import { allRunRows, appendSpend, readRows, runSpend as scanRunSpend } from "./spend-scan.ts"
import { configPath, newState, type Pending, type PendingKind, type RunState, readState, reportPath, stateDir, statePath, statusPath, type Wake, writeJsonAtomic, writeState, writeTextAtomic } from "./state.ts"
import { type ApprovedInputs, changedFiles, checkChangePaths, checkoutApproved, commitAttempt, committedFiles, createRunWorkspace, type FrozenHashes, frozenHashChanges, hashFrozenInputs, hashFrozenPaths, type RunWorkspace, resetToBest, restoreBranch, saveAttemptRef, treeFrozen } from "./workspace.ts"

export type Deps = {
  now: () => number
  launch: Launcher
  registry?: (model: string) => ModelPrice | undefined
  /** Every model the registry prices, handed to the worker as its price table. */
  registryPrices?: () => Record<string, ModelPrice>
  useWt?: boolean
  /** Where approvals live: in memory, keyed, never on disk. */
  authority: ApprovalAuthority
  /** Parent directory of new run worktrees. Default: a sibling of the repository. */
  worktreeRoot?: string
  /** Runs `plannotator`. Set, the Inbox asks for approval first and the pi dialog is its fallback. */
  inbox?: InboxRun
  /** Runs `git`, `gh` and `glab` for the pull request. Tests inject a fake; the default is a child process. */
  runCmd?: CmdRunner
  /** Forces the forge CLI, else the `origin` remote decides. */
  forge?: Forge
  /** Forces the repository the forge CLI is given, else the `origin` URL decides. */
  forgeRepo?: string
}

const FINISH_MORE = " Call ratchet_finish to measure final_cases and open the pull request."

export type Outcome = { ok: boolean; text: string; details?: Record<string, unknown> }

const fail = (text: string): Outcome => ({ ok: false, text })
const PUBLICATION_INTERRUPTED =
  "publication interrupted by a cancellation or a reload. The run branch holds the best commit: push it (if not yet pushed) and open the pull request by hand, or start a new run"
const ok = (text: string, details?: Record<string, unknown>): Outcome => ({ ok: true, text, details })

const MAX_RESUME_RERUNS = 2
/** A job without a process id that has no completion after this long is lost. */
const NO_PID_GRACE_MS = 5000

export const APPROVAL_LOST =
  "This session holds no approval for the run (the extension was reloaded or restarted, or the setup changed). The user must approve again: call ratchet_approve."

const DIFF_LIMIT = 20_000

/** A harness process group that outlives teardown blocks publication and the branch restore: say what to do. */
const liveGroupHint = (error: string | undefined): string | undefined =>
  error?.includes("still has live members") ? `${error}. A process the harness started is still running, so nothing is published or restored. Stop it, then /ratchet resume` : error

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

/** The branch checked out in `repo`, or undefined when HEAD is detached. */
function currentBranch(repo: string): string | undefined {
  try {
    return git(repo, ["symbolic-ref", "--short", "-q", "HEAD"]) || undefined
  } catch {
    return undefined
  }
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
  /**
   * The state. While this session holds an approval, the split, budgets and frozen hashes are the approved
   * ones, whatever the file says; the file is only a record.
   */
  state(): RunState {
    const s = readState(statePath(this.worktree, this.run))
    if (!s) throw new Error(`no state for run ${this.run}`)
    const a = this.approvedRun()
    if (a) {
      s.split = a.split
      s.budgets = a.budgets
      s.frozen = a.frozen
    }
    return s
  }
  approvedRun(): ApprovedSnapshot | undefined {
    return this.deps.authority.verify(this.run, "run")
  }
  /** The run needs the user's approval in this session before anything launches or gates. */
  needsApproval(s: RunState = this.state()): boolean {
    // A measurement in flight needs the approval too: its gate is a decision the approval covers.
    return (s.phase === "approved" || s.phase === "running" || s.pending !== null) && !this.approvedRun()
  }
  save(s: RunState): void {
    writeState(statePath(this.worktree, this.run), s)
  }
  /** The config file as it is now. It is a proposal until the user approves it. */
  diskConfig(): RunConfig {
    return JSON.parse(readFileSync(configPath(this.worktree, this.run), "utf8")) as RunConfig
  }
  /** The approved config when this session holds an approval, else the file. */
  config(): RunConfig {
    return this.approvedRun()?.config ?? this.diskConfig()
  }
  ws(s: RunState): RunWorkspace {
    return { repo: s.repo, path: s.worktree, run: s.run, branch: s.branch, identity: s.identity, runDir: this.dir }
  }
  knobs(c: RunConfig): RigorKnobs {
    const r = resolveRigor(c.preset, c.overrides, { metrics: c.metrics, caseCount: c.cases.length, hasFinalCases: c.finalCases.length > 0, concurrency: c.concurrency })
    if (!r.ok) throw new Error(r.errors.join("; "))
    return r.knobs
  }
  frozenPatterns(c: RunConfig): string[] {
    return [...c.frozenPaths]
  }
  /** Frozen hashes: the frozen patterns in the worktree and the config in the run directory. */
  hashFrozen(worktree: string, c: RunConfig): FrozenHashes {
    return hashFrozenInputs(worktree, this.frozenPatterns(c), this.dir, ["config.json"])
  }
  private rows(variant: string, dedupe = true): ResultRow[] {
    return readRows(join(this.dir, variant, "results.jsonl"), dedupe)
  }
  private book(c: RunConfig) {
    return { overrides: c.prices, registry: this.deps.registry }
  }
  /** Why a launch must not go ahead, or undefined. Checked before every launch. */
  launchBlocker(s: RunState): string | undefined {
    const unknown = this.unknownSpendBlock(this.diskConfigOrUndefined())
    if (unknown) return unknown
    const a = this.approvedRun()
    if (!a) return APPROVAL_LOST
    let disk: unknown
    try {
      disk = this.diskConfig()
    } catch {
      return "config.json is unreadable: the approved setup cannot be checked. Call ratchet_approve."
    }
    if (!sameConfig(a.config, disk)) return "config.json changed after the approval. Restore it, or call ratchet_approve for a new approval."
    if (a.baselineSha !== s.baseline.sha) return "The baseline commit differs from the approved one. Restore it, or call ratchet_approve for a new approval."
    if (a.worktree.path !== s.worktree || canonicalJson(a.worktree.identity) !== canonicalJson(s.identity)) return "The run worktree differs from the approved one. Restore it, or call ratchet_approve for a new approval."
    const changes = frozenHashChanges(a.frozen, this.hashFrozen(s.worktree, a.config))
    if (changes.length > 0) return `Frozen path changed: ${changes.join(", ")}. Revert it, or call ratchet_approve for a new approval.`
    return undefined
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
    const state = newState({ run: config.run, repo, worktree: ws.path, identity: ws.identity, branch: ws.branch, baselineSha: git(ws.path, ["rev-parse", "HEAD"]), nowMs: deps.now() })
    state.baseBranch = currentBranch(repo)
    mkdirSync(stateDir(ws.path, config.run), { recursive: true })
    writeJsonAtomic(configPath(ws.path, config.run), config)
    writeState(statePath(ws.path, config.run), state)
    const run = new Run(ws.path, config.run, deps)
    run.writeStatus()
    return { ok: true, run, config }
  }

  // ------------------------------------------------------------------ pilot

  private diskConfigOrUndefined(): RunConfig | undefined {
    try {
      return this.diskConfig()
    } catch {
      return undefined
    }
  }

  /** With a max_usd cap, an analyzer whose cost is unknown stops every launch: the cap cannot be enforced. */
  private unknownSpendBlock(c: RunConfig | undefined): string | undefined {
    const ids = this.state().unknownSpend ?? []
    if (ids.length === 0 || !c || c.stop.maxUsd === null) return undefined
    return `The cost of analyzer run ${ids.join(", ")} could not be determined, so max_usd (${c.stop.maxUsd}) cannot be enforced. Start a new run without the cap, or with the analyzer in a form that reports its cost.`
  }

  /** True when the run's config sets a max_usd cap. */
  hasSpendCap(): boolean {
    const c = this.diskConfigOrUndefined()
    return c !== undefined && c.stop.maxUsd !== null
  }

  /** Analyzer run ids launched in the background whose completion has not arrived. Persisted, so a reload keeps them. */
  pendingAnalyzerIds(): string[] {
    try {
      return this.state().pendingAnalyzers ?? []
    } catch {
      return []
    }
  }

  /** Park a background analyzer's run id until its completion arrives. */
  addPendingAnalyzer(id: string): void {
    const s = this.state()
    if ((s.pendingAnalyzers ?? []).includes(id)) return
    s.pendingAnalyzers = [...(s.pendingAnalyzers ?? []), id]
    this.save(s)
  }

  /** A background analyzer's completion arrived: it no longer blocks launches. */
  settlePendingAnalyzer(id: string): void {
    const s = this.state()
    if (!(s.pendingAnalyzers ?? []).includes(id)) return
    s.pendingAnalyzers = (s.pendingAnalyzers ?? []).filter((x) => x !== id)
    this.save(s)
  }

  /**
   * Whether the run still spends: not finished, or finished with the final holdout and pull request still
   * to settle. The marker is persisted, so a reload mid-publication keeps it until `published` is written.
   */
  spending(): boolean {
    const s = this.state()
    return s.phase !== "finished" || (s.publishRequested === true && !s.published)
  }

  /** Record an analyzer run that finished without a recoverable cost. */
  markUnknownSpend(key: string): void {
    const s = this.state()
    if ((s.unknownSpend ?? []).includes(key)) return
    s.unknownSpend = [...(s.unknownSpend ?? []), key]
    this.save(s)
  }

  /** The pilot runs the command, so the user confirms the exact command first. */
  async pilot(ctx: DialogContext, signal?: AbortSignal, channels?: ApprovalChannel[]): Promise<Outcome> {
    const s = this.state()
    if (s.phase === "finished") return fail("the run is finished")
    if (s.pending) return fail("a measurement is running; wait for its gate message")
    const c = this.diskConfig()
    const unknownSpend = this.unknownSpendBlock(c)
    if (unknownSpend) return fail(unknownSpend)
    const frozen = this.hashFrozen(s.worktree, c)
    const packet = buildPilotPacket(c, frozen.files, this.baselineIdentity(s))
    const held = this.deps.authority.verify(this.run, "pilot")
    const asked = await requestApproval({
      ctx,
      packet,
      frozen,
      held: held?.packetKey ?? null,
      channels: channels ?? [this.approvalChannel(ctx, join(this.dir, "pilot-setup.md"))],
      signal,
    })
    if (asked.status === "no_ui") return fail("There is no UI to confirm the pilot command. Run the pilot in an interactive or RPC session.")
    if (asked.status === "abort") return fail("The user declined to run the pilot command. Ask what to change.")
    if (asked.status === "revise") return fail(`The user asked for changes: ${asked.feedback || "(no feedback)"}. Call ratchet_init with a new run id and the revised config.`)
    if (this.state().phase === "finished") return fail("the run finished while the pilot approval was pending; the late answer is ignored")
    // A digest match means the user saw this baseline and worktree: the verified snapshot is kept, not signed again from the current state.
    if (asked.status !== "current") this.deps.authority.record(this.run, { scope: "pilot", config: c, frozen, split: null, budgets: {}, baselineSha: s.baseline.sha, worktree: { path: s.worktree, identity: s.identity }, packetKey: asked.key })
    // From here on the pilot runs the confirmed snapshot, not a re-read of the file.
    const snap = this.deps.authority.verify(this.run, "pilot")
    if (!snap) return fail(APPROVAL_LOST)
    if (!sameConfig(snap.config, this.diskConfig())) return fail("config.json changed while the user confirmed the pilot. Call ratchet_pilot again.")
    const now = this.state()
    if (now.baseline.sha !== snap.baselineSha || now.worktree !== snap.worktree.path || canonicalJson(now.identity) !== canonicalJson(snap.worktree.identity)) return fail("The baseline or the run worktree changed while the user confirmed the pilot. Call ratchet_pilot again.")
    const drift = frozenHashChanges(snap.frozen, this.hashFrozen(now.worktree, snap.config))
    if (drift.length > 0) return fail(`Frozen path changed while the user confirmed the pilot: ${drift.join(", ")}. Call ratchet_pilot again.`)
    const result = await runPilot({
      config: snap.config,
      cwd: s.worktree,
      runDir: join(this.dir, "pilot"),
      registry: this.deps.registry,
      signal,
      commit: snap.baselineSha,
      workspace: this.ws(s),
      approved: { frozen: { patterns: this.frozenPatterns(snap.config), hashes: treeFrozen(snap.frozen) }, baseline: snap.baselineSha },
      onSpend: (rows) => appendSpend(this.dir, rows),
      shouldStop: () => this.capReached(this.state(), snap.config) !== undefined,
    })
    const capped = this.capReached(this.state(), snap.config)
    if (capped) return fail(`The pilot stopped: ${capped}. Raise the cap in a new run, or remove it.`)
    if (!result.ok) return fail(`Pilot failed:\n- ${result.errors.join("\n- ")}`)
    const fresh = this.state()
    fresh.pilot = { baselineMeans: result.baselineMeans, table: result.table, at: this.deps.now() }
    if (fresh.phase === "init") fresh.phase = "piloted"
    this.save(fresh)
    const lines = result.table.map((r) =>
      r.ok
        ? `${r.preset}: ${r.kind === "mde" ? "MDE" : "minimum effect"} ${Object.entries(r.threshold).map(([k, v]) => `${k} ${v === null ? "n/a" : Number(v.toPrecision(3))}`).join(", ")}; round ${Math.round(r.roundSeconds)}s ${r.roundUsd.toFixed(4)} USD; run ${Math.round(r.runSeconds)}s ${r.runUsd.toFixed(4)} USD`
        : `${r.preset}: refused, ${r.refusal}`,
    )
    return ok(`Pilot done. Baseline means: ${JSON.stringify(result.baselineMeans)}\n${lines.join("\n")}\nCall ratchet_approve next.`, { table: result.table, baselineMeans: result.baselineMeans })
  }

  /** The wall or spend cap that is reached now, counting every ledgered execution; else undefined. */
  private capReached(s: RunState, c: RunConfig): string | undefined {
    const spend = this.runSpend(c)
    const fired = evaluateStop({ ...this.stopState(s, c), spentUsd: spend.usd, unpricedModels: spend.unpriced }, c.stop).fired.filter((f) => f.rule === "max_wall" || f.rule === "max_usd" || f.rule === "unpriced_model")
    return fired.length > 0 ? fired.map((f) => `${f.rule} (${f.detail})`).join("; ") : undefined
  }

  /** Record the cost of one analyzer turn in the spend ledger, so the next launch counts it. */
  recordAnalyzerUsage(u: { model?: string; usage?: { input: number; output: number }; costUsd?: number; key?: string }): void {
    const label = u.key ? `(analyzer:${u.key})` : "(analyzer)"
    // A child run reports its cost once per completion result; a repeated key is not charged again.
    if (u.key && readRows(join(this.dir, "spend.jsonl"), false).some((r) => r.case === label)) return
    const reported = typeof u.costUsd === "number" && Number.isFinite(u.costUsd)
    if (!reported && !(u.model && u.usage)) return
    const row: ResultRow = {
      case: label,
      rep: 0,
      metrics: {},
      gates: {},
      status: "ok",
      ...(u.model ? { model: u.model } : {}),
      ...(u.usage ? { usage: u.usage } : {}),
      ...(reported ? { cost_usd: u.costUsd } : {}),
    }
    appendSpend(this.dir, [row])
  }

  // ------------------------------------------------------------------ approval

  /** Where finish pushes and opens the pull request, as the packet shows it. Null when `pr` is off. */
  private destinationLine(s: RunState, c: RunConfig): string | null {
    if (c.pr === "off") return null
    const r = resolveDestination(s.worktree, this.deps.runCmd ?? execRunner, { forge: this.deps.forge, repo: this.deps.forgeRepo })
    return r.ok ? describeDestination(r.destination) : `none: ${r.reason}`
  }

  /** The baseline and worktree an approval binds to, as shown and hashed in both packets. */
  private baselineIdentity(s: RunState): BaselineIdentity {
    return { sha: s.baseline.sha, worktree: { path: s.worktree, identity: s.identity } }
  }

  private packet(s: RunState, c: RunConfig, k: RigorKnobs, split: RunState["split"], budgets: Record<string, number>): { packet: SetupPacket; frozen: FrozenHashes; destination: string | null } {
    const frozen = this.hashFrozen(s.worktree, c)
    const destination = this.destinationLine(s, c)
    const table = Array.isArray(s.pilot?.table) ? (s.pilot.table as never[]) : null
    const packet = buildPacket({
      baseline: this.baselineIdentity(s),
      config: c,
      knobs: k,
      split,
      pilot: s.pilot && table ? { table, baselineMeans: s.pilot.baselineMeans } : null,
      budgets,
      frozenFiles: frozen.files,
      destination,
    })
    return { packet, frozen, destination }
  }

  /** The Inbox when a runner is set, with the pi dialog as its fallback; the dialog alone otherwise. */
  private approvalChannel(ctx: DialogContext, setup: string): ApprovalChannel {
    const dialog = piDialogChannel(ctx, setup)
    const run = this.deps.inbox
    return run ? inboxChannel({ run, fallback: dialog, thread: `Ratchet: ${this.run}` }) : dialog
  }

  async approve(ctx: DialogContext, channels?: ApprovalChannel[], signal?: AbortSignal): Promise<Outcome> {
    const s = this.state()
    const c = this.diskConfig()
    if (s.phase === "finished") return fail("the run is finished")
    const unknownSpend = this.unknownSpendBlock(c)
    if (unknownSpend) return fail(unknownSpend)
    if (!s.pilot) return fail("run ratchet_pilot first: the setup packet shows its table")
    // After a reload the user may confirm the setup of a run that has a measurement in flight.
    if (s.pending && !this.needsApproval(s)) return fail("a measurement is running; wait for its gate message")
    const k = this.knobs(c)
    const budgets: Record<string, number> = {}
    for (const m of c.metrics)
      if (m.role === "guard" && m.budget) {
        const r = resolveBudget(m.budget, s.pilot.baselineMeans[m.name] ?? Number.NaN)
        if (!r.ok) return fail(`guard ${m.name}: ${r.reason}`)
        budgets[m.name] = r.limit
      }
    const held = this.approvedRun()
    const split = held?.split ?? s.split ?? (k.split.enabled ? makeSplit(c.cases, c.strata, k.split.testFraction) : null)
    const { packet, frozen, destination } = this.packet(s, c, k, split, budgets)
    const setup = join(this.dir, "setup.md")
    const result = await requestApproval({
      ctx,
      packet,
      frozen,
      held: held?.packetKey ?? null,
      channels: channels ?? [this.approvalChannel(ctx, setup)],
      signal,
    })
    if (result.status === "no_ui") return fail("There is no UI to approve the setup and this session holds no approval for it. Approve in an interactive or RPC session.")
    if (result.status === "abort") return fail("The user aborted the setup. Do not start the run; ask what to change.")
    if (result.status === "revise") return fail(`The user asked for changes: ${result.feedback || "(no feedback)"}. The config cannot be edited in place: call ratchet_init with a new run id and the revised config, then ratchet_pilot and ratchet_approve.`)
    // The wait can be long: the run may have finished or moved on meanwhile, so the state is read again.
    const cur = this.state()
    if (cur.phase === "finished") return fail("the run finished while the approval was pending; the late answer is ignored")
    const inRun = cur.phase === "running" || cur.phase === "approved" || cur.pending !== null
    // The setup of a run is never revised in place: measurements under another contract do not compare. Only the packet that an earlier session approved may be confirmed again.
    const restored = inRun && cur.approval?.key === result.key
    if (inRun && !restored)
      return fail(
        `The setup differs from the one this run was approved with${cur.pending ? ", and a measurement is waiting for its gate" : ""}. Restore the config and the frozen files, or call ratchet_init with a new run id${cur.pending ? "; ratchet_finish abandons the waiting measurement" : ""}.`,
      )
    if (result.status !== "current") {
      this.deps.authority.record(this.run, { scope: "run", config: c, frozen, split, budgets, baselineSha: s.baseline.sha, worktree: { path: s.worktree, identity: s.identity }, packetKey: result.key, destination })
      const fresh = this.state()
      fresh.approval = { key: result.key, atMs: this.deps.now(), channel: result.status === "approved" ? result.channel : undefined }
      fresh.frozen = frozen
      fresh.budgets = budgets
      fresh.split = split
      if (!inRun) fresh.phase = "approved"
      writeFileSync(setup, packetMarkdown(packet, result.key))
      this.save(fresh)
    }
    const after = this.state()
    if (after.phase === "approved" && !after.baseline.measured && !after.pending) return this.startBaseline()
    return ok(result.status === "current" ? "The approval is current. Nothing to do." : "Approval restored for this session. The run continues.")
  }

  /** Measure the baseline at the approved rigor. */
  private startBaseline(): Outcome {
    const s = this.state()
    const c = this.config()
    const k = this.knobs(c)
    const arms: Pending["arms"] = [{ role: "baseline", variant: "baseline", sha: s.baseline.sha }]
    const blocked = this.launchBlocker(s)
    if (blocked) return fail(blocked)
    const err = this.launch(s, c, k, { kind: "baseline", n: 0, arms, reps: k.reps, reruns: 0, interleave: false })
    if (err) return fail(err)
    return ok(`Approved. Measuring the baseline (${k.reps} reps over ${c.cases.length} case${c.cases.length === 1 ? "" : "s"}). The session wakes with the baseline result.`)
  }

  // ------------------------------------------------------------------ jobs

  /** Prices the worker needs to count spend: the config's, and the registry's for every model seen so far. */
  private priceTable(c: RunConfig): Record<string, ModelPrice> {
    // Every model the registry prices goes in before the job starts, so a model first seen mid-run is not unpriced.
    const out: Record<string, ModelPrice> = { ...this.deps.registryPrices?.() }
    for (const row of allRunRows(this.dir)) {
      const m = row.model
      if (m === undefined || out[m] !== undefined) continue
      const price = this.deps.registry?.(m)
      if (price) out[m] = price
    }
    return { ...out, ...c.prices }
  }

  /**
   * Start a worker from the approved snapshot. `plan` lists the runners: by default one over every arm; a
   * retry has one per distinct set of missing slots. Returns an error text, or null when the job runs.
   */
  private launch(
    s: RunState,
    _c: RunConfig,
    k: RigorKnobs,
    job: { kind: PendingKind; n: number; arms: Pending["arms"]; reps: number; reruns: number; interleave: boolean; plan?: { variants: string[]; onlySlots?: Slot[] }[]; rerunKind?: "resume" | "double_reps"; resumed?: boolean },
  ): string | null {
    const blocked = this.launchBlocker(s)
    if (blocked) return blocked
    // SAFETY: `launchBlocker` returned undefined, so the approval is held.
    const snap = this.approvedRun() as ApprovedSnapshot
    const c = snap.config
    const id = `${job.kind}-${job.n}-${job.reruns}-${this.deps.now()}`
    const dir = join(this.dir, "jobs")
    mkdirSync(dir, { recursive: true })
    const train = snap.split?.train ?? c.cases
    const armOf = (variant: string) => job.arms.find((a) => a.variant === variant) as Pending["arms"][number]
    const plan = job.plan ?? [{ variants: job.arms.map((a) => a.variant) }]
    const elapsed = activeElapsedMs({ startedAtMs: s.startedAtMs, nowMs: this.deps.now(), pausedMs: s.pausedMs, pausedSinceMs: s.pausedSinceMs })
    const spec: JobSpec = {
      id,
      jobFile: join(dir, `${id}.job.json`),
      doneFile: join(dir, `${id}.done.json`),
      stopFile: join(dir, `${id}.stop`),
      runDir: this.dir,
      limits: { deadlineAtMs: this.deps.now() + Math.max(0, c.stop.maxWallMs - elapsed), maxUsd: c.stop.maxUsd, prices: this.priceTable(c) },
      runners: plan.map((g) => ({
        run: c.run,
        command: c.command,
        runDir: this.dir,
        // Every arm runs in the run worktree, pinned to its commit; the worker switches the checkout between executions.
        arms: g.variants.map((v) => ({ variant: v, cwd: s.worktree, commit: armOf(v).sha })),
        workspace: this.ws(s),
        approved: { frozen: { patterns: this.frozenPatterns(c), hashes: treeFrozen(snap.frozen) }, baseline: snap.baselineSha },
        cases: c.cases,
        reps: job.reps,
        interleave: job.interleave,
        batch: c.batch,
        timeoutMs: c.timeoutMs,
        concurrency: k.concurrency,
        traceCases: train,
        onlySlots: g.onlySlots,
      })),
    }
    const { pid, error } = this.deps.launch(spec)
    // A worker that never started leaves no completion: write one, so the poller reports it and a retry can follow.
    if (error !== undefined && !existsSync(spec.doneFile)) writeJsonAtomic(spec.doneFile, failedDone(spec, `the worker did not start: ${error}`, this.deps.now()))
    s.pending = {
      id,
      kind: job.kind,
      variant: job.kind === "remeasure" ? "remeasure" : (job.arms.find((a) => a.role === "candidate")?.variant ?? "baseline"),
      n: job.n,
      jobFile: spec.jobFile,
      doneFile: spec.doneFile,
      stopFile: spec.stopFile,
      startedAtMs: this.deps.now(),
      reruns: job.reruns,
      rerunKind: job.rerunKind,
      resumed: job.resumed,
      arms: job.arms,
      expectedReps: job.reps,
      pid,
    }
    this.save(s)
    return null
  }

  // ------------------------------------------------------------------ rounds

  private stopState(s: RunState, c: RunConfig, atMs?: number): StopState {
    const elapsed = activeElapsedMs({ startedAtMs: s.startedAtMs, nowMs: atMs ?? this.deps.now(), pausedMs: s.pausedMs, pausedSinceMs: s.pausedSinceMs })
    return {
      mode: c.policy === "frontier" ? "frontier" : "ratchet",
      revertsInRow: s.revertsInRow,
      roundsWithoutNewMember: s.frontier?.roundsWithoutNewMember ?? 0,
      roundsAttempted: s.rounds.length,
      elapsedMs: elapsed,
      spentUsd: s.spend.usd,
      unpricedModels: s.spend.unpricedModels,
    }
  }

  attempt(input: { summary: string; reason: string }): Outcome {
    const s = this.state()
    if (s.phase === "approved" || s.phase === "running") {
      const blocked = this.launchBlocker(s)
      if (blocked) return fail(blocked)
    }
    const c = this.config()
    const k = this.knobs(c)
    if (s.phase !== "running") return fail(s.phase === "approved" ? "the baseline is still being measured; wait for its gate message" : `the run is ${s.phase}; ratchet_attempt needs an approved run`)
    if (s.pending) return fail("a measurement is running; wait for its gate message")
    if (s.pausedSinceMs !== null) return fail("the run is paused; /ratchet resume continues it")
    // The ledger holds analyzer turns and discarded executions too: a cap counts them before the next launch.
    const spend = this.runSpend(c)
    const stop = evaluateStop({ ...this.stopState(s, c), spentUsd: spend.usd, unpricedModels: spend.unpriced }, c.stop)
    if (stop.stop || s.stopped.length > 0) return fail(`A stop rule fired: ${[...s.stopped, ...stop.fired].map((f) => f.rule).join(", ")}. Call ratchet_finish.`)
    if (s.finishRequested) return fail("finish was requested; call ratchet_finish")
    const ws = this.ws(s)
    const files = changedFiles(ws, s.best.sha)
    if (files.length === 0) return fail("no change to attempt: the worktree matches the best commit")
    const paths = checkChangePaths(files, c.changePaths)
    if (!paths.ok) return fail(`The diff touches files outside the change paths: ${paths.outside.join(", ")}. Change paths: ${c.changePaths.join(", ")}. Revert those files and attempt again.`)

    const n = s.nextN
    const variant = `v${n}`
    const sha = commitAttempt(ws, `ratchet ${variant}: ${input.summary}`)
    // Commit hooks can add files: the committed tree, not the worktree scan, is what gets measured and kept.
    const committedList = committedFiles(ws, s.best.sha, sha)
    const committed = checkChangePaths(committedList, c.changePaths)
    if (!committed.ok) {
      resetToBest(ws, s.best.sha)
      return fail(`Attempt refused: the commit touches files outside the change paths: ${committed.outside.join(", ")}. Change paths: ${c.changePaths.join(", ")}. The best commit was restored and nothing was measured.`)
    }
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
      diffFiles: committedList,
      ...this.diffLines(s, s.best.sha, sha),
      finishedAtMs: 0,
    })
    const arms: Pending["arms"] = []
    const parentIsBaseline = s.best.sha === s.baseline.sha
    // A stale parent has no validated estimate: it is measured afresh in this round, even without interleaving, and only those rows gate the contender.
    const staleParent = s.frontier !== undefined && memberById(s.frontier, s.frontier.parentId)?.stale === true
    const parentArmed = k.interleave || staleParent
    if (parentArmed) arms.push({ role: "parent", variant: `${s.best.variant}@${n}`, sha: s.best.sha })
    arms.push({ role: "candidate", variant, sha })
    // The scheduled baseline refresh is skipped only when a fresh parent arm (the baseline measured in this round) stands in for it.
    if (remeasuresBaselineInRound(k, n) && !(parentIsBaseline && parentArmed)) arms.push({ role: "baseline", variant: `baseline@${n}`, sha: s.baseline.sha })
    const err = this.launch(s, c, k, { kind: "round", n, arms, reps: k.reps, reruns: 0, interleave: k.interleave })
    if (err) {
      // Nothing launched: the attempt is withdrawn, so the run is not stuck on a round that never started.
      const back = this.state()
      back.rounds = back.rounds.filter((r) => r.n !== n)
      back.nextN = n
      this.save(back)
      resetToBest(ws, s.best.sha)
      return fail(`${err} The attempt ${variant} was withdrawn; apply the change again after the approval.`)
    }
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
    const bestRows = this.rows(this.measuredName(s, s.best.variant)).filter((r) => only.has(r.case))
    const traces: string[] = []
    for (const caseId of train) {
      const base = join(this.dir, this.measuredName(s, s.best.variant), "out", c.batch ? "_batch" : caseSegment(caseId))
      if (!existsSync(base)) continue
      for (const rep of readdirSync(base)) {
        // The latest execution of a rep holds the output that the gate saw.
        const attempts = readdirSync(join(base, rep)).filter((n) => /^\d+$/.test(n)).sort((x, y) => Number(x) - Number(y))
        const last = attempts[attempts.length - 1]
        if (last === undefined) continue
        for (const name of ["trace.json", "trace"]) if (existsSync(join(base, rep, last, name))) traces.push(join(base, rep, last, name))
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
      // Only ids and variants: the estimates come from the test split, which the analyzer must not see.
      ...(s.frontier ? { frontier: { parent: s.frontier.parentId, members: s.frontier.members.map((m) => ({ id: m.id, variant: m.variant })) } } : {}),
    }
    return ok(JSON.stringify(view, null, 2), view)
  }

  // ------------------------------------------------------------------ gate

  /** Cases whose rows give a member's point estimate: the test split, else all cases. */
  private evalCases(s: RunState, c: RunConfig): readonly string[] {
    return s.split?.test ?? c.cases
  }

  private targetSpecs(c: RunConfig): { name: string; direction: "higher" | "lower" }[] {
    return c.metrics.filter((m) => m.role === "target").map((m) => ({ name: m.name, direction: m.direction }))
  }

  /** The variant whose rows hold the latest measurement of `variant`: a frontier member's re-measurement, else itself. */
  private measuredName(s: RunState, variant: string): string {
    return s.frontier?.members.find((m) => m.variant === variant)?.measured ?? variant
  }

  private settings(s: RunState, c: RunConfig, k: RigorKnobs, interleaved: boolean, baselineInterleaved = interleaved): GateSettings {
    return {
      metrics: c.metrics.map((m) => ({ name: m.name, role: m.role, direction: m.direction })),
      cases: c.cases,
      split: s.split,
      intervals: k.intervals,
      level: k.level,
      minEffectFraction: k.minEffectFraction,
      interleaved,
      baselineInterleaved,
      budgets: s.budgets,
    }
  }

  private runSpend(c: RunConfig): { usd: number; unpriced: string[] } {
    return scanRunSpend(this.dir, this.book(c))
  }

  /**
   * Tick: gate a finished measurement and return the wake that reports it. A gate waits while the run is
   * paused or holds no approval. The worker enforces the wall and spend caps itself; this only writes the
   * stop file as well and notices a lost worker.
   */
  poll(): Wake | null {
    let s: RunState
    try {
      s = this.state()
    } catch {
      return null
    }
    if (s.wake) return s.wake
    const p = s.pending
    const stoppedForPause = (): boolean => {
      if (!p?.suspend || p.suspended || !readDone(p.doneFile)?.stopped) return false
      p.suspended = true
      this.save(s)
      return true
    }
    if (s.pausedSinceMs !== null) {
      stoppedForPause()
      return null
    }
    if (!p) return null
    if (this.needsApproval(s)) return null
    const c = this.config()
    if (p.suspended || stoppedForPause()) return this.relaunchSuspended(s, c)
    const done = readDone(p.doneFile)
    if (!done) {
      const stop = evaluateStop({ ...this.stopState(s, c), spentUsd: this.runSpend(c).usd }, c.stop)
      if (!p.stopRequested && stop.fired.some((f) => f.rule === "max_wall" || f.rule === "max_usd")) {
        writeFileSync(p.stopFile, "stop\n")
        p.stopRequested = true
        this.save(s)
      }
      const age = this.deps.now() - p.startedAtMs
      if (p.pid !== undefined && !isAlive(p.pid) && age > 1000) {
        // The worker died without a completion file. Gate what it wrote; missing slots rerun.
        return this.complete(s, c, { stopped: false, lost: true, error: "the worker exited without a result" })
      }
      if (p.pid === undefined && age > NO_PID_GRACE_MS) return this.complete(s, c, { stopped: false, lost: true, error: "the worker never started (no process id)" })
      return null
    }
    return this.complete(s, c, { stopped: done.stopped, lost: !done.ok, error: liveGroupHint(done.error), atMs: done.finishedAtMs > 0 ? done.finishedAtMs : undefined })
  }

  private backToBranch(s: RunState): void {
    try {
      restoreBranch(this.ws(s))
    } catch {
      // Already on the branch, or not a run worktree: the later reset reports the problem.
    }
  }

  /** Save `message` with the transition in `s` (the caller saves), so a crash cannot strand or lose it. */
  private setWake(s: RunState, message: string): Wake {
    s.wake = { id: randomUUID(), message, at: this.deps.now() }
    return s.wake
  }

  /** The session has the wake: forget it. A stale id is ignored. */
  ackWake(id: string): void {
    const s = this.state()
    if (s.wake?.id !== id) return
    s.wake = null
    this.save(s)
  }

  private complete(s: RunState, c: RunConfig, how: { stopped: boolean; lost: boolean; error?: string; atMs?: number }): Wake | null {
    const p = s.pending as Pending
    const k = this.knobs(c)
    // A worker that died mid-measurement leaves the run worktree detached at an arm's commit.
    this.backToBranch(s)
    const spend = this.runSpend(c)
    const spentBefore = s.spend.usd
    s.spend = { usd: spend.usd, unpricedModels: spend.unpriced }

    // A round that ran past a cap is discarded, whether or not the worker noticed in time.
    const capped = evaluateStop({ ...this.stopState(s, c, how.atMs), spentUsd: spend.usd }, c.stop).fired.some((f) => f.rule === "max_wall" || f.rule === "max_usd" || f.rule === "unpriced_model")
    if (how.stopped || capped) return this.discard(s, c, p)

    const reps = p.expectedReps
    const slotsOf = () => expected(c.cases, reps)
    const missingBy = new Map(p.arms.map((a) => [a.variant, missingForRows(slotsOf(), this.rows(a.variant), this.scoredMetrics(c))] as const))
    const missingArms = p.arms.filter((a) => (missingBy.get(a.variant) ?? []).length > 0)
    const rerunKind = p.rerunKind

    if (p.kind === "baseline") {
      if (missingArms.length > 0) return this.retry(s, c, k, p, missingArms, how)
      s.baseline.measured = true
      s.phase = "running"
      s.pending = null
      if (c.policy === "frontier") {
        s.frontier = seedFrontier(s.baseline.sha, pointEstimate(this.rows("baseline"), this.evalCases(s, c), this.targetSpecs(c)), randomBytes(4).readUInt32LE())
        syncMemberBranches(s.repo, s.run, s.frontier)
      }
      const means = Object.fromEntries(c.metrics.filter((m) => m.role !== "gate").map((m) => [m.name, this.mean(this.rows("baseline"), m.name)]))
      return this.finishGate(s, c, `Baseline measured: ${JSON.stringify(means)}. Split: ${s.split ? `${s.split.train.length} train, ${s.split.test.length} test` : "none"}. Start round ${s.nextN}: ratchet_train_view, analyzer, apply, ratchet_attempt.`)
    }

    if (p.kind === "remeasure") {
      if (missingArms.length > 0 && p.reruns < MAX_RESUME_RERUNS) return this.retry(s, c, k, p, missingArms, how)
      return this.finishRemeasure(s, c, p, new Set(missingArms.map((a) => a.variant)))
    }

    const round = s.rounds.find((r) => r.n === p.n) as RoundRecord
    if (missingArms.length > 0 && p.reruns < MAX_RESUME_RERUNS) return this.retry(s, c, k, p, missingArms, how)

    const candidate = this.rows(p.variant)
    const parentArm = p.arms.find((a) => a.role === "parent")
    const baseArm = p.arms.find((a) => a.role === "baseline")
    // When the best is the baseline, the parent arm is the baseline measured in this very round.
    const parentIsBaseline = parentArm !== undefined && parentArm.sha === s.baseline.sha
    const reference = parentArm ? this.rows(parentArm.variant) : this.rows(this.measuredName(s, s.best.variant))
    const freshBaseline = baseArm ?? (parentIsBaseline ? parentArm : undefined)
    const baseline = freshBaseline ? this.rows(freshBaseline.variant) : this.rows("baseline")
    // A rerun of missing slots ran in a separate job, not in the interleaved block, so its rows are not paired.
    const paired = k.interleave && !p.resumed && !(p.reruns > 0 && rerunKind === "resume")
    const gs = this.settings(s, c, k, parentArm !== undefined && paired, freshBaseline !== undefined && paired)
    // A slot that any arm lacks cannot be compared: the reference and the baseline count as well as the candidate.
    const missingSet = new Map<string, Slot>()
    for (const slots of missingBy.values()) for (const m of slots) missingSet.set(`${m.case}\u0000${m.rep}`, m)
    const missing = [...missingSet.values()]
    const leaked = this.testTraces(p.variant)
    let decision: Decision
    const input = buildPolicyInput(gs, { candidate, reference, baseline, scheduled: slotsOf() }, missing, p.reruns > 0 && rerunKind === "double_reps" || round.reruns > 0 && rerunKind === "double_reps")
    if (leaked.length > 0) {
      decision = { action: "revert", reasons: [{ code: "gate_false", text: `test-case output holds traces: ${leaked.join(", ")}`, fromTest: false, redacted: "traces in test output" }], targets: [], guards: [], missingSlots: [] }
    } else decision = c.policy === "frontier" ? decideFrontier(input).decision : decideRatchet(input)

    if (decision.action === "rerun" && decision.rerun === "double_reps") {
      if (p.reruns >= 1) decision = { ...decision, action: "revert" }
      else return this.doubleReps(s, c, k, p, round)
    }
    if (decision.action === "rerun") {
      // Missing slots persist after the allowed resume reruns: the candidate cannot be scored.
      decision = { ...decision, action: "refused", reasons: [{ code: "missing_slots", text: `slots still missing after ${p.reruns} reruns${how.error ? ` (${how.error})` : ""}`, fromTest: false, redacted: "measurement incomplete" }] }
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
    let left: FrontierMember[] = []
    // A parent measured in this round's interleaved block, with every slot, is a fresher estimate than the stored one.
    const parentFresh =
      parentArm !== undefined && paired && (missingBy.get(parentArm.variant) ?? []).length === 0
        ? { values: pointEstimate(this.rows(parentArm.variant), this.evalCases(s, c), this.targetSpecs(c)), measured: parentArm.variant }
        : undefined
    if (s.frontier && c.policy === "frontier") left = this.frontierRound(s, c, round, candidate, parentFresh)
    else if (round.decision === "keep") {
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
    let message = this.gateMessage(s, round, input.guards.length > 0)
    if (s.frontier) {
      message += this.frontierLine(s.frontier, left)
      // Members are measured together every `remeasure_every` rounds, and once more before a finish that was asked for
      // during this measurement. A stop rule alone re-measures when the agent calls finish.
      const due = s.stopped.length === 0 && s.frontier.roundsSinceRemeasure >= frontierSettings(c).remeasureEvery
      if (s.frontier.members.length > 1 && s.frontier.roundsSinceRemeasure > 0 && (due || s.finishRequested)) {
        const err = this.startRemeasure(s, c, k)
        if (!err) {
          s.frontier.carry = message
          this.save(s)
          this.writeStatus()
          return null
        }
        message += ` Members were not re-measured: ${err}`
        if (s.finishRequested) s.frontier.remeasureNote = err
      }
    }
    return this.finishGate(s, c, message)
  }

  /**
   * End of a gate transition. A finish asked for during the measurement runs now, before the single write
   * that also holds the wake, so the transition, the finish and the message land together.
   */
  private finishGate(s: RunState, c: RunConfig, message: string): Wake {
    let text = message
    if (s.finishRequested && s.phase !== "finished") {
      const done = this.finalizeInto(s, c)
      // The outward steps run after this gate, once, without another command.
      const pick = this.pickDue(s)
      // The finish was cancelled while the measurement ran: the report stays local and nothing is picked or pushed.
      const cancelled = s.finishCancelled === true || this.deferredAbort?.signal.aborted === true
      // A live finish keeps its signal until the deferred publication takes it over.
      if (cancelled) this.deferredAbort = undefined
      if (!cancelled && (done.text.includes(FINISH_MORE) || pick)) {
        s.publishRequested = true
        this.publishOwned = true
      }
      if (cancelled) return this.finishGateWake(s, `${message} ${done.text.replace(FINISH_MORE, "")} The finish was cancelled: nothing will be picked or published.`)
      const more = done.text.includes(FINISH_MORE) ? " The final measurement and the pull request run next; the session wakes again with their result." : pick ? " The pick is asked next; the session wakes again with the result." : ""
      text = `${message} ${done.text.replace(FINISH_MORE, more)}${done.text.includes(FINISH_MORE) || !pick ? "" : more}`
    }
    return this.finishGateWake(s, text)
  }

  private finishGateWake(s: RunState, text: string): Wake {
    const wake = this.setWake(s, text)
    this.save(s)
    this.writeStatus()
    return wake
  }

  /** Target and guard metrics: each must have a value in every scored row of every compared arm. */
  private scoredMetrics(c: RunConfig): string[] {
    return c.metrics.filter((m) => m.role === "target" || m.role === "guard").map((m) => m.name)
  }

  private mean(rows: readonly ResultRow[], metric: string): number {
    const v = rows.flatMap((r) => (r.metrics[metric] === undefined ? [] : [r.metrics[metric] as number]))
    return v.length === 0 ? Number.NaN : v.reduce((a, b) => a + b, 0) / v.length
  }

  /**
   * Traces the runner found in the output of a case that is not a trace case (every test case): the gate
   * rejects such a variant. They come from the runner's own record, so the lookup uses its directories.
   */
  private testTraces(variant: string): string[] {
    return loadTraceFindings(this.dir, [variant]).map((f) => `${f.case}/${f.rep}/${f.path.split("/").pop()}`)
  }

  private gateMessage(s: RunState, r: RoundRecord, hasGuards: boolean): string {
    const deltas = r.targets.map((t) => `${t.name} ${t.delta > 0 ? "+" : ""}${Number(t.delta.toPrecision(3))}${t.lower !== null && t.upper !== null ? ` [${Number(t.lower.toPrecision(3))}, ${Number(t.upper.toPrecision(3))}]` : ""}`).join("; ")
    const guards = hasGuards ? ` Guards used: ${r.guards.map((g) => `${g.name} ${Math.round(g.used * 100)}%`).join(", ") || "n/a"}.` : ""
    const stop = s.stopped.length > 0 ? ` STOP: ${s.stopped.map((x) => `${x.rule} (${x.detail})`).join("; ")}. Call ratchet_finish.` : ` Next: round ${s.nextN}.`
    return `Round ${r.n} (${r.variant}) ${r.decision.toUpperCase()}${r.reruns > 0 ? ` after ${r.reruns} rerun${r.reruns === 1 ? "" : "s"}` : ""}: ${r.reasons.join("; ")}. Targets: ${deltas || "n/a"}.${guards} Best: ${s.best.variant}.${stop}`
  }

  /** One runner per distinct set of missing slots, so each arm reruns only its own. */
  private missingPlan(c: RunConfig, p: Pending, missingArms: Pending["arms"]): { variants: string[]; onlySlots: Slot[] }[] {
    const groups = new Map<string, { variants: string[]; onlySlots: Slot[] }>()
    for (const a of missingArms) {
      const slots = missingForRows(expected(c.cases, p.expectedReps), this.rows(a.variant), this.scoredMetrics(c))
      const sig = slots.map((m) => `${m.case}\u0000${m.rep}`).sort().join("|")
      const g = groups.get(sig)
      if (g) g.variants.push(a.variant)
      else groups.set(sig, { variants: [a.variant], onlySlots: slots })
    }
    // Name the variant on every slot: the runner skips a slot that already has a row unless it is named.
    return [...groups.values()].map((g) => ({ variants: g.variants, onlySlots: g.variants.flatMap((v) => g.onlySlots.map((m) => ({ ...m, variant: v }))) }))
  }

  /**
   * Run the slots some arm lacks. The job keeps its kind, its candidate and its arms, so the gate still
   * compares the original arms; each arm reruns only its own missing slots.
   */
  private retry(s: RunState, c: RunConfig, k: RigorKnobs, p: Pending, missingArms: Pending["arms"], how: { lost: boolean; error?: string }): Wake | null {
    if (p.reruns >= MAX_RESUME_RERUNS) {
      // The measurement cannot be scored: tell the agent instead of looping.
      s.pending = null
      return this.finishGate(s, c, `The ${p.kind} measurement could not be completed after ${p.reruns} reruns${how.lost ? " (the worker was lost)" : ""}${how.error ? `: ${how.error}` : ""}. Slots are still missing in ${missingArms.map((a) => a.variant).join(", ")}. Check the harness in ${join(this.dir, p.variant, "out")}, then call ratchet_approve again.`)
    }
    const err = this.launch(s, c, k, { kind: p.kind, n: p.n, arms: p.arms, reps: p.expectedReps, reruns: p.reruns + 1, interleave: k.interleave, plan: this.missingPlan(c, p, missingArms), rerunKind: "resume", resumed: true })
    if (err) {
      s.pending = null
      return this.finishGate(s, c, `The ${p.kind} measurement could not be restarted: ${err}`)
    }
    return null
  }

  private doubleReps(s: RunState, c: RunConfig, k: RigorKnobs, p: Pending, round: RoundRecord): Wake | null {
    round.reruns = p.reruns + 1
    const reps = p.expectedReps * 2
    const err = this.launch(s, c, k, { kind: p.kind, n: p.n, arms: p.arms, reps, reruns: p.reruns + 1, interleave: k.interleave, plan: [{ variants: p.arms.map((a) => a.variant), onlySlots: expected(c.cases, reps, p.expectedReps) }], rerunKind: "double_reps", resumed: p.resumed })
    if (err) {
      s.pending = null
      return this.discard(s, c, p, `could not restart the measurement: ${err}`)
    }
    return null
  }

  /** A stop rule fired during the measurement, or the run was stopped: no new execution launches, and the round is discarded. */
  private discard(s: RunState, c: RunConfig, p: Pending, why?: string): Wake {
    const ws = this.ws(s)
    if (p.kind === "round") s.rounds = s.rounds.filter((r) => r.n !== p.n)
    if (p.kind !== "baseline") resetToBest(ws, s.best.sha)
    const carried = p.kind === "remeasure" ? s.frontier?.carry : undefined
    if (s.frontier) s.frontier.carry = undefined
    s.pending = null
    const stop = evaluateStop({ ...this.stopState(s, c), spentUsd: this.runSpend(c).usd }, c.stop)
    s.stopped = stop.fired.map((f) => ({ rule: f.rule, detail: f.detail }))
    s.overshootUsd = stop.overshootUsd
    s.spend.usd = this.runSpend(c).usd
    return this.finishGate(s, c, `${carried ? `${carried} ` : ""}${p.kind === "remeasure" ? "The re-measurement" : `Round ${p.n}`} was discarded: ${why ?? (`${s.stopped.map((x) => x.rule).join(", ") || "stopped"} fired during the measurement`)}. Call ratchet_finish.`)
  }

  // ------------------------------------------------------------------ status, pause, finish

  reportInput(s: RunState, c: RunConfig, result: ResultSummary | null, finalResult: ResultSummary | null, extra: Pick<ReportInput, "finalStatus" | "notes"> = {}): ReportInput {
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
      ...extra,
      stalls: s.stalls,
      stopped: s.stopped,
      overshootUsd: s.overshootUsd,
      spendUsd: s.spend.usd,
      paused: s.pausedSinceMs !== null,
      elapsedMs: activeElapsedMs({ startedAtMs: s.startedAtMs, nowMs: this.deps.now(), pausedMs: s.pausedMs, pausedSinceMs: s.pausedSinceMs }),
      ...(s.frontier ? { frontier: this.frontierReport(s, c, k, s.frontier) } : {}),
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
      `phase: ${s.phase}${s.pausedSinceMs !== null ? " (paused)" : ""}${this.needsApproval(s) ? " (waiting for the user's approval in this session)" : ""}${s.pending ? `, measuring ${s.pending.variant} (${s.pending.kind})` : ""}`,
      `worktree: ${s.worktree}`,
      `run dir: ${this.dir}`,
      `stop rules: plateau ${s.frontier ? s.frontier.roundsWithoutNewMember : s.revertsInRow}/${c.stop.plateau}, rounds ${s.rounds.length}/${c.stop.maxRounds}, spend ${s.spend.usd.toFixed(4)}${c.stop.maxUsd === null ? "" : `/${c.stop.maxUsd}`} USD${stop.stop ? `, FIRED: ${stop.fired.map((f) => f.rule).join(", ")}` : ""}`,
      `budgets: ${JSON.stringify(s.budgets)}`,
    ]
    return ok(`${head.join("\n")}\n\n${md}`, { phase: s.phase, best: s.best, rounds: s.rounds.length, stopped: s.stopped })
  }

  pause(): Outcome {
    const s = this.state()
    if (s.pausedSinceMs === null) s.pausedSinceMs = this.deps.now()
    const p = s.pending
    if (p && !p.suspended && !readDone(p.doneFile)) {
      // The worker stops launching and aborts what runs, so nothing is measured while the run is paused.
      writeFileSync(p.stopFile, "pause\n")
      p.suspend = true
    }
    this.save(s)
    return ok(`Run ${s.run} paused.${p ? " The running measurement stops; /ratchet resume runs its missing slots." : ""}`)
  }

  resume(): Outcome {
    const s = this.state()
    if (s.pausedSinceMs !== null) {
      s.pausedMs += Math.max(0, this.deps.now() - s.pausedSinceMs)
      s.pausedSinceMs = null
    }
    this.save(s)
    // A suspended measurement restarts from the next poll, once the run holds an approval.
    return ok(`Run ${s.run} resumed.${this.needsApproval(s) ? ` ${APPROVAL_LOST}` : ""}`)
  }

  /** Restart the measurement that `/ratchet pause` stopped: the missing slots of each arm, the same job. */
  private relaunchSuspended(s: RunState, c: RunConfig): Wake | null {
    const p = s.pending as Pending
    const k = this.knobs(c)
    const missingArms = p.arms.filter((a) => missingForRows(expected(c.cases, p.expectedReps), this.rows(a.variant), this.scoredMetrics(c)).length > 0)
    if (missingArms.length === 0) {
      // The worker had finished every slot: nothing to run, gate it.
      return this.complete(s, c, { stopped: false, lost: false })
    }
    // The pause is not a failure: the rerun count stays.
    const err = this.launch(s, c, k, { kind: p.kind, n: p.n, arms: p.arms, reps: p.expectedReps, reruns: p.reruns, interleave: k.interleave, plan: this.missingPlan(c, p, missingArms), rerunKind: p.rerunKind, resumed: true })
    if (err) {
      s.pending = null
      return this.finishGate(s, c, `The ${p.kind} measurement could not be restarted after the pause: ${err}`)
    }
    return null
  }

  /** Compare the best variant with the baseline on the test split (or all cases), or on `over` rows and cases. */
  private resultOf(s: RunState, c: RunConfig, k: RigorKnobs, over?: { cases: readonly string[]; cand: ResultRow[]; base: ResultRow[] }): ResultSummary | null {
    if (s.best.variant === "baseline") return null
    const cases = over?.cases ?? s.split?.test ?? c.cases
    const cand = over?.cand ?? this.rows(this.measuredName(s, s.best.variant))
    const base = over?.base ?? this.rows("baseline")
    const targets = this.deltasVs(c, k, cand, base, cases, over ? cases.length === 1 : c.cases.length === 1)
    return { scope: over ? "all" : s.split ? "test" : "all", targets }
  }

  /** Each target of `cand` against `base` over `cases`, with the interval when the rigor has intervals. */
  private deltasVs(c: RunConfig, k: RigorKnobs, cand: readonly ResultRow[], base: readonly ResultRow[], cases: readonly string[], singleCase: boolean): TargetDelta[] {
    return c.metrics
      .filter((m) => m.role === "target")
      .map((m) => {
        const cmp = comparisonFor(m.direction, m.name, cand, base, cases, { singleCase, interleaved: false })
        const ci = k.intervals && hasInterval(cmp) ? confidenceInterval(cmp, k.level) : null
        const minEffect = k.minEffectFraction * Math.abs(this.mean(base, m.name))
        // The values differ by rounding only when they sit within the scale-aware tolerance of the measurements that produced them.
        const verdict = targetVerdict(ci, cmp.mean, minEffect, cmp.scale)
        return { name: m.name, verdict, delta: cmp.mean, lower: ci?.lower ?? null, upper: ci?.upper ?? null }
      })
  }

  finish(): Outcome {
    const s = this.state()
    const c = this.config()
    // A fresh finish replaces an earlier cancelled one.
    if (s.finishCancelled) {
      s.finishCancelled = false
      this.save(s)
    }
    if (s.phase === "finished") return ok(`The run is already finished. Report: ${reportPath(this.worktree, this.run)}`)
    if (s.pending && this.needsApproval(s)) {
      // Nothing can gate the measurement without an approval: abandon it, so a stale pending job never blocks the run.
      const p = s.pending
      try {
        writeFileSync(p.stopFile, "abandoned\n")
      } catch {
        // The job directory is gone: nothing to stop.
      }
      if (p.kind === "round") s.rounds = s.rounds.filter((r) => r.n !== p.n)
      s.pending = null
    }
    if (s.pending) {
      s.finishRequested = true
      this.save(s)
      return ok("A measurement is running. The run finishes at its gate; the session wakes with the result and the finish.")
    }
    // Under the frontier policy the members are measured together once more before the frontier is final.
    const f = s.frontier
    if (f && s.phase === "running" && f.members.length > 1 && f.roundsSinceRemeasure > 0) {
      const err = this.startRemeasure(s, c, this.knobs(c))
      if (!err) {
        s.finishRequested = true
        this.save(s)
        return ok(`Re-measuring the ${f.members.length} frontier members before the finish. The run finishes at that gate; the session wakes with the result and the finish.`)
      }
      f.remeasureNote = err
    }
    const out = this.finalizeInto(s, c)
    this.save(s)
    this.writeStatus()
    return out
  }

  /** The report section for analyzer runs whose cost is unknown; empty when every cost was measured. */
  private unknownSpendWarning(s: RunState): string {
    const unknown = s.unknownSpend ?? []
    return unknown.length > 0 ? `\n## WARNING: unmeasured analyzer spend\n\nWARNING: the cost of analyzer run${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} could not be determined. The spend above is a lower bound.\n` : ""
  }

  /** Write the report, leave the branch at the best commit and mark the run finished. The caller saves `s`. */
  private finalizeInto(s: RunState, c: RunConfig): Outcome {
    const k = this.knobs(c)
    const ws = this.ws(s)
    this.backToBranch(s)
    // The run branch points at the suggested member until the user picks.
    const knee = s.frontier ? suggestedMember(s.frontier) : undefined
    if (knee) s.best = { variant: knee.variant, sha: knee.sha }
    resetToBest(ws, s.best.sha)
    // A background analyzer still running has an unknown cost: say so in the report instead of dropping it.
    for (const id of s.pendingAnalyzers ?? []) if (!(s.unknownSpend ?? []).includes(id)) s.unknownSpend = [...(s.unknownSpend ?? []), id]
    const warning = this.unknownSpendWarning(s)
    const report = buildReportMd(this.reportInput(s, c, this.resultOf(s, c, k), null)) + warning
    writeTextAtomic(reportPath(this.worktree, this.run), report)
    s.phase = "finished"
    s.finishedAtMs = this.deps.now()
    s.finishRequested = false
    const more = c.finalCases.length > 0 || c.pr !== "off" ? FINISH_MORE : ""
    return ok(`Run finished at ${s.best.variant} (${s.best.sha.slice(0, 10)}) on branch ${s.branch}. Report: ${reportPath(this.worktree, this.run)}.${more}`, { report: reportPath(this.worktree, this.run), branch: s.branch })
  }

  /**
   * Finish, then the outward steps: the final holdout measurement and the pull request. Both run the
   * approved command or write to the remote, so they need the approval this session holds. Without it
   * they are skipped and the report says so.
   */
  async finishAndPublish(signal?: AbortSignal, ctx?: DialogContext, channels?: ApprovalChannel[]): Promise<Outcome> {
    // One finish at a time: a second caller gets the first one's outcome, so the holdout and the pull request happen once.
    if (this.flight) return this.flight
    const abort = new AbortController()
    if (signal?.aborted) abort.abort()
    else signal?.addEventListener("abort", () => abort.abort(), { once: true })
    this.publishAbort = abort
    this.publishOwned = true
    const flight = this.finishThenPublish(abort.signal, ctx, channels).finally(() => {
      this.flight = undefined
      this.publishAbort = undefined
    })
    this.flight = flight
    return flight
  }

  private flight: Promise<Outcome> | undefined
  private publishAbort: AbortController | undefined
  /** The cancellation of a finish that is waiting for a measurement's gate: the gate starts no publication once it fired. */
  private deferredAbort: AbortController | undefined
  private persistFinishCancelled(): void {
    try {
      const s = this.state()
      if (s.finishRequested && s.phase !== "finished") {
        s.finishCancelled = true
        this.save(s)
      }
    } catch {
      // The run state is gone: nothing to persist.
    }
  }

  /** True once this instance itself asked for the outward steps. A reloaded instance never did: its predecessor's publication died with it. */
  private publishOwned = false

  /** Whether a finish with outward steps (holdout, push, pull request) is running. */
  publishing(): boolean {
    return this.flight !== undefined
  }

  /** Session shutdown: stop a running publication before its next outward step, and wait for it for at most `ms`. */
  async abortPublication(ms = 5000): Promise<void> {
    this.publishAbort?.abort()
    this.deferredAbort?.abort()
    const flight = this.flight
    if (!flight) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = new Promise<void>((r) => {
      timer = setTimeout(r, ms)
    })
    await Promise.race([flight.then(() => undefined, () => undefined), wait])
    clearTimeout(timer)
  }

  /**
   * The outward steps of a finish that was asked for during a measurement, once its gate has written the
   * report. Null when nothing is waiting or a finish is already running.
   */
  async publishIfRequested(signal?: AbortSignal, ctx?: DialogContext, channels?: ApprovalChannel[]): Promise<Outcome | null> {
    if (this.flight) return null
    let s: RunState
    try {
      s = this.state()
    } catch {
      return null
    }
    if (!s.publishRequested || s.phase !== "finished") return null
    if (s.published) {
      s.publishRequested = false
      this.save(s)
      return null
    }
    if (!this.publishOwned) {
      // A reloaded session: the approval died with the old one and the old publication was stopped, so nothing is resumed.
      return this.interruptedPublication()
    }
    // The finish that asked for this publication may still be live: its cancellation reaches the pick and the push.
    const origin = this.deferredAbort?.signal
    this.deferredAbort = undefined
    const joined = origin && signal ? AbortSignal.any([origin, signal]) : (origin ?? signal)
    return this.finishAndPublish(joined, ctx, channels)
  }

  /** A frontier with two or more members and no pick yet: the user is still to be asked. */
  private pickDue(s: RunState): boolean {
    const f = s.frontier
    return f !== undefined && !f.pick && f.members.length > 1
  }

  private async finishThenPublish(signal?: AbortSignal, ctx?: DialogContext, channels?: ApprovalChannel[]): Promise<Outcome> {
    // A canceled call schedules nothing: no re-measurement, no finish request, no pick.
    if (signal?.aborted) return this.interruptedPublication()
    const out = this.finish()
    if (!out.ok) return out
    const s = this.state()
    if (s.phase !== "finished") {
      // The finish waits for a gate: a cancellation from here on must reach that gate.
      this.deferredAbort = this.publishAbort
      // The cancellation must survive a reload: persist it when this finish is aborted before its gate.
      signal?.addEventListener("abort", () => this.persistFinishCancelled(), { once: true })
      return out
    }
    if (s.published) return ok(`${out.text}\n${this.publishedText(s)}`)
    // Until publication settles the run still spends: the marker is persisted and cleared when `published` is written.
    s.publishRequested = true
    this.save(s)
    // Aborted (session shutdown) before the pick: nobody is asked and nothing goes out.
    if (signal?.aborted) return this.interruptedPublication()
    let picked: Outcome
    try {
      picked = await this.pickMember(ctx, signal, channels)
    } catch (e) {
      // A rejected dialog or a pick file that cannot be written: the run must not keep spending or be retried forever.
      const cur = this.state()
      cur.publishRequested = false
      this.save(cur)
      return { ok: false, text: `pick failed: ${e instanceof Error ? e.message : String(e)}; nothing was published`, details: out.details }
    }
    if (signal?.aborted) return this.interruptedPublication()
    if (!picked.ok) {
      // The run branch is not where the user chose: nothing goes out until that is fixed.
      const stuck = this.state()
      stuck.publishRequested = false
      this.save(stuck)
      return { ok: false, text: `${out.text.replace(FINISH_MORE, "")}\n${picked.text}\nNothing was published.`, details: out.details }
    }
    const after = this.state()
    const open = after.frontier
    if (open && !open.pick && (open.members.length > 1 || open.members.some((m) => m.stale))) {
      // A multi-member result goes out only on an explicit choice of one member: the knee stays on the run branch, locally. A stale member never goes out on its own.
      after.publishRequested = false
      this.save(after)
      const why = open.unvalidated ? `${open.unvalidated}; the member refs are kept for recovery` : "no member was picked"
      return ok(`${out.text.replace(FINISH_MORE, "")}${picked.text ? `\n${picked.text}` : ""}\nNothing was published: ${why}. The report is local; pick a member and push its branch yourself.`, out.details)
    }
    let p: Outcome
    try {
      p = await this.publish(signal)
    } finally {
      // One cleanup on every exit (throw, abort, early return): until the push succeeds the pick is no consent.
      this.abandonPublication()
    }
    return { ok: p.ok, text: `${out.text.replace(FINISH_MORE, "")}${picked.text ? `\n${picked.text}` : ""}\n${p.text}`, details: { ...out.details, ...p.details } }
  }

  // ------------------------------------------------------------------ frontier

  /** The publication was stopped by a cancellation or a shutdown: clear the marker so a rerun starts clean, and say what the remote holds. */
  private interruptedPublication(): Outcome {
    this.abandonPublication()
    return fail(this.interruptedText())
  }

  /** What an interrupted publication left on the remote, as far as the run knows. */
  private interruptedText(): string {
    const pushed = this.state().pushedSha
    // An abort cannot stop a push that is already running: the remote state is what `pushedSha` records, or unknown.
    const where = pushed
      ? ` ${pushed.slice(0, 12)} was pushed before the interruption; open the pull request by hand, or finish again to open it.`
      : " No push was recorded; a push that was already running may still have reached the remote, so check the branch there before you push by hand."
    return `${PUBLICATION_INTERRUPTED}.${where}`
  }

  /** The one cleanup of a publication that did not push: clear the request marker and withdraw the pick. A published run keeps both as written. */
  private abandonPublication(): void {
    const cur = this.state()
    if (cur.published || cur.pushedSha) {
      if (cur.publishRequested) {
        cur.publishRequested = false
        this.save(cur)
      }
      return
    }
    // One save clears the request marker and withdraws the pick together.
    const f = cur.frontier
    if (f?.pick) {
      f.pickNote = `the pick of ${f.pick.id} was withdrawn by a cancellation; the user is asked again`
      f.pick = undefined
    }
    if (cur.publishRequested || f) {
      cur.publishRequested = false
      this.save(cur)
    }
  }

  /** The frontier state in one line for the gate message. */
  private frontierLine(f: FrontierState, left: readonly FrontierMember[]): string {
    const gone = left.length > 0 ? ` Left: ${left.map((m) => m.id).join(", ")}.` : ""
    const parent = f.members.find((m) => m.id === f.parentId)
    const refs = f.refNotes && f.refNotes.length > 0 ? ` Refs: ${f.refNotes.join("; ")}.` : ""
    return ` Frontier: ${f.members.map((m) => m.id).join(", ")}.${gone}${refs} Next parent: ${f.parentId}${parent ? ` (${parent.variant})` : ""}.`
  }

  /**
   * The gate of a round under the frontier policy, after the entry test. A contender joins when no member
   * dominates it; the member branches follow; the next parent is chosen and the worktree moves to it.
   * Returns the members that left the frontier.
   */
  private frontierRound(s: RunState, c: RunConfig, round: RoundRecord, candidate: readonly ResultRow[], parentFresh?: { values: number[]; measured: string }): FrontierMember[] {
    const f = s.frontier as FrontierState
    const cfg = frontierSettings(c)
    let left: FrontierMember[] = []
    let joined = false
    if (round.decision === "keep") {
      const j = addContender(f, cfg, { variant: round.variant, sha: round.sha, values: pointEstimate(candidate, this.evalCases(s, c), this.targetSpecs(c)), round: round.n }, parentFresh)
      left = j.left
      joined = j.joined
      if (joined) round.reasons.push(j.note)
      else {
        round.decision = "revert"
        round.reasons = [j.note, ...round.reasons]
        round.redacted = ["not kept"]
      }
    } else if (round.decision !== "refused") noteFailedChild(f)
    if (joined) {
      f.roundsWithoutNewMember = 0
      s.revertsInRow = 0
    } else if (round.decision !== "refused") {
      // A refused round (an incomplete measurement) gave no verdict on the child: it is no failed attempt of the parent and no plateau step.
      f.roundsWithoutNewMember++
      s.revertsInRow++
    }
    f.roundsSinceRemeasure++
    syncMemberBranches(s.repo, s.run, f, left)
    this.moveToParent(s, c)
    return left
  }

  /** Choose the parent of the next candidate and put the run worktree on it. `best` follows the parent. */
  private moveToParent(s: RunState, c: RunConfig): void {
    const f = s.frontier as FrontierState
    const parent = chooseParent(f, frontierSettings(c))
    s.best = { variant: parent.variant, sha: parent.sha }
    resetToBest(this.ws(s), parent.sha)
  }

  /** Measure every member again, together. Returns an error text, or null when the job runs. */
  private startRemeasure(s: RunState, c: RunConfig, k: RigorKnobs): string | null {
    const f = s.frontier as FrontierState
    const n = s.rounds.length
    const arms: Pending["arms"] = f.members.map((m) => ({ role: "member", variant: `${m.variant}@r${n}`, sha: m.sha }))
    return this.launch(s, c, k, { kind: "remeasure", n, arms, reps: k.reps, reruns: 0, interleave: k.interleave })
  }

  /** The gate of a re-measurement: new estimates, then the rebuild of the frontier and a new parent. */
  private finishRemeasure(s: RunState, c: RunConfig, p: Pending, missing: ReadonlySet<string>): Wake {
    const f = s.frontier as FrontierState
    const cases = this.evalCases(s, c)
    const fresh = new Map<string, { measured: string; values: number[] }>()
    const infeasible = new Map<string, string>()
    const baseArm = p.arms.find((a) => a.variant === `baseline@r${p.n}`)
    const freshBase = baseArm !== undefined && !missing.has(baseArm.variant)
    const baseRows = this.rows(freshBase ? (baseArm as { variant: string }).variant : "baseline")
    // Pair only when baseline and member ran in the same interleaved block: no retried or resumed slots, and the configured interleave.
    const paired = freshBase && this.knobs(c).interleave && !p.resumed && p.reruns === 0
    const gsp = this.settings(s, c, this.knobs(c), paired)
    for (const m of f.members) {
      const variant = `${m.variant}@r${p.n}`
      if (!p.arms.some((a) => a.variant === variant)) continue
      if (missing.has(variant)) continue
      const rows = this.rows(variant)
      const values = pointEstimate(rows, cases, this.targetSpecs(c))
      const leaked = this.testTraces(variant)
      const why = leaked.length > 0 ? `test-case output holds traces: ${leaked.join(", ")}` : this.remeasureProblem(gsp, rows, baseRows, values, p, freshBase && variant === baseArm?.variant)
      if (why) infeasible.set(m.id, why)
      else fresh.set(m.id, { measured: variant, values })
    }
    const incomplete = new Set(f.members.filter((m) => missing.has(`${m.variant}@r${p.n}`)).map((m) => m.id))
    const left = applyRemeasure(f, frontierSettings(c), fresh, infeasible, incomplete)
    const problems = syncMemberBranches(s.repo, s.run, f, left)
    s.pending = null
    this.moveToParent(s, c)
    const stop = evaluateStop(this.stopState(s, c), c.stop)
    s.stopped = stop.fired.map((x) => ({ rule: x.rule, detail: x.detail }))
    s.overshootUsd = stop.overshootUsd
    const carried = f.carry ? `${f.carry} ` : ""
    f.carry = undefined
    const skipped = missing.size > 0 ? ` ${missing.size} member(s) kept their older estimate: slots were missing.` : ""
    const bad = infeasible.size > 0 ? ` Not feasible or incomplete after re-measurement, so they never dominate: ${[...infeasible].map(([id, why]) => `${id} (${why})`).join("; ")}.` : ""
    const refs = problems.length > 0 ? ` Refs: ${problems.join("; ")}.` : ""
    const unvalidated = f.unvalidated ? ` ${f.unvalidated}: no member is recommended or published; the member refs are kept for recovery.` : ""
    const note = `Re-measured ${fresh.size} member(s) together.${skipped}${bad}${unvalidated} Frontier: ${f.members.map((m) => m.id).join(", ")}.${left.length > 0 ? ` Left: ${left.map((m) => m.id).join(", ")}.` : ""}${refs} Next parent: ${f.parentId}.`
    return this.finishGate(s, c, `${carried}${note}${s.stopped.length > 0 ? ` STOP: ${s.stopped.map((x) => x.rule).join(", ")}. Call ratchet_finish.` : ""}`)
  }

  /** Why a re-measured member cannot count: a gate fails, a guard is over its budget, or a target has no data. Undefined when it can. */
  private remeasureProblem(gs: GateSettings, rows: readonly ResultRow[], baseRows: readonly ResultRow[], values: readonly number[], p: Pending, selfContrast = false): string | undefined {
    if (values.some((v) => !Number.isFinite(v))) return "target data missing"
    if (gateFailures(rows, gs).length > 0) return "a gate failed"
    // A complete baseline against itself has a contrast of zero: no guard can be over budget.
    if (selfContrast) return undefined
    const input = buildPolicyInput(gs, { candidate: rows, reference: baseRows, baseline: baseRows, scheduled: expected(gs.cases, p.expectedReps) }, [], true)
    const over = decideFrontier(input).decision.guards.filter((g) => !g.check.ok || !g.check.within).map((g) => g.name)
    return over.length > 0 ? `guard over budget: ${over.join(", ")}` : undefined
  }

  private frontierReport(s: RunState, c: RunConfig, k: RigorKnobs, f: FrontierState): FrontierReport {
    const cfg = frontierSettings(c)
    const cases = this.evalCases(s, c)
    const base = this.rows("baseline")
    const knee = suggestedMember(f)
    return {
      cap: cfg.cap,
      parent: cfg.parent,
      remeasureEvery: cfg.remeasureEvery,
      scope: s.split ? "test" : "all",
      members: f.members.map((m) => ({
        id: m.id,
        variant: m.variant,
        sha: m.sha,
        branch: memberBranch(s.run, m.id),
        round: m.round,
        targets: this.deltasVs(c, k, this.rows(m.measured), base, cases, cases.length === 1),
        suggested: knee?.id === m.id,
        picked: f.pick?.id === m.id,
        ...(m.stale ? { stale: true } : {}),
      })),
      retired: f.retired.map((r) => ({ id: r.id, variant: r.variant, reason: r.reason })),
      pick: f.pick ?? null,
      pickNote: f.pickNote ?? null,
      remeasureNote: f.remeasureNote ?? null,
    }
  }

  /**
   * The user's pick, through the approval channel of the setup (Inbox first, the pi dialog as its fallback).
   * Only a structured choice of a member id picks: the Inbox options are the ids, and the dialog is a select of
   * ids. Approve, revision text, Abort or no UI pick nothing and the run branch stays at the suggested member.
   * The pick is recorded only after the run branch tip equals the member's commit. `ok` is false when the move failed.
   */
  private async pickMember(ctx: DialogContext | undefined, signal?: AbortSignal, channels?: ApprovalChannel[]): Promise<{ ok: boolean; text: string }> {
    const s = this.state()
    const f = s.frontier
    if (!f || f.pick || f.members.length < 2) return { ok: true, text: "" }
    const c = this.config()
    const knee = suggestedMember(f)
    if (!knee) return { ok: true, text: "" }
    const targets = this.targetSpecs(c)
    const cases = this.evalCases(s, c)
    const rows = f.members
      .filter((m) => !m.stale)
      .map((m) => ({
      id: m.id,
      variant: m.variant,
      sha: m.sha,
      branch: memberBranch(s.run, m.id),
      round: m.round,
      estimates: targets.map((t) => this.mean(this.rows(m.measured).filter((r) => cases.includes(r.case)), t.name)),
      suggested: m.id === knee.id,
    }))
    const packet = pickPacket(s.run, targets.map((t) => t.name), rows)
    let note = "no UI to ask the user"
    let chosen: { member: FrontierMember; channel: string } | undefined
    if (ctx) {
      const result = await requestApproval({
        ctx,
        packet,
        frozen: { files: {}, combined: "" },
        held: null,
        channels: channels ?? [this.approvalChannel(ctx, join(this.dir, "pick.md"))],
        signal,
      })
      if (result.status === "chosen") {
        const member = memberById(f, result.member)
        if (member?.stale) note = `the answer through ${result.channel} named ${member.id}, whose estimate is stale`
        else if (member) chosen = { member, channel: result.channel }
        else note = `the answer through ${result.channel} named no member of the frontier`
      } else if (result.status === "abort") note = `the user declined to pick through ${result.channel}`
      else note = `the answer${"channel" in result ? ` through ${result.channel}` : ""} was not a choice of one member`
    }
    const fresh = this.state()
    const g = fresh.frontier as FrontierState
    if (chosen) {
      const moved = this.moveBranchTo(fresh, chosen.member.sha)
      if (moved !== undefined) {
        g.pickNote = `the run branch could not be moved to ${chosen.member.id}: ${moved}`
        this.save(fresh)
        return { ok: false, text: `The pick of ${chosen.member.id} was not recorded: ${g.pickNote}.` }
      }
      g.pick = { id: chosen.member.id, channel: chosen.channel }
      fresh.best = { variant: chosen.member.variant, sha: chosen.member.sha }
      this.save(fresh)
      return { ok: true, text: `Frontier pick: ${chosen.member.id} (${memberBranch(s.run, chosen.member.id)}) through ${chosen.channel}. The run branch ${s.branch} points at it.` }
    }
    g.pickNote = note
    this.save(fresh)
    return { ok: true, text: `No member was picked (${note}). The run branch ${s.branch} stays at the suggested member ${knee.id}.` }
  }

  /** Reset the run branch to `sha` and check its tip. Returns why it failed, or undefined. */
  private moveBranchTo(s: RunState, sha: string): string | undefined {
    try {
      resetToBest(this.ws(s), sha)
      const tip = git(s.repo, ["rev-parse", "--verify", `refs/heads/${s.branch}^{commit}`])
      return tip === sha ? undefined : `the branch is at ${tip.slice(0, 10)}`
    } catch (e) {
      return (e as Error).message.split("\n")[0]
    }
  }

  private publishedText(s: RunState): string {
    const p = s.published
    if (!p) return ""
    return `${p.finalNote}\nPull request: ${p.pr.status}${p.pr.url ? ` ${p.pr.url}` : ""} (${p.pr.detail})`
  }

  /**
   * The final holdout measurement and the pull request. Both run the approved command or write to the
   * remote, so both need the approval this session holds, and the approved setup must still be what is on
   * disk: `launchBlocker` rechecks the config, the baseline, the worktree and the frozen files.
   */
  private async publish(signal?: AbortSignal): Promise<Outcome> {
    const s = this.state()
    const blocked = this.launchBlocker(s)
    const approved = blocked === undefined ? this.approvedRun() : undefined
    const c = approved?.config ?? this.diskConfig()
    const k = this.knobs(c)
    if (signal?.aborted) return fail(this.interruptedText())
    let finalResult: ResultSummary | null = null
    let finalStatus: ReportInput["finalStatus"]
    if (c.finalCases.length > 0) {
      if (!approved) finalStatus = { state: "skipped", note: `final_cases were not measured: ${blocked}` }
      else if (s.best.variant === "baseline") finalStatus = { state: "skipped", note: "final_cases were not measured: no change was kept." }
      else {
        try {
          const m = await this.measureFinal(s, c, k, approved, signal)
          finalResult = m.result
          finalStatus = m.status
        } catch (e) {
          finalStatus = { state: "inconclusive", note: `final_cases could not be measured: ${(e as Error).message}` }
        }
      }
    }
    const cur = this.state()
    // Never push after an abort: the session is shutting down.
    if (signal?.aborted) return fail(this.interruptedText())
    const writeReport = (notes: string[]): string => {
      const text = buildReportMd(this.reportInput(cur, c, this.resultOf(cur, c, k), finalResult, { finalStatus, notes })) + this.unknownSpendWarning(cur)
      writeTextAtomic(reportPath(this.worktree, this.run), text)
      return text
    }
    const report = writeReport([])
    if (signal?.aborted) return fail(this.interruptedText())
    let pr: NonNullable<RunState["published"]>["pr"]
    if (c.pr === "off") pr = { status: "off", detail: "pr is off in the run config" }
    else if (!approved) pr = { status: "skipped", detail: `${blocked}; open the pull request from the run branch` }
    else if (this.launchBlocker(this.state()) !== undefined) {
      // The holdout ran for a while: the config, a frozen file or the baseline may have changed since the check above.
      pr = { status: "skipped", detail: `${this.launchBlocker(this.state())}; the approved setup no longer holds, so nothing was pushed. Open the pull request from the run branch` }
    } else if (s.frontier && this.branchTip(s) !== this.state().best.sha) {
      // The holdout detached the worktree for a while: the branch must still be at the commit that was picked and measured.
      pr = { status: "skipped", detail: `the branch ${s.branch} is no longer at the picked commit ${this.state().best.sha.slice(0, 10)} (it is at ${(this.branchTip(s) ?? "unknown").slice(0, 10)}); nothing was pushed. Open the pull request from the member ref` }
    } else {
      pr = openPullRequest({
        repo: s.worktree,
        branch: s.branch,
        base: s.baseBranch ?? this.defaultBranch(s),
        title: `ratchet: ${c.goal || s.run}`,
        report,
        mode: c.pr,
        runner: this.deps.runCmd ?? execRunner,
        forge: this.deps.forge,
        forgeRepo: this.deps.forgeRepo,
        approvedDestination: approved.destination ?? null,
        sha: this.state().best.sha,
        onPushed: () => {
          // Record the push before any report rewrite or later failure: from here the pick is never revoked.
          const pushedState = this.state()
          pushedState.pushedSha = this.state().best.sha
          this.save(pushedState)
        },
      })
    }
    // The report keeps what finish did and could not do, so a skipped or failed step is on record.
    if (pr.status !== "off") writeReport([`Pull request: ${pr.status}${pr.url ? ` ${pr.url}` : ""} (${pr.detail})`])
    const fresh = this.state()
    fresh.published = { finalNote: finalStatus?.note ?? "No final_cases were supplied.", pr }
    fresh.publishRequested = false
    this.save(fresh)
    return { ok: pr.status !== "failed", text: this.publishedText(fresh), details: { pr } }
  }

  /** The commit the run branch points at, or undefined when it cannot be read. */
  private branchTip(s: RunState): string | undefined {
    try {
      return git(s.repo, ["rev-parse", "--verify", `refs/heads/${s.branch}^{commit}`])
    } catch {
      return undefined
    }
  }

  private defaultBranch(s: RunState): string {
    try {
      return git(s.repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, "")
    } catch {
      return "main"
    }
  }

  /**
   * Measure the baseline and the result on `final_cases`, once, at finish (spec: Report). It runs under the
   * same wall and spend limits as a round, checks the approved inputs at every checkout, and reports an
   * estimate only when every slot, target and gate of both arms is complete.
   */
  private async measureFinal(s: RunState, c: RunConfig, k: RigorKnobs, approved: ApprovedSnapshot, signal?: AbortSignal): Promise<{ result: ResultSummary | null; status: NonNullable<ReportInput["finalStatus"]> }> {
    const ws = this.ws(s)
    const now = (): number => this.deps.now()
    const elapsed = activeElapsedMs({ startedAtMs: s.startedAtMs, nowMs: now(), pausedMs: s.pausedMs, pausedSinceMs: s.pausedSinceMs })
    const caps: Caps = { stopFile: join(this.dir, "final.stop"), runDir: this.dir, limits: { deadlineAtMs: now() + Math.max(0, c.stop.maxWallMs - elapsed), maxUsd: c.stop.maxUsd, prices: this.priceTable(c) }, registry: this.deps.registry }
    const meter = spendMeterFor(caps)
    const already = capReason(caps, now(), meter)
    if (already) return { result: null, status: { state: "skipped", note: `final_cases were not measured: the ${already} limit was already reached, so no budget remains.` } }
    const inputs: ApprovedInputs = { frozen: { patterns: this.frozenPatterns(c), hashes: treeFrozen(approved.frozen) }, baseline: approved.baselineSha }
    const abort = new AbortController()
    if (signal?.aborted) abort.abort()
    else signal?.addEventListener("abort", () => abort.abort(), { once: true })
    let reason: string | undefined
    const check = (): boolean => {
      if (!reason) {
        reason = capReason(caps, now(), meter)
        if (reason) abort.abort()
      }
      return reason !== undefined
    }
    const timer = setInterval(check, 200)
    let measured: Awaited<ReturnType<typeof runMeasurement>>
    try {
      measured = await runMeasurement({
        run: c.run,
        command: c.command,
        runDir: join(this.dir, "final"),
        arms: [
          { variant: "baseline", cwd: s.worktree, commit: s.baseline.sha },
          { variant: "best", cwd: s.worktree, commit: s.best.sha },
        ],
        checkout: (arm) => checkoutApproved(ws, arm.commit, inputs),
        release: () => restoreBranch(ws),
        cases: c.finalCases,
        reps: k.reps,
        interleave: false,
        batch: c.batch,
        timeoutMs: c.timeoutMs,
        concurrency: 1,
        signal: abort.signal,
        shouldStop: check,
        onExecution: () => void check(),
        onSpend: (rows) => appendSpend(this.dir, rows),
      })
    } finally {
      clearInterval(timer)
    }
    check()
    // What the holdout spent is part of the run's spend, and an overshoot is part of its report.
    const fresh = this.state()
    const spend = this.runSpend(c)
    fresh.spend.usd = spend.usd
    fresh.overshootUsd = evaluateStop({ ...this.stopState(fresh, c), spentUsd: spend.usd }, c.stop).overshootUsd
    this.save(fresh)

    const base = measured.results.baseline ?? []
    const cand = measured.results.best ?? []
    const problems: string[] = []
    if (reason) problems.push(`stopped by the ${reason} limit`)
    else if (measured.stopped) problems.push("the measurement was stopped before it finished")
    const slots = expected(c.finalCases, k.reps)
    const targets = c.metrics.filter((m) => m.role === "target").map((m) => m.name)
    const settings: GateSettings = { ...this.settings(s, c, k, false), cases: c.finalCases, split: null }
    // With intervals on, an estimate needs an interval for every target: without one the holdout cannot say up or down.
    if (k.intervals && problems.length === 0) {
      const noInterval = c.metrics.filter((m) => m.role === "target").filter((m) => !hasInterval(comparisonFor(m.direction, m.name, cand, base, c.finalCases, { singleCase: c.finalCases.length === 1, interleaved: false })))
      if (noInterval.length > 0) problems.push(`no confidence interval can be computed for ${noInterval.map((m) => m.name).join(", ")} from ${c.finalCases.length} case(s) at ${k.reps} rep(s); add final_cases or reps`)
    }
    for (const [name, rows] of [["baseline", base], ["best", cand]] as const) {
      const missing = missingForRows(slots, rows)
      if (missing.length > 0) problems.push(`${name}: ${missing.length} of ${slots.length} slots have no scored row`)
      const lacking = targets.filter((t) => rows.some((r) => !Number.isFinite(r.metrics[t])))
      if (lacking.length > 0) problems.push(`${name}: target ${lacking.join(", ")} is missing or not a number in a row`)
      const failed = [...new Set(gateFailures(rows, settings).map((f) => f.gate))]
      if (failed.length > 0) problems.push(`${name}: gate ${failed.join(", ")} failed`)
    }
    if (measured.traceViolations.length > 0) problems.push("traces in the output of final_cases")
    if (problems.length > 0) return { result: null, status: { state: "inconclusive", note: `The final_cases measurement is incomplete: ${problems.join("; ")}.` } }
    return { result: this.resultOf(s, c, k, { cases: c.finalCases, cand, base }), status: { state: "measured", note: `final_cases measured: ${c.finalCases.length} case(s), baseline against ${s.best.variant}.` } }
  }

  // ------------------------------------------------------------------ finalize

  /** The kept commits of the run, oldest first. */
  keptCommits() {
    const s = this.state()
    return s.rounds.filter((r) => r.decision === "keep" && r.finishedAtMs > 0).map((r) => keptCommitInfo(s.worktree, r.sha))
  }

  /**
   * `/ratchet finalize`: group the kept commits into sets that share no file, ask the user, create one
   * branch per set from the merge base and run the gates on each branch alone.
   */
  async finalize(ctx: DialogContext): Promise<Outcome> {
    const s = this.state()
    if (s.phase !== "finished") return fail("finalize works on a finished run: call ratchet_finish first")
    if (s.frontier) return fail("finalize works on ratchet runs: the kept commits of a frontier run sit on different parents. Use the member refs refs/ratchet/<run>/members/m<N> instead.")
    const commits = this.keptCommits()
    if (commits.length === 0) return fail("No change was kept: there is nothing to split.")
    const groups = groupByFiles(commits)
    const proposal = proposalText(s.run, groups)
    if (!ctx.hasUI) return fail(`There is no UI to ask the user. Proposed split:\n${proposal}`)
    const choice = await ctx.ui.select(`${proposal}\n\nCreate these branches?`, ["Create branches", "Cancel"])
    if (choice !== "Create branches") return fail(`The user did not approve the split. Proposed:\n${proposal}`)
    // The approved setup must still be what is on disk before the harness runs in any checkout.
    const blocked = this.launchBlocker(s)
    const approved = blocked === undefined ? this.approvedRun() : undefined
    const c = approved?.config ?? this.diskConfig()
    const check = async (cwd: string, branch: string): Promise<{ ok: boolean; detail: string }> => {
      if (!approved) return { ok: false, detail: `not checked: ${blocked}` }
      return this.gateCheck(s, c, approved, cwd, branch)
    }
    const results = await createBranches({ repo: s.repo, base: s.baseline.sha, run: s.run, groups, check })
    const lines = results.map((r) => `${r.ok ? "ok  " : "FAIL"} ${r.branch} (${r.commits.length} commit${r.commits.length === 1 ? "" : "s"}): ${r.detail}`)
    const failed = results.filter((r) => !r.ok)
    return { ok: failed.length === 0, text: `${proposal}\n\n${lines.join("\n")}${failed.length > 0 ? `\n${failed.length} branch(es) failed their gates; do not merge them as they are.` : ""}`, details: { results } }
  }

  /** Run the harness once per case on one branch alone; every gate must hold and every slot must score. */
  private async gateCheck(s: RunState, c: RunConfig, approved: ApprovedSnapshot, cwd: string, branch: string): Promise<{ ok: boolean; detail: string }> {
    // The frozen files of this checkout must be the approved ones. The run's own config lives outside the tree.
    const changes = frozenHashChanges(treeFrozen(approved.frozen), hashFrozenPaths(cwd, c.frozenPaths))
    if (changes.length > 0) return { ok: false, detail: `frozen path changed in this branch: ${changes.join(", ")}` }
    // The checkout is pinned to the certified commit: before every group of cases it is reset and cleaned, and a group that changed a tracked file fails the branch. Otherwise a later case could pass on a change that the branch does not contain.
    const pin = git(cwd, ["rev-parse", "HEAD"])
    const groups = c.batch ? [c.cases] : c.cases.map((x) => [x])
    const rows: ResultRow[] = []
    for (const [i, group] of groups.entries()) {
      git(cwd, ["reset", "--hard", "-q", pin])
      git(cwd, ["clean", "-ffdxq"])
      const m = await runMeasurement({
        run: c.run,
        command: c.command,
        // Branch gate output stays in the run directory: the temporary checkout is removed afterwards.
        runDir: join(this.dir, "gate", branch.replaceAll("/", "_"), String(i)),
        arms: [{ variant: "branch", cwd }],
        cases: group,
        reps: 1,
        interleave: false,
        batch: c.batch,
        timeoutMs: c.timeoutMs,
        concurrency: 1,
      })
      rows.push(...(m.results.branch ?? []))
      const dirty = git(cwd, ["status", "--porcelain", "--untracked-files=no"])
      if (dirty !== "" || git(cwd, ["rev-parse", "HEAD"]) !== pin) return { ok: false, detail: `case ${group.join(", ")} changed tracked files or moved HEAD in the checkout of ${branch}, so later cases would not run on the branch as it is` }
    }
    // The round gate's own validation: a gate that is false, emitted as false or missing fails.
    const settings: GateSettings = { ...this.settings(s, c, this.knobs(c), false), split: null }
    const bad = [...new Set(gateFailures(rows, settings).map((f) => f.gate))]
    const missing = missingForRows(expected(c.cases, 1), rows).length
    if (bad.length > 0) return { ok: false, detail: `gate ${bad.join(", ")} false` }
    if (missing > 0 || rows.length === 0) return { ok: false, detail: `${missing || c.cases.length} case(s) produced no scored row` }
    // The branch is visible while its gates run: a commit made on it meanwhile was never tested.
    let tip = ""
    try {
      tip = git(s.repo, ["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`])
    } catch {
      tip = ""
    }
    if (tip !== pin) return { ok: false, detail: `${branch} moved to ${tip === "" ? "nothing" : tip.slice(0, 12)} while its gates ran on ${pin.slice(0, 12)}; the new tip was not tested` }
    return { ok: true, detail: `${rows.length} execution(s) on ${pin.slice(0, 12)}, every gate held` }
  }
}
