/**
 * pi-ratchet adapter (spec: Tools and commands, Loop driver). A thin layer over the run controller,
 * the loop driver and the approvals: it registers the `ratchet_*` tools once a run is active, the
 * `/ratchet` command, the state-file write guard, the loop hooks, the compaction summary and the widget.
 * Decision logic lives in `./engine/` and `./controller.ts`.
 */

import { existsSync, readFileSync } from "node:fs"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { execInbox } from "./approvals-inbox.ts"
import { ApprovalAuthority } from "./authority.ts"
import { APPROVAL_LOST, type Deps, type Outcome, Run } from "./controller.ts"
import { commandBlocked, writeBlocked } from "./guard.ts"
import { spawnLauncher } from "./jobs.ts"
import { compactionSummary, LoopDriver, realTimers, shouldContinue, type Timers } from "./loop.ts"
import { ratchetRoot } from "./paths.ts"
import { configPath, statusPath } from "./state.ts"

export type RatchetDeps = Partial<Deps> & { timers?: Timers; pollMs?: number }

type Ctx = {
  cwd: string
  mode: string
  hasUI: boolean
  ui: {
    notify(m: string, t?: "info" | "warning" | "error"): void
    setWidget(key: string, lines: string[] | undefined): void
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>
    input(title: string, placeholder?: string): Promise<string | undefined>
    custom<T>(factory: (tui: unknown, theme: unknown, keys: unknown, done: (r: T) => void) => unknown): Promise<T>
  }
  sessionManager: { getEntries(): { type: string; customType?: string; data?: unknown; details?: unknown }[]; getBranch(): { type: string; customType?: string; data?: unknown; details?: unknown }[] }
  isIdle?(): boolean
  modelRegistry?: {
    find?(provider: string, id: string): { cost?: { input: number; output: number } } | undefined
    getAll?(): { provider: string; id: string; cost?: { input: number; output: number } }[]
  }
}

const TOOL_NAMES = ["ratchet_init", "ratchet_pilot", "ratchet_approve", "ratchet_train_view", "ratchet_attempt", "ratchet_status", "ratchet_finish"] as const
/** Registered at load, unlike the run tools: the entry point on a host that cannot send `/ratchet`. */
export const COMMAND_TOOL = "ratchet_command"
const CONTROL_WORDS: ReadonlySet<string> = new Set(["status", "pause", "resume", "finish", "finalize"])
/** Starting a run spends money and opens a pull request, so only the user's own request starts one. */
export const START_REFUSED =
  "ratchet_command starts a run only when the user asked for one in their own message: call it again with user_asked: true only if they did. Do not start a run another way; ask the user."
const CommandSchema = Type.Object({
  args: Type.String({ description: "What follows /ratchet: a goal, or status, pause, resume, finish, finalize" }),
  user_asked: Type.Optional(Type.Boolean({ description: "true only when the user's own message asked to start this run" })),
})
const WRITE_TOOLS = new Set(["write", "edit"])

const text = (o: Outcome) => ({ content: [{ type: "text" as const, text: o.text }], details: o.details ?? {}, isError: o.ok ? undefined : true })

const SUBAGENT_CAP_REASON = "This ratchet run has stop.max_usd, and a subagent's cost cannot be measured, so subagents are blocked. Under a spend cap the analysis runs in this session; remove max_usd to use subagents."

const CREW_CHILD_CAP_REASON =
  "This ratchet run has stop.max_usd, and a Kiro Crew child's cost (spawn_run, workflow_run, task_run and the like) cannot be measured here, so Crew children are blocked. Run the analysis in this session, or remove max_usd. Do not start the child through another tool or a wrapper; ask the user if the run needs one."

/**
 * Kiro Crew MCP tools that start, continue or wake a model turn outside this session (pi names an MCP tool
 * `mcp__<server>__<tool>`): spawns, steers and continues, workflows and their author, task runs, new or messaged
 * sessions, and cron jobs that run or arm an agent turn. Taken from the Crew tool docs (kiro_crew 0.14.2.6).
 */
