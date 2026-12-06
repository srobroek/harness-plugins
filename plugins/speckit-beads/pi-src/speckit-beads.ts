/**
 * The speckit-beads plugin on pi: the `speckit_setup`, `speckit_start` and `speckit_commit`
 * tools, the tasks.md guard on `bash`, `edit` and `write`, the implement, analyze and
 * taskstoissues routes, and the workflow instructions as a system prompt section. The decisions
 * live in the OpenCode modules and `routes.ts`; this file only wires them to pi's events.
 *
 * Options come from the `speckit-beads` key of pi's user settings, `<agentDir>/settings.json`, in
 * the shape of the OpenCode `options` block; `agents` and `specAgent` do not apply, because
 * pi-subagents lists the package's agents. A project's `.pi/settings.json` is not read: it could
 * switch the guards off.
 */

import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent"
import { repositoryRoot } from "@srobroek/opencode-lib/external-directories"
import { offerPiMode } from "@srobroek/opencode-lib/pi-mode-registry"
import { loadPiPluginSettings, PI_SETTINGS_FILE } from "@srobroek/opencode-lib/pi-settings"
import { type TSchema, Type } from "typebox"
import WORKFLOW from "../opencode/instructions/speckit-workflow.md" with { type: "text" }
import { beadsActive } from "../opencode/src/beads.ts"
import { COMMIT_DESCRIPTION, COMMIT_INPUT, COMMIT_TOOL, executeCommit } from "../opencode/src/commit.ts"
import { parseOptions } from "../opencode/src/options.ts"
import { PI_INTEGRATION } from "../opencode/src/setup.ts"
import { ANALYZE_NOTE, type SkillRouting } from "../opencode/src/skills.ts"
import { type BeadsProbe, decideToolCall } from "../opencode/src/tasks-guard.ts"
import {
  executeSetup,
  executeStart,
  SETUP_DESCRIPTION,
  SETUP_TOOL,
  START_DESCRIPTION,
  START_INPUT,
  START_TOOL,
  setupInput,
  setupTarget,
  type ToolOutput,
  toolDirectory,
} from "../opencode/src/tools.ts"
import { speckitWorkspace, usesSpeckit } from "../opencode/src/workflow.ts"
import { createReadyWatch, type ReadyWatchOptions, validBeadId, verifyImplementStep, watchLedger } from "./ready-watch.ts"
import {
  guardInput,
  guardReason,
  inputRoute,
  MESSAGE_TYPE,
  readCommand,
  routedCommand,
  routedRead,
  tasksToIssuesReason,
  toolPath,
  WORKFLOW_SECTION,
} from "./routes.ts"
import { specMode } from "./spec-mode.ts"

const READY_TYPE = "speckit-ready"
/** How long an undelivered wake stalls ready alerts before the user is told. */
const STALL_MS = 120_000
const STALL_WARNING =
  "SpecKit ready alerts are paused: Pi has not started the last alert, and ready beads are waiting. Run /reload, then /speckit.implement again; finishing workers still prompt a readiness check."

/** Seams for tests; production passes none. */
export type SpeckitPiDeps = {
  probe?: BeadsProbe
  /** Replaces `<agentDir>/settings.json`. */
  settingsPath?: string
  watchLedger?: typeof watchLedger
  verifyStep?: typeof verifyImplementStep
  now?: () => number
  readyWatch?: Pick<ReadyWatchOptions, "scan" | "defer">
}

/** The tools share their JSON schemas with OpenCode; pi takes them as they are. */
const schema = (value: object) => value as unknown as TSchema

const firstLine = (text: string) => text.split("\n", 1)[0] ?? text

const toolResult = (output: ToolOutput) => ({
  content: [{ type: "text" as const, text: output.content }],
  details: output.metadata,
})

/** A message for the user: a warning in the UI, else one stderr line (as in `pi -p`). */
function notify(ctx: ExtensionContext, message: string): void {
  if (ctx.hasUI) ctx.ui.notify(message, "warning")
  else process.stderr.write(`${message}\n`)
}