const CREW_CHILD_TOOL = /^mcp__kirocrew[\w-]*__(spawn_run|spawn_sub_agents|spawn_continue|spawn_steer|workflow_run|workflow_rerun_subtree|workflow_author|task_run|session_create|session_send|cron_add|cron_trigger|cron_resume)$/

/** True when a tool call starts Kiro Crew child work, whose spend this session never sees. Status and list tools are not launches. */
export const isCrewChildLaunch = (toolName: string): boolean => CREW_CHILD_TOOL.test(toolName)

const isCost = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0

/** Sum `usage.cost` over results and their children and steps, as pi-subagents' sumResultsCost does; undefined when none reports one. */
function sumUsageCost(items: unknown): number | undefined {
  if (!Array.isArray(items)) return undefined
  let total: number | undefined
  const add = (n: number | undefined) => {
    if (n !== undefined) total = (total ?? 0) + n
  }
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue
    const r = item as { usage?: { cost?: unknown }; children?: unknown; steps?: unknown }
    if (isCost(r.usage?.cost)) add(r.usage.cost)
    add(sumUsageCost(r.children))
    add(sumUsageCost(r.steps))
  }
  return total
}

/**
 * The cost in USD of a pi-subagents result (a foreground tool result or an async completion): `totalCost.costUsd`
 * (or a number), else the sum of `results[].usage.cost`; undefined when the payload reports none (0 is a known cost).
 */
export function extractCost(payload: unknown): number | undefined {
  if (typeof payload !== "object" || payload === null) return undefined
  const p = payload as { totalCost?: unknown; results?: unknown }
  const total = p.totalCost
  const aggregate = typeof total === "object" && total !== null ? (total as { costUsd?: unknown }).costUsd : total
  if (isCost(aggregate)) return aggregate
  return sumUsageCost(p.results)
}

/**
 * True when the subagent tool INPUT asks to run work: an agent, task, tasks, chain or workflow, or a script in options, and no `action`.
 * A call with a top-level `action` (status, list, validate, ...) is management and never charges, whatever it carries.
 */
export function isAnalyzerLaunch(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false
  const i = input as Record<string, unknown>
  if (!isUnset(i.action)) return false
  const options = typeof i.options === "object" && i.options !== null && !Array.isArray(i.options) ? (i.options as Record<string, unknown>) : {}
  if (!isUnset(options.script)) return true
  return ["agent", "task", "tasks", "chain", "workflow"].some((k) => !isUnset(i[k]))
}

/** Management actions that start no work (pi-subagents runs/foreground/subagent-executor.js: guide 6883, doctor 6908, status 6973; agents/agent-management.js:1531 list). */
const READ_ONLY_ACTIONS = new Set(["status", "list", "guide", "doctor"])

const isUnset = (v: unknown) => v === "null" || v === undefined || v === null

/**
 * True when a `subagent` call is a read-only management action. The action must be top level: pi-subagents rejects
 * `options.action` (extension/schemas.js:268-275, subagent-options.js:48-59). The string "null" means a field was
 * left out (subagent-options.js:13-40), and `options.script` is a workflow launch.
 */
export function isReadOnlySubagentCall(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false
  const i = input as Record<string, unknown>
  const options = typeof i.options === "object" && i.options !== null && !Array.isArray(i.options) ? (i.options as Record<string, unknown>) : {}
  if (!isUnset(options.script) || !isUnset(options.action)) return false
  return typeof i.action === "string" && READ_ONLY_ACTIONS.has(i.action.trim())
}

/** True when ratchet_init arguments ask for a spend cap (`stop.max_usd`). */
function hasCapInput(args: unknown): boolean {
  if (typeof args !== "object" || args === null) return false
  const stop = (args as { stop?: unknown }).stop
  return typeof stop === "object" && stop !== null && !isUnset((stop as { max_usd?: unknown }).max_usd)
}

const MetricSchema = Type.Object({
  name: Type.String(),
  role: Type.Union([Type.Literal("target"), Type.Literal("guard"), Type.Literal("gate"), Type.Literal("track")]),
  direction: Type.Optional(Type.Union([Type.Literal("higher"), Type.Literal("lower")])),
  budget: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "Guards only: 5% or 0.2" })),
})

const InitSchema = Type.Object({
  run: Type.String({ description: "Run id such as bundle-size-2026-12-04" }),
  goal: Type.Optional(Type.String()),
  command: Type.String({ description: "Shell command run once per variant, case and rep in the run worktree" }),
  batch: Type.Optional(Type.Boolean()),
  timeout_s: Type.Optional(Type.Number()),
  concurrency: Type.Optional(Type.Integer()),
  cases: Type.Optional(Type.Array(Type.String())),
  strata: Type.Optional(Type.Record(Type.String(), Type.String())),
  metrics: Type.Array(MetricSchema),
  change_paths: Type.Array(Type.String()),
  frozen_paths: Type.Optional(Type.Array(Type.String())),
  policy: Type.Optional(Type.Union([Type.Literal("ratchet"), Type.Literal("frontier")], { description: "ratchet (one best, default) or frontier (several targets on a Pareto front; the user picks at finish)" })),
  frontier: Type.Optional(Type.Object({ cap: Type.Optional(Type.Integer()), parent: Type.Optional(Type.Union([Type.Literal("least-explored"), Type.Literal("bandit")])), remeasure_every: Type.Optional(Type.Integer()), bandit_min_children: Type.Optional(Type.Integer()) }, { description: "Only with policy frontier" })),
  rigor: Type.Optional(Type.Union([Type.Literal("light"), Type.Literal("medium"), Type.Literal("full")])),
  overrides: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  stop: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  final_cases: Type.Optional(Type.Array(Type.String(), { description: "Cases measured once at finish, on the baseline and the result; they must not overlap cases" })),
  pr: Type.Optional(Type.Union([Type.Literal("ready"), Type.Literal("draft"), Type.Literal("off")], { description: "Pull request at finish: ready (default), draft or off" })),
  prices: Type.Optional(Type.Record(Type.String(), Type.Object({ input: Type.Number(), output: Type.Number() }))),
})