export function setupSpeckitPi(pi: ExtensionAPI, deps: SpeckitPiDeps = {}): void {
  // `/mode spec` and the modes cycle shortcut, enforced by the modes extension when it is installed.
  offerPiMode(pi.events, specMode())
  const settingsPath = deps.settingsPath ?? join(getAgentDir(), PI_SETTINGS_FILE)
  const loaded = loadPiPluginSettings(settingsPath, "speckit-beads", "the defaults apply")
  const options = parseOptions(loaded.options, PI_INTEGRATION)
  const probe = deps.probe ?? ((directory: string) => beadsActive(directory))
  const workflow = WORKFLOW.trim()
  const refusal = tasksToIssuesReason(settingsPath)
  const workspaceOf = (directory: string) => speckitWorkspace(directory, repositoryRoot(directory))
  // Beads activity in the session directory decides every route, as the location does on OpenCode.
  const routing = async (cwd: string): Promise<SkillRouting> => {
    const active = await probe(cwd)
    return {
      implement: active && options.implementRedirect,
      analyze: active && options.implementRedirect,
      taskstoissues: active && options.blockTasksToIssues,
    }
  }
  // A typed `/speckit.analyze` expands after the `input` event; the run it starts gets the note.
  let analyzePending = false
  // Whether the current run's system prompt carries the workflow section.
  let workflowShown = false

  pi.on("session_start", (_event, ctx) => {
    if (loaded.warning !== undefined) notify(ctx, loaded.warning)
  })

  let watch: { id: string; parent: string; only: string[]; runner: ReturnType<typeof createReadyWatch> } | undefined
  let starting: AbortController | undefined
  // The user's typed `/speckit.implement`: the only thing that lets a watch be offered for confirmation.
  let implementRequest: string | undefined
  // Ready IDs found while the agent was busy; delivered once, when it is idle.
  const held = new Set<string>()
  // True from `pi.sendMessage` until Pi starts that message (`message_start`), the one public delivery
  // signal. Pi may defer the send behind other work, so a stop cannot recall it. Only one wake is ever in
  // flight, across stops and restarts: further ready IDs coalesce in `held`, so a stop leaves at most one obsolete wake.
  let wakeInFlight = false
  // Pi 1.7.0 drops a send it deferred behind a user prompt that failed its preflight, with no event. The
  // latch is never cleared by time, which could stack stale wakes; a long stall only warns, once.
  let wakeSentAt = 0
  let stallWarned = false
  const now = deps.now ?? Date.now
  const warnIfStalled = (ctx: ExtensionContext) => {
    if (!wakeInFlight || stallWarned || held.size === 0 || now() - wakeSentAt < STALL_MS) return
    stallWarned = true
    notify(ctx, STALL_WARNING)
  }
  const stopWatch = () => {
    implementRequest = undefined
    held.clear()
    starting?.abort()
    starting = undefined
    watch?.runner.stop()
    watch = undefined
  }
  pi.on("session_shutdown", () => {
    stopWatch()
    wakeInFlight = false
  })
  pi.on("message_start", (event) => {
    const message = event.message as { role?: string; customType?: string }
    if (message.role === "custom" && message.customType === READY_TYPE) wakeInFlight = false
  })
  // Never queue behind a streaming run: deliver held IDs only when idle, as one new turn, and never
  // while an earlier wake is in flight. Held IDs stay while readiness is unknown (a failed scan) and
  // drop only when a successful scan no longer lists them.
  const flush = (ctx: ExtensionContext, expected: string) => {
    if (wakeInFlight || watch?.id !== expected || held.size === 0 || !ctx.isIdle()) return
    const snapshot = watch.runner.snapshot()
    if (!snapshot.available) return
    const { id, parent } = watch
    const ids = [...held].filter((candidate) => snapshot.ready.includes(candidate)).sort()
    held.clear()
    if (ids.length === 0) return
    wakeInFlight = true
    wakeSentAt = now()
    stallWarned = false
    pi.sendMessage({
      customType: READY_TYPE,
      content: `Newly ready under ${parent}: ${ids.join(", ")}. Check speckit_watch status for watchId ${id} before acting; ignore this alert unless it reports active for exactly that ID. If active, recheck approval and fresh readiness and fill free lanes from all eligible beads in scope.`,
      display: true,
    }, { triggerTurn: true })
  }
  // Pi runs work requested here after every settled handler completes, so the send is not re-entrant.
  pi.on("agent_settled", (event, ctx) => {
    if (!event.aborted && watch !== undefined) flush(ctx, watch.id)
  })
  pi.registerCommand("speckit-watch-stop", {
    description: "Stop the current SpecKit readiness watch",
    handler: async (_args, ctx) => {
      stopWatch()
      if (ctx.hasUI) ctx.ui.notify("SpecKit readiness watch stopped", "info")
    },
  })

  pi.registerTool({
    name: "speckit_watch",
    label: "SpecKit readiness watch",
    description: "Start, inspect, or stop the main session's SpecKit readiness watch.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("stop")]),
      parent: Type.Optional(Type.String({ description: "Implement-step bead ID; required to start." })),
      only: Type.Optional(Type.Array(Type.String(), { description: "Limit alerts to these bead IDs, if requested." })),
      watchId: Type.Optional(Type.String({ description: "Check this watch ID before acting on an alert." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const output = (data: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }], details: data })
      if (params.watchId !== undefined && params.watchId !== watch?.id) return output({ active: false })
      if (params.action === "stop") {
        stopWatch()
        return output({ active: false })
      }
      const status = () =>
        watch === undefined
          ? output({ active: false })
          : output({ active: true, watchId: watch.id, parent: watch.parent, only: watch.only, ...watch.runner.snapshot() })
      if (params.action === "status") return status()
      if (params.action !== "start" || !validBeadId(params.parent)) return output({ error: "An implement-step bead ID is required" })
      if (!ctx.hasUI || workspaceOf(ctx.cwd) === undefined) return output({ error: "A live Pi UI in a SpecKit workspace is required" })
      const only = Array.isArray(params.only) ? [...new Set(params.only)].sort() : []
      if (!only.every(validBeadId)) return output({ error: "Invalid selected bead ID" })
      if (watch !== undefined) {
        return watch.parent === params.parent && JSON.stringify(watch.only) === JSON.stringify(only)
          ? status()
          : output({ error: "Stop the existing watch before starting one for a different scope" })
      }
      if (starting !== undefined) return output({ error: "A watch is already starting" })
      const request = implementRequest
      if (request === undefined) return output({ error: "A watch starts only after the user runs /speckit.implement in this session" })
      const init = new AbortController()
      starting = init
      try {
        const parent = params.parent
        const initSignal = signal === undefined ? init.signal : AbortSignal.any([signal, init.signal])
        const ledger = await (deps.watchLedger ?? watchLedger)(ctx.cwd)
        const unmet = await (deps.verifyStep ?? verifyImplementStep)({ cwd: ctx.cwd, ledger, parent, only }, initSignal)
        if (unmet !== undefined) return output({ error: unmet })
        const scope = only.length === 0 ? "all eligible work beads under it" : `only ${only.join(", ")}`
        const approved = await ctx.ui.confirm(
          "Start SpecKit readiness watch?",
          `Implement step ${parent} in ${ledger}: ${scope}.${request === "" ? "" : `\nYour request: ${request}`}\nThe watch only reads readiness and alerts when idle; it launches nothing.`,
          { signal: initSignal },
        )
        if (initSignal.aborted || init !== starting || implementRequest !== request) return output({ active: false })
        if (!approved) return output({ error: "The user did not authorize this watch scope" })
        implementRequest = undefined
        const id = randomUUID()
        const runner = createReadyWatch({ cwd: ctx.cwd, ledger, parent, only }, {
          ...deps.readyWatch,
          onReady(ids) {
            for (const ready of ids) held.add(ready)
          },
          onScan(ready) {
            for (const candidate of held) if (!ready.includes(candidate)) held.delete(candidate)
            warnIfStalled(ctx)
            flush(ctx, id)
          },
          onUnavailable() {
            notify(ctx, "SpecKit could not read readiness; the watch will retry")
          },
        })
        watch = { id, parent, only, runner }
        await runner.start()
        return watch?.id === id ? status() : output({ active: false })
      } catch {
        return output({ error: "Could not verify the Beads ledger and implement step for the watch" })
      } finally {
        if (starting === init) starting = undefined
      }
    },
  })

  pi.on("input", async (event, ctx) => {
    analyzePending = false
    const command = routedCommand(event.text)
    if (command === undefined) return undefined
    const route = inputRoute(command, await routing(ctx.cwd), refusal)
    if (route === undefined) return undefined
    if (route.kind === "analyze") {
      analyzePending = true
      return undefined
    }
    if (route.kind === "refuse") {
      notify(ctx, route.reason)
      return { action: "handled" }
    }
    // Typed by the user, not sent by an extension or the model: the only source of implement intent.
    if (event.source === "interactive") implementRequest = command.args
    return { action: "transform", text: route.text }
  })

  pi.on("before_agent_start", (event, ctx) => {
    // pi diffs the sections against what the model has, so setting it on each run keeps the prompt cache.
    workflowShown = options.workflow && workspaceOf(ctx.cwd) !== undefined
    if (workflowShown) event.systemPromptOptions.sections[WORKFLOW_SECTION] = workflow
    const analyze = analyzePending && event.messageType === "user"
    analyzePending = false
    return analyze ? { message: { customType: MESSAGE_TYPE, content: ANALYZE_NOTE, display: true } } : undefined
  })

  if (options.tasksGuard)
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "bash" && event.toolName !== "edit" && event.toolName !== "write") return undefined
      let reason: string | undefined
      try {
        reason = await decideToolCall(event.toolName, guardInput(event.input, ctx.cwd), ctx.cwd, probe, guardReason(settingsPath))
      } catch {
        // Fails open, as on OpenCode: a guard that cannot decide does not stop the call.
        return undefined
      }
      return reason === undefined ? undefined : { block: true, reason }
    })

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "read" || event.isError) return undefined
    const path = event.input.path
    if (typeof path !== "string" || path === "") return undefined
    const id = readCommand(toolPath(path, ctx.cwd))
    if (id === undefined) return undefined
    const text = event.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
    const routed = routedRead(id, text, await routing(ctx.cwd), refusal)
    return routed === undefined ? undefined : { content: [{ type: "text" as const, text: routed }] }
  })

  pi.registerTool({
    name: SETUP_TOOL,
    label: "SpecKit setup",
    description: SETUP_DESCRIPTION,
    promptSnippet: firstLine(SETUP_DESCRIPTION),
    parameters: schema(setupInput(options.integration)),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = toolDirectory(params, ctx.cwd, workspaceOf)
      const output = await executeSetup(params, cwd, options.integration, signal)
      // A run that started before `.specify/` existed has no workflow section; the result carries it.
      if (options.workflow && !workflowShown && usesSpeckit(setupTarget(params, cwd)))
        return toolResult({ ...output, content: `${output.content}\n\n${workflow}` })
      return toolResult(output)
    },
  })

  pi.registerTool({
    name: START_TOOL,
    label: "SpecKit start",
    description: START_DESCRIPTION,
    promptSnippet: firstLine(START_DESCRIPTION),
    parameters: schema(START_INPUT),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return toolResult(await executeStart(params, toolDirectory(params, ctx.cwd, workspaceOf), signal))
    },
  })

  pi.registerTool({
    name: COMMIT_TOOL,
    label: "SpecKit commit",
    description: COMMIT_DESCRIPTION,
    promptSnippet: firstLine(COMMIT_DESCRIPTION),
    parameters: schema(COMMIT_INPUT),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolResult(await executeCommit(params, toolDirectory(undefined, ctx.cwd, workspaceOf)))
    },
  })
}

export default function (pi: ExtensionAPI): void {
  setupSpeckitPi(pi)
}