export function createRatchet(pi: ExtensionAPI, overrides: RatchetDeps = {}): void {
  const driver = new LoopDriver(overrides.timers ?? realTimers, overrides.pollMs)
  let active: Run | undefined
  // Runs whose deferred publication was started here; each is stopped at shutdown even after `active` moved on.
  const publishers = new Set<Run>()
  // An open approval question (pilot or setup) per run: `/ratchet finish` and shutdown cancel it, so the tool does not wait on a question that no longer matters.
  const approvalWaits = new Map<string, AbortController>()
  const withApprovalWait = async (run: Run, signal: AbortSignal | undefined, ask: (signal: AbortSignal) => Promise<Outcome>): Promise<Outcome> => {
    const ctl = new AbortController()
    approvalWaits.get(run.run)?.abort()
    approvalWaits.set(run.run, ctl)
    try {
      return await ask(signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal)
    } finally {
      if (approvalWaits.get(run.run) === ctl) approvalWaits.delete(run.run)
    }
  }
  const cancelApprovalWait = (run: Run): void => {
    approvalWaits.get(run.run)?.abort()
    approvalWaits.delete(run.run)
  }
  // A capped ratchet_init was preflighted (or seen in the assistant message) and has not executed yet. pi preflights every
  // sibling tool call before running any, so a launch beside it would clear `tool_call` while no run is active.
  let capInitPending = false
  let registered = false
  let lastCtx: Ctx | undefined
  // Approvals live in this object only. A reload makes a new extension instance, so a new key, so no approval.
  const authority = overrides.authority ?? new ApprovalAuthority()

  const deps = (ctx: Ctx): Deps => ({
    authority,
    now: overrides.now ?? Date.now,
    launch: overrides.launch ?? spawnLauncher(),
    useWt: overrides.useWt,
    worktreeRoot: overrides.worktreeRoot,
    runCmd: overrides.runCmd,
    forge: overrides.forge,
    // An override, even `undefined`, wins; the default talks to the real Inbox.
    inbox: "inbox" in overrides ? overrides.inbox : execInbox,
    registryPrices:
      overrides.registryPrices ??
      (() => {
        const out: Record<string, { input: number; output: number }> = {}
        for (const m of ctx.modelRegistry?.getAll?.() ?? []) if (m.cost) out[`${m.provider}/${m.id}`] = { input: m.cost.input, output: m.cost.output }
        return out
      }),
    registry:
      overrides.registry ??
      ((model) => {
        const [provider, ...rest] = model.split("/")
        const found = ctx.modelRegistry?.find?.(provider as string, rest.join("/"))
        return found?.cost ? { input: found.cost.input, output: found.cost.output } : undefined
      }),
  })

  const widget = (): void => {
    if (!active || !lastCtx) return
    try {
      const s = active.state()
      const last = s.rounds[s.rounds.length - 1]
      lastCtx.ui.setWidget("ratchet", [
        `ratchet ${s.run}: ${s.phase}${s.pausedSinceMs !== null ? " (paused)" : ""}${s.pending ? `, measuring ${s.pending.variant}` : ""}`,
        `round ${s.rounds.length}, best ${s.best.variant}, last ${last ? `${last.variant} ${last.decision}` : "none"}${s.stopped.length > 0 ? `, stop: ${s.stopped.map((x) => x.rule).join(",")}` : ""}`,
      ])
    } catch {
      // A widget must never break the run.
    }
  }

  const attach = (run: Run): void => {
    active = run
    pi.appendEntry("ratchet-run", { run: run.run, worktree: run.worktree })
    driver.start({
      state: () => {
        try {
          return run.state()
        } catch {
          return undefined
        }
      },
      takeWake: () => {
        const w = run.poll()
        widget()
        // A finish asked for during a measurement runs its final measurement and pull request after the gate, once.
        // The run stays in `publishers` until it settles, so a replaced run is still stopped at shutdown.
        // A run whose publication settled after its own poll returned is dropped here, at the next poll.
        for (const r of publishers) if (r !== run && !r.publishing()) publishers.delete(r)
        publishers.add(run)
        void run
          .publishIfRequested(undefined, lastCtx)
          .then((out) => {
            if (out) pi.sendMessage({ customType: "ratchet-gate", content: out.text, display: true }, { triggerTurn: true })
          })
          .catch(() => {})
          .finally(() => {
            if (!run.publishing()) publishers.delete(run)
          })
        if (w && delivered(w.id)) {
          // The session already has this message: an earlier send was not acknowledged before the restart.
          run.ackWake(w.id)
          return null
        }
        return w
      },
      ackWake: (id) => run.ackWake(id),
      send: (message, id) => pi.sendMessage({ customType: "ratchet-gate", content: message, display: true, details: { wakeId: id } }, { triggerTurn: true }),
      needsApproval: () => run.needsApproval(),
      // Without a context the session cannot be known idle, so nothing is sent.
      isIdle: () => lastCtx?.isIdle?.() ?? false,
    })
  }

  /** Whether the session history holds the gate message with this wake id. */
  const delivered = (id: string): boolean =>
    (lastCtx?.sessionManager.getEntries() ?? []).some((e) => e.type === "custom_message" && e.customType === "ratchet-gate" && (e.details as { wakeId?: string } | undefined)?.wakeId === id)

  /** After a resume or a reload: tell the agent what the run needs next, in one turn. */
  const nudge = (run: Run): void => {
    const s = run.state()
    if (run.needsApproval(s)) {
      lastCtx?.ui.notify("Ratchet needs your approval again before it continues.", "warning")
      pi.sendMessage({ customType: "ratchet-gate", content: `${APPROVAL_LOST} Nothing runs until the user approves.`, display: true }, { triggerTurn: true })
      return
    }
    if (!shouldContinue(s)) return
    const next = s.phase === "approved" && !s.baseline.measured ? "The baseline is not measured: call ratchet_approve." : `Continue with round ${s.nextN}: ratchet_train_view, analyzer, apply, ratchet_attempt.`
    pi.sendMessage({ customType: "ratchet-gate", content: `Ratchet run ${s.run} resumed. ${next}`, display: true }, { triggerTurn: true })
  }

  const withRun = <T>(fn: (run: Run) => Promise<T> | T, none: T): Promise<T> | T => (active ? fn(active) : none)
  const noRun: Outcome = { ok: false, text: "No ratchet run is active. Call ratchet_init first." }

  const initRun = (params: never, ctx: Ctx): Outcome => {
    const busy = [...publishers, ...(active ? [active] : [])].find((r) => r.publishing())
    if (busy) return { ok: false, text: `run ${busy.run} is publishing; wait for it or /reload to interrupt it.` }
    const r = Run.init(params, ctx.cwd, deps(ctx))
    if (!r.ok) return { ok: false, text: `Invalid config:\n- ${r.errors.join("\n- ")}` }
    attach(r.run)
    const s = r.run.state()
    return { ok: true, text: `Run ${s.run} created. Worktree: ${s.worktree} (branch ${s.branch}). Apply changes there. Run data (config, state, results, report): ${r.run.dir}, outside the worktree; do not write there. Next: ratchet_pilot.`, details: { worktree: s.worktree, branch: s.branch } }
  }

  const registerTools = (): void => {
    const names = new Set(pi.getActiveTools?.() ?? [])
    if (!registered) {
      registered = true
      const tool = <P extends ReturnType<typeof Type.Object>>(name: string, label: string, description: string, parameters: P, run: (params: never, ctx: Ctx, signal?: AbortSignal) => Promise<Outcome> | Outcome) =>
        pi.registerTool({
          name,
          label,
          description,
          parameters,
          async execute(_id, params, signal, _update, ctx) {
            // SAFETY: pi's tool context has every member of `Ctx`; `Ctx` narrows it to what this adapter uses.
            lastCtx = ctx as unknown as Ctx
            driver.noteToolCall()
            // SAFETY: `params` was validated against this tool's schema by pi; each handler declares its own shape.
            const out = await run(params as never, lastCtx, signal)
            widget()
            return text(out)
          },
        })
      tool("ratchet_init", "Ratchet init", "Validate and write the run config, create the run worktree and branch.", InitSchema, (params, ctx) => {
        try {
          return initRun(params, ctx)
        } finally {
          capInitPending = false
        }
      })
      tool("ratchet_pilot", "Ratchet pilot", "Ask the user to confirm the command, then run the baseline twice and return the MDE, time and spend table per rigor preset.", Type.Object({}), (_p, ctx, signal) => pendingBlock() ?? withRun((r) => withApprovalWait(r, signal, (s) => r.pilot(ctx, s)), noRun))
      tool("ratchet_approve", "Ratchet approve", "Show the setup packet to the user and record the approval; starts the baseline measurement.", Type.Object({}), (_p, ctx, signal) => pendingBlock() ?? withRun((r) => withApprovalWait(r, signal, (s) => r.approve(ctx, undefined, s)), noRun))
      tool("ratchet_train_view", "Ratchet train view", "Return the analyzer input for the next round: train rows, history, diff and reverted attempts.", Type.Object({}), () => withRun((r) => r.trainView(), noRun))
      tool(
        "ratchet_attempt",
        "Ratchet attempt",
        "Commit the applied change, check paths and hashes, start the measurement and return at once.",
        Type.Object({ summary: Type.String({ description: "One line: the change" }), reason: Type.String({ description: "Why it should help" }) }),
        (params: { summary: string; reason: string }) => pendingBlock() ?? withRun((r) => r.attempt(params), noRun),
      )
      tool("ratchet_status", "Ratchet status", "Return the round table, best variant, budgets, spend and stop-rule state.", Type.Object({}), () => withRun((r) => r.status(), noRun))
      tool("ratchet_finish", "Ratchet finish", "Stop the run, write the report, leave the run branch at the best commit, measure final_cases and open the pull request the setup approved.", Type.Object({}), (_p, ctx, signal) => withRun((r) => (cancelApprovalWait(r), r.finishAndPublish(signal, ctx)), noRun))
    }
    pi.setActiveTools([...new Set([...names, ...TOOL_NAMES])])
  }

  /** The run recorded in this session, if its state file still exists. */
  const recorded = (ctx: Ctx): Run | undefined => {
    const entries = ctx.sessionManager.getBranch()
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e?.type === "custom" && e.customType === "ratchet-run") {
        const d = e.data as { run: string; worktree: string }
        const run = Run.open(d.worktree, d.run, deps(ctx))
        // The latest recorded run decides: a finished one means no run is active, never an older unfinished run.
        if (!run) continue
        return run.state().phase !== "finished" || run.state().wake !== null || run.spending() ? run : undefined
      }
    }
    return undefined
  }

  /**
   * `/ratchet <args>` and the `ratchet_command` tool: a control word acts on the active run; anything else
   * turns the tools on, resumes an active run, and returns the prompt that loads the skill.
   */
  const command = async (args: string, ctx: Ctx): Promise<Outcome & { startPrompt?: string }> => {
    const arg = args.trim()
    const [word = ""] = arg.split(/\s+/)
    const run = active
    if (CONTROL_WORDS.has(word)) {
      if (!run) return { ok: false, text: "No ratchet run is active." }
      if (word === "finish") cancelApprovalWait(run)
      const out = word === "finalize" ? await run.finalize(ctx) : word === "status" ? run.status() : word === "pause" ? run.pause() : word === "resume" ? run.resume() : await run.finishAndPublish(undefined, ctx)
      widget()
      if (word === "resume" && out.ok) nudge(run)
      return out
    }
    registerTools()
    if (run) run.resume()
    return { ok: true, text: "", startPrompt: `/skill:ratchet ${arg}`.trim() }
  }

  pi.on("session_start", async (_event, ctx) => {
    // SAFETY: see `Ctx`: a structural subset of pi's context.
    lastCtx = ctx as unknown as Ctx
    const run = recorded(lastCtx)
    if (!run) return
    if (run.state().phase !== "finished") registerTools()
    attach(run)
    widget()
    // Approval authority lives in memory only: after a reload the user must approve again.
    if (run.needsApproval()) nudge(run)
  })

  // The session just went idle: deliver a wake that waited for it.
  pi.on("agent_end", async () => {
    driver.tick()
  })

  // A turn that started while the run was spending is charged even if publication settles before it ends.
  let turnStartedSpending = false
  pi.on("turn_start", async () => {
    try {
      turnStartedSpending = active?.spending() === true
    } catch {
      turnStartedSpending = false
    }
  })

  // Every assistant message costs money. message_end fires before the message's tool calls execute, so a
  // response that crosses the cap is on the ledger before its ratchet_attempt can launch.
  pi.on("message_end", async (event) => {
    const m = (event as { message?: { role?: string; content?: unknown; provider?: string; model?: string; usage?: { input: number; output: number; cost?: { total?: number } } } }).message
    // The message's tool calls are not preflighted yet: a capped ratchet_init in it blocks launches beside it.
    if (m?.role === "assistant" && Array.isArray(m.content) && m.content.some((c: { type?: string; name?: string; arguments?: unknown }) => c?.type === "toolCall" && c.name === "ratchet_init" && hasCapInput(c.arguments))) capInitPending = true
    if (!active) return
    if (m?.role !== "assistant" || !m.usage) return
    try {
      if (!turnStartedSpending && !active.spending()) return
      active.recordAnalyzerUsage({ model: m.provider && m.model ? `${m.provider}/${m.model}` : m.model, usage: { input: m.usage.input, output: m.usage.output }, costUsd: m.usage.cost?.total })
    } catch {
      // A ledger write must never break the session.
    }
  })

  // A background analyzer's cost arrives only with its completion event. Until then its run id is pending for the
  // ratchet run that saw the receipt, and that run launches nothing: otherwise it could finish past max_usd unseen.
  const pendingAnalyzers = new Map<string, Run>()
  const settledAnalyzers = new Set<string>()

  const pendingBlock = (): Outcome | undefined => {
    const mine = active?.pendingAnalyzerIds() ?? []
    if (mine.length === 0) return undefined
    return { ok: false, text: `A background analyzer (${mine.join(", ")}) has not completed, so its cost is not on the ledger and max_usd cannot be enforced. Wait for its completion message, then call this tool again, or run the analyzer in the foreground (async: false).` }
  }

  /** Charge a settled analyzer to the run that observed it. Unknown spend is recorded on that run. */
  const charge = (run: Run, key: string, cost: number | undefined): void => {
    try {
      // A finished run's report is written: a late cost still lands on the ledger, and an unknown one is already marked at finish.
      if (cost !== undefined && cost > 0) run.recordAnalyzerUsage({ costUsd: cost, key })
      if (cost === undefined) run.markUnknownSpend(key)
    } catch {
      // The run is gone or its ledger is unwritable: the caller already told the user. Never break the session.
      lastCtx?.ui.notify(`Ratchet: analyzer ${key} finished, but its run is no longer available; its cost was not recorded.`, "warning")
    }
  }

  // The delegated analyzer runs in a pi-subagents child: a foreground result carries its cost.
  pi.on("tool_result", async (event) => {
    if (!active) return
    const e = event as { toolName?: string; toolCallId?: string; input?: unknown; isError?: boolean; details?: Record<string, unknown> }
    // A call pi-subagents rejected (or this plugin blocked) launched nothing: it has no spend, known or unknown.
    if (e.isError === true) return
    if (e.toolName !== "subagent" || !isAnalyzerLaunch(e.input)) return
    // A finished run takes no new receipts: an unrelated subagent must not change its spend.
    try {
      if (!active.spending()) return
    } catch {
      return
    }
    const details = e.details
    const cost = extractCost(details)
    const asyncId = typeof details?.asyncId === "string" && details.asyncId !== "" ? details.asyncId : undefined
    // A background launch receipt has an async id and no cost: park the run id until its completion event.
    if (asyncId && cost === undefined) {
      if (!settledAnalyzers.has(asyncId)) {
        pendingAnalyzers.set(asyncId, active)
        try {
          active.addPendingAnalyzer(asyncId)
        } catch {
          // An unreadable run: nothing to park the id on.
        }
      }
      return
    }
    const runId = typeof details?.runId === "string" && details.runId !== "" ? details.runId : undefined
    const key = runId ?? e.toolCallId
    if (!key) return
    charge(active, key, cost)
  })

  // The companion's terminal event for a background run: charge what it reports (also after a failure), then release.
  pi.events?.on("subagent:async-complete", (data: unknown) => {
    const d = (data ?? {}) as Record<string, unknown>
    // An awaited child of a workflow: the parent workflow settles its own result.
    if (d.awaitedByWorkflow === true) return
    const key = typeof d.runId === "string" && d.runId !== "" ? d.runId : typeof d.id === "string" && d.id !== "" ? d.id : undefined
    if (!key) return
    // A reload empties the map: the persisted ids still say which run parked the receipt.
    let owner = pendingAnalyzers.get(key)
    if (!owner && active) {
      try {
        if (active.pendingAnalyzerIds().includes(key) || active.spending()) owner = active
      } catch {
        // No readable run: nobody owns it.
      }
    }
    pendingAnalyzers.delete(key)
    settledAnalyzers.add(key)
    if (!owner) return
    charge(owner, key, extractCost(d))
    try {
      owner.settlePendingAnalyzer(key)
    } catch {
      // The run is gone.
    }
  })

  pi.on("session_shutdown", async () => {
    driver.stop()
    for (const ctl of approvalWaits.values()) ctl.abort()
    approvalWaits.clear()
    // A deferred publication must not outlive the session: it would push after the reload cleared its guard.
    await Promise.all([...new Set([...publishers, ...(active ? [active] : [])])].map((r) => r.abortPublication()))
  })

  pi.on("turn_end", async () => {
    capInitPending = false
    turnStartedSpending = false
  })

  pi.on("tool_call", async (event, ctx) => {
    const name = (event as { toolName: string }).toolName
    const input = (event as { input?: { path?: string; command?: string } }).input
    // Under a spend cap a child's cost cannot be measured, so no child starts: the analysis runs in this session.
    if (name === "ratchet_init" && hasCapInput(input)) capInitPending = true
    if (name === "subagent" || isCrewChildLaunch(name)) {
      try {
        const capped = capInitPending || (active?.spending() && active.hasSpendCap())
        if (name !== "subagent" && capped) return { block: true, reason: CREW_CHILD_CAP_REASON }
        if (name === "subagent" && !isReadOnlySubagentCall(input) && capped) return { block: true, reason: SUBAGENT_CAP_REASON }
      } catch {
        // No readable run: nothing to protect.
      }
      return undefined
    }
    const cwd = (ctx as { cwd: string }).cwd
    const isWrite = WRITE_TOOLS.has(name) && typeof input?.path === "string"
    const isBash = name === "bash" && typeof input?.command === "string"
    if (!isWrite && !isBash) return undefined
    let root: string
    try {
      root = ratchetRoot(active?.state().repo ?? cwd)
    } catch {
      return undefined
    }
    const reason = `The ratchet run directory (${root}) is plugin-owned; use the ratchet_* tools`
    if (isWrite && writeBlocked(root, cwd, input?.path as string)) return { block: true, reason }
    if (isBash && commandBlocked(root, input?.command as string)) return { block: true, reason }
    return undefined
  })

  pi.on("agent_before_settle", async (event) => {
    const r = driver.beforeSettle()
    if (!r) return undefined
    return {
      entries: [...event.entries, { type: "custom_message", customType: "ratchet-continue", content: r.message ?? "", display: false }],
      continue: true,
    }
  })

  pi.on("agent_settled", async (event) => {
    if (!active || !(event as { aborted?: boolean }).aborted) return
    try {
      const s = active.state()
      if (s.phase === "approved" || s.phase === "running") {
        active.pause()
        lastCtx?.ui.notify("Ratchet run paused. /ratchet resume continues it.", "info")
        widget()
      }
    } catch {
      // Nothing to pause.
    }
  })

  pi.on("session_before_compact", async (event) => {
    if (!active) return undefined
    try {
      const s = active.state()
      if (s.phase === "finished") return undefined
      const status = statusPath(s.worktree, s.run)
      const config = readFileSync(configPath(s.worktree, s.run), "utf8")
      const prep = (event as { preparation: { firstKeptEntryId: string; tokensBefore: number } }).preparation
      return { compaction: { summary: compactionSummary({ config, statusMd: existsSync(status) ? readFileSync(status, "utf8") : "", state: s }), firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore } }
    } catch {
      return undefined
    }
  })

  pi.registerCommand("ratchet", {
    description: "Start or control a ratchet run: <goal>, status, pause, resume, finish, finalize",
    handler: async (args: string, ctx) => {
      // SAFETY: see `Ctx`: a structural subset of pi's context.
      lastCtx = ctx as unknown as Ctx
      const out = await command(args, lastCtx)
      if (out.startPrompt !== undefined) return void pi.sendUserMessage(out.startPrompt, { expandPromptTemplates: true })
      ctx.ui.notify(out.text, out.ok ? "info" : "error")
    },
  })

  // The same actions as `/ratchet`, for a host that cannot send pi a slash command (Kiro Crew sends none).
  pi.registerTool({
    name: COMMAND_TOOL,
    label: "Ratchet command",
    description: "Run /ratchet's action when the user asks: <goal> starts a run, or status, pause, resume, finish, finalize.",
    parameters: CommandSchema,
    async execute(_id, params, _signal, _update, ctx) {
      // SAFETY: see `Ctx`: a structural subset of pi's context.
      lastCtx = ctx as unknown as Ctx
      const p = params as { args: string; user_asked?: boolean }
      const word = p.args.trim().split(/\s+/)[0] ?? ""
      if (!CONTROL_WORDS.has(word) && p.user_asked !== true) return text({ ok: false, text: START_REFUSED })
      const out = await command(p.args, lastCtx)
      if (out.startPrompt === undefined) return text(out)
      return text({ ok: true, text: `The ratchet_* tools are on. Read the ratchet skill (skill_search action read, or /skill:ratchet) and follow it for: ${p.args.trim()}` })
    },
  })

}

export default function ratchet(pi: ExtensionAPI): void {
  createRatchet(pi)
}
