/**
 * The beads plugin on pi: the same shell gates the OpenCode plugin runs on `shell` and the
 * Claude Code hook runs on Bash, plus pi-only gates (`shared/claim-gate.ts`) and the
 * `beads_preflight` tool. `bd prime` context is left to pi-beads-companion.
 *
 * Every bash call gets this session's store pin and actor as a fixed command prefix: pi has
 * no hook into a shell child's environment, and a foreground subagent shares the parent's
 * process environment, so the prefix is the only per-session place for them.
 */

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { type ExtensionAPI, type ExtensionContext, getAgentDir, type ToolCallEventResult } from "@earendil-works/pi-coding-agent"
import { isMutatingBdCommand } from "@srobroek/opencode-lib/bd-actor-gate"
import { embeddedWriteRunner, resolveBdTargets } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { sessionPinFor } from "@srobroek/opencode-lib/beads-store"
import { readGitWrappers } from "@srobroek/opencode-lib/git-wrappers"
import { readSessionHeader, type SessionHeaderView } from "@srobroek/opencode-lib/pi-session-header"
import { loadPiPluginSettings, PI_SETTINGS_FILE } from "@srobroek/opencode-lib/pi-settings"
import { type TSchema, Type } from "typebox"
import { contentionAdvisory } from "../opencode/src/claims.ts"
import { FORMULAS_DESCRIPTION, FORMULAS_INPUT, FORMULAS_TOOL, runFormulas } from "../opencode/src/formulas.ts"
import { type BdRun, bdStoreDir, GateAdmitter, lifecycleBdEnvironment, runBdResult } from "../opencode/src/gate-admission.ts"
import {
  NO_CURRENT_EPIC,
  OVERVIEW_DESCRIPTION,
  OVERVIEW_INPUT,
  OVERVIEW_TOOL,
  type OverviewExec,
  readOverviewParams,
  runOverview,
} from "../opencode/src/overview.ts"
import { actorEnvironment, decideShell, type ShellGateDeps, TOOL_CALL_BUDGET_MS } from "../opencode/src/shell-gates.ts"
import { pinnedEnvironment, selectionExports, selectStore, withoutInheritedPin } from "../opencode/src/store-pin.ts"
import {
  decideBeadWork,
  existingDirectory,
  heldClaimArgs,
  holdsClaim,
  type WorkRefusal,
  writeClaimRefusal,
} from "../shared/claim-gate.ts"
import { hostIdentity } from "../shared/host.ts"
import { isSubagentChild, piActor, sessionLineage } from "../shared/pi-session.ts"
import { APPLY_NOTE, optionsError, type PreflightDeps, runPreflight, systemDeps } from "../shared/preflight.ts"
import { type Assignment, bindHandoff, handoffVerified, type VerifyProgress, verifyWithHelper } from "./handoff.ts"
import {
  gitBinding,
  readRetiredStores,
  retiredEntry,
  settingsWriteRefusal,
  targetsSettings,
  unknownStoreRefusal,
  unplacedPathRefusal,
  unresolvedDestinationRefusal,
  writeDestination,
} from "./retired-stores.ts"
import { piToolPath } from "./tool-path.ts"
import { discoverWriteStore, type WriteStore } from "./write-store.ts"

/** How long a store pin lookup (a `git rev-parse`) is reused. */
const PIN_CACHE_MS = 5_000

/**
 * The directory this bundle sits in, where the build puts `bd-embedded-write-runner.js`. pi
 * loads an extension through jiti, which keeps `import.meta.url` on the file but evaluates the
 * module from a `data:` URL, so Bun's own `import.meta.dir` does not name the directory.
 */
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url))

/** How long a child's confirmed claim lets its file writes through without asking bd again. */
export const HELD_CACHE_MS = 30_000

/** Most call ids remembered across plugin instances before the oldest are forgotten. */
const MAX_CLAIMED_CALLS = 1_000

/**
 * Call ids some instance of this extension already gated, shared by every instance in the
 * process. A detached pi-subagents runner can load the extension twice (ambient discovery and
 * `defaultSubagentOnlyExtensions`); only the first instance gates and prefixes a call.
 */
function claimedCalls(): Set<string> {
  const key = Symbol.for("com.srobroek.beads.pi.gated-calls.v1")
  const existing = Reflect.get(globalThis, key)
  if (existing instanceof Set) return existing as Set<string>
  const created = new Set<string>()
  Reflect.set(globalThis, key, created)
  return created
}

/** Claim a call for this instance; `false` when another instance already gates it. */
function claimCall(calls: Set<string>, key: string): boolean {
  if (calls.has(key)) return false
  calls.add(key)
  if (calls.size > MAX_CLAIMED_CALLS) {
    const oldest = calls.values().next().value
    if (oldest !== undefined) calls.delete(oldest)
  }
  return true
}

/**
 * Run `task` with the process held open. The gates' `bd` reads are unreferenced so a slow one
 * cannot hold an OpenCode server open, but `pi -p` exits as soon as nothing referenced is
 * left, which would end the run in the middle of a gate.
 */
export async function keptAlive<T>(task: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {}, 1_000)
  try {
    return await task()
  } finally {
    clearInterval(timer)
  }
}

/** One refusal as the reason pi shows the model, worded as the Claude Code hook words it. */
export function refusalText(refusal: WorkRefusal): string {
  return `${refusal.cause}; ${refusal.resolution}. (beads gate ${refusal.gate})`
}

/** Who a session is: the actor its `bd` calls write under, and whether pi-subagents started it. */
export type SessionIdentity = { actor: string; child: boolean }

/** A tool path as pi's `edit` and `write` resolve it (see `tool-path.ts`); throws where pi throws. */
export function toolPath(path: string, cwd: string): string {
  return piToolPath(path, cwd)
}

/** Seams for tests; production passes none. */
export type BeadsPiDeps = {
  env?: NodeJS.ProcessEnv
  run?: BdRun
  admitter?: GateAdmitter
  pinFor?: (cwd: string) => string | undefined
  /** Replaces the write gate's store discovery; without it, an injected `pinFor` stands in (a pin is found, none is absent). */
  writeStoreFor?: (dir: string) => WriteStore
  readHeader?: (file: string) => SessionHeaderView | undefined
  runnerLookup?: ShellGateDeps["runnerLookup"]
  repositoryControl?: ShellGateDeps["repositoryControl"]
  preflight?: (env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal) => PreflightDeps
  now?: () => number
  /** Replaces `os.hostname()` for the epic host check. */
  hostname?: () => string
  verifyProgress?: VerifyProgress
  /** Replaces `<agentDir>/settings.json`. */
  settingsPath?: string
  /** Replaces the `beads_overview` script run. */
  overviewExec?: OverviewExec
}

type Pending = { command: string; advisories: string[] }

export function setupBeadsPi(pi: ExtensionAPI, deps: BeadsPiDeps = {}): void {
  const run = deps.run ?? runBdResult
  const admitter = deps.admitter ?? new GateAdmitter(deps.run)
  const now = deps.now ?? Date.now
  const pinFor = deps.pinFor ?? sessionPinFor
  const readHeader = deps.readHeader ?? readSessionHeader
  // The machine this pi runs on, matched against an epic's remote_workers_host; independent of the actor.
  const host = hostIdentity(deps.env ?? process.env, deps.hostname)
  // A pi started from a shell this plugin pinned inherits that pin; each session resolves its own.
  const baseEnv = (): NodeJS.ProcessEnv => withoutInheritedPin(deps.env ?? process.env)
  // `{ "beads": { "gitWrappers": [...], "retiredStores": [...] } }`: the only beads options pi reads.
  const settingsPath = deps.settingsPath ?? join(getAgentDir(), PI_SETTINGS_FILE)
  const loaded = loadPiPluginSettings(settingsPath, "beads", "close evidence counts only `git` as git and every store needs a claim")
  const gitWrappers = readGitWrappers(loaded.options)
  const retired = readRetiredStores(loaded.options)
  const warnings = [...(loaded.warning === undefined ? [] : [loaded.warning]), ...retired.warnings]
  const bindings = new Map<string, { at: number; binding: ReturnType<typeof gitBinding> }>()
  const calls = claimedCalls()
  const pins = new Map<string, { at: number; pin: string | undefined }>()
  const identities = new Map<string, SessionIdentity>()
  const pending = new Map<string, Pending>()
  const held = new Map<string, number>()
  const handoffKey = Symbol.for("com.srobroek.beads.pi.handoffs.v1")
  const registry = globalThis as typeof globalThis & { [handoffKey]?: Map<string, Assignment> }
  registry[handoffKey] ??= new Map<string, Assignment>()
  const handoffs = registry[handoffKey]
  const helper = join(EXTENSION_DIR, "../skills/beads-guide/work_check.py")
  const verify = deps.verifyProgress ?? verifyWithHelper(helper)

  const cachedPinFor = (cwd: string): string | undefined => {
    const hit = pins.get(cwd)
    if (hit !== undefined && now() - hit.at < PIN_CACHE_MS) return hit.pin
    const pin = pinFor(cwd)
    pins.set(cwd, { at: now(), pin })
    return pin
  }

  const writeStores = new Map<string, { at: number; store: string }>()
  const discover =
    deps.writeStoreFor ??
    (deps.pinFor === undefined
      ? (dir: string) => discoverWriteStore(dir)
      : (dir: string): WriteStore => {
          const pin = (deps.pinFor as (cwd: string) => string | undefined)(dir)
          return pin === undefined ? { kind: "absent" } : { kind: "found", store: pin }
        })
  /**
   * The store a child write in `dir` lands beside. A found store is reused for the pin window; absence and
   * failure are asked again on every write, so a store created or a Git that recovers is seen at once.
   */
  const cachedWriteStoreFor = (dir: string): WriteStore => {
    const hit = writeStores.get(dir)
    if (hit !== undefined && now() - hit.at < PIN_CACHE_MS) return { kind: "found", store: hit.store }
    const found = discover(dir)
    if (found.kind === "found") writeStores.set(dir, { at: now(), store: found.store })
    else writeStores.delete(dir)
    return found
  }

  const cachedBindingFor = (dir: string): ReturnType<typeof gitBinding> => {
    const hit = bindings.get(dir)
    if (hit !== undefined && now() - hit.at < PIN_CACHE_MS) return hit.binding
    const binding = gitBinding(dir, baseEnv())
    bindings.set(dir, { at: now(), binding })
    return binding
  }

  const identityOf = (ctx: ExtensionContext): SessionIdentity => {
    const manager = ctx.sessionManager
    const id = manager.getSessionId()
    const known = identities.get(id)
    if (known !== undefined) return known
    const parentSession = manager.getHeader()?.parentSession
    const header = parentSession === undefined || parentSession === "" ? { id } : { id, parentSession }
    const identity = {
      actor: piActor(sessionLineage(header, readHeader)),
      child: isSubagentChild({ env: deps.env ?? process.env, parentSession, sessionFile: manager.getSessionFile() }),
    }
    identities.set(id, identity)
    return identity
  }

  const gateBash = async (input: { command?: unknown }, callID: string, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
    const command = input.command
    if (typeof command !== "string" || command.trim() === "") return undefined
    const { actor } = identityOf(ctx)
    const cwd = ctx.cwd
    const selection = selectStore(cwd, baseEnv(), cachedPinFor)
    const deadline = now() + TOOL_CALL_BUDGET_MS
    const decision = await decideShell(command, cwd, {
      options: undefined,
      actor,
      env: selection.env,
      admitter,
      callID,
      deadline,
      runnerLookup: deps.runnerLookup ?? (() => embeddedWriteRunner(EXTENSION_DIR)),
      repositoryControl: deps.repositoryControl,
    })
    if (decision.kind === "block") return { block: true, reason: refusalText(decision) }
    const work = await decideBeadWork(command, cwd, {
      actor,
      host,
      env: selection.env,
      deadline,
      run,
      targets: resolveBdTargets(command, cwd, selection.env),
      gitWrappers,
    })
    if (work !== undefined) return { block: true, reason: refusalText(work) }
    input.command = [...selectionExports(selection), decision.command].join("\n")
    pending.set(callID, { command, advisories: decision.advisories })
    return undefined
  }

  const gateWrite = async (input: { path?: unknown }, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
    const { actor, child } = identityOf(ctx)
    if (!child || typeof input.path !== "string" || input.path === "") return undefined
    let target: string
    try {
      target = toolPath(input.path, ctx.cwd)
    } catch {
      // pi's own resolver throws here too; refuse rather than guess which file it means.
      return { block: true, reason: refusalText(unplacedPathRefusal(input.path)) }
    }
    // The user settings file holds the retired-store opt-out; a child's file tools may not grant it to later sessions.
    if (targetsSettings(target, settingsPath)) return { block: true, reason: refusalText(settingsWriteRefusal(target, settingsPath)) }
    // The claim is asked of the store the written file really sits in, through file and directory links.
    const destination = writeDestination(target)
    if (destination === undefined) return { block: true, reason: refusalText(unresolvedDestinationRefusal(target)) }
    const dir = existingDirectory(destination)
    const found = cachedWriteStoreFor(dir)
    // Only a store Git proved absent skips the claim; a failed discovery refuses.
    if (found.kind === "unknown") return { block: true, reason: refusalText(unknownStoreRefusal(target, dir)) }
    if (found.kind === "absent") return undefined
    const store = found.store
    const key = `${store}\0${actor}`
    const verified = held.get(key)
    if (verified !== undefined && now() - verified < HELD_CACHE_MS) return undefined
    // A store the operator listed as retired takes no claims, when the path as written and the file pi opens are both in it.
    const literal = cachedWriteStoreFor(existingDirectory(target))
    if (literal.kind === "found") {
      const write = { target, store: literal.store, realDir: dir, realStore: store }
      if (retiredEntry(retired.stores, write, baseEnv(), cachedBindingFor) !== undefined) return undefined
    }
    const env = lifecycleBdEnvironment(dir, { ...pinnedEnvironment(dir, baseEnv(), cachedPinFor), BEADS_DIR: store })
    const answer = await run(dir, heldClaimArgs(actor), now() + TOOL_CALL_BUDGET_MS, env)
    const holds = "failure" in answer ? undefined : holdsClaim(answer.output)
    if (holds === true) {
      held.set(key, now())
      return undefined
    }
    const failure = "failure" in answer ? answer.failure : holds === undefined ? "bd list printed no issue list" : undefined
    return { block: true, reason: refusalText(writeClaimRefusal(target, store, actor, failure)) }
  }

  pi.on("session_start", (_event, ctx) => {
    if (warnings.length > 0 && ctx.hasUI) ctx.ui.notify(warnings.join("\n"), "warning")
    // Start the store's gate verification now, so the first mutation rarely waits for it.
    if (identityOf(ctx).child) return
    const env = lifecycleBdEnvironment(ctx.cwd, pinnedEnvironment(ctx.cwd, baseEnv(), cachedPinFor))
    if (bdStoreDir(ctx.cwd, env) !== undefined) admitter.verify(ctx.cwd, env)
  })

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "subagent") {
      const key = `${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`
      if (!claimCall(calls, key)) return undefined
      const binding = bindHandoff(event.input as Record<string, unknown>, () => ({
        cwd: ctx.cwd,
        store: bdStoreDir(ctx.cwd, pinnedEnvironment(ctx.cwd, baseEnv(), cachedPinFor)),
        parent: ctx.sessionManager.getSessionFile(), actor: identityOf(ctx).actor, now: now(),
      }), helper)
      if (typeof binding === "string") return { block: true, reason: binding }
      if (binding) handoffs.set(key, binding)
      return undefined
    }
    const isBash = event.toolName === "bash"
    const isWrite = event.toolName === "edit" || event.toolName === "write"
    if (!isBash && !isWrite) return undefined
    if (!claimCall(calls, `${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`)) return undefined
    // Both gates read the input defensively; `bash` and the file tools share no input shape.
    const input = event.input as { command?: unknown; path?: unknown }
    return keptAlive(() => (isBash ? gateBash(input, event.toolCallId, ctx) : gateWrite(input, ctx)))
  })

  pi.on("tool_execution_end", (event, ctx) => {
    if (event.toolName === "subagent") handoffs.delete(`${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`)
  })
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName === "subagent") {
      const key = `${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`
      const binding = handoffs.get(key)
      if (event.isError) return undefined
      const task = (event.input as { task?: unknown } | undefined)?.task
      if (!binding && !(typeof task === "string" && task.split("\n", 1)[0]?.trim().startsWith("Bead:"))) return undefined
      if (binding?.background) {
        const receipt = event.details as { mode?: string; asyncId?: string; runId?: string; results?: unknown[] } | undefined
        if (receipt?.mode === "single" && receipt.asyncId && receipt.asyncId === receipt.runId && Array.isArray(receipt.results) && receipt.results.length === 0) {
          return { content: event.content, details: receipt, structuredContent: { handoff: "pending", runId: receipt.asyncId, bead: binding.bead } }
        }
      } else if (binding && await handoffVerified(binding, event.details, readHeader, verify, baseEnv())) return undefined
      const failure: Record<string, string> = binding ? { handoff: "unverified", bead: binding.bead, event: binding.event } : { handoff: "unverified" }
      const why = binding ? `for ${binding.bead} (event ${binding.event})` : "because the dispatch binding is missing"
      return { isError: true, details: { ...failure, results: [] }, structuredContent: failure, content: [{ type: "text" as const,
        text: `Handoff unverified ${why}. Do not mark it complete. Inspect the worker session and bead comments; recover the checkpoint before retrying.`,
      }] }
    }
    if (event.toolName !== "bash") return undefined
    const call = pending.get(event.toolCallId)
    if (call === undefined) return undefined
    pending.delete(event.toolCallId)
    // A claim, release or close changes what a child holds; ask bd again before its next write.
    if (isMutatingBdCommand(call.command)) held.clear()
    const output = event.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
    const contention = contentionAdvisory(output)
    const advisories = contention === undefined ? call.advisories : [...call.advisories, contention]
    if (advisories.length === 0) return undefined
    return { content: [...event.content, { type: "text" as const, text: advisories.join("\n\n") }] }
  })

  pi.registerTool({
    name: "beads_preflight",
    label: "Beads preflight",
    description:
      "Run the read-only Beads readiness checks (beads-guide references/preflight.md) and return its JSON report ({ok, summary, checks}).",
    promptSnippet: "Run the read-only Beads readiness checks (beads-guide preflight)",
    parameters: Type.Object({
      only: Type.Optional(Type.Array(Type.String(), { description: "Check ids to run, in order (preflight.py --only)" })),
      include_slow: Type.Optional(Type.Boolean({ description: "Also run the open-bead lease scan (--include-slow)" })),
      timeout: Type.Optional(Type.Number({ description: "Per-command timeout in seconds, default 60 (--timeout)" })),
      apply: Type.Optional(Type.Boolean({ description: "Report that no check has a safe automatic fix (--apply)" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const options = { only: params.only, includeSlow: params.include_slow, timeoutSeconds: params.timeout }
      const invalid = optionsError(options)
      if (invalid !== undefined) throw new Error(invalid)
      // The checks see what this session's bash calls see: its store pin and its actor.
      const env = actorEnvironment(pinnedEnvironment(ctx.cwd, baseEnv(), cachedPinFor), identityOf(ctx).actor)
      const report = await runPreflight(options, (deps.preflight ?? systemDeps)(env, ctx.cwd, signal))
      const content = [{ type: "text" as const, text: JSON.stringify(report) }]
      if (params.apply === true) content.push({ type: "text", text: APPLY_NOTE })
      return { content, details: report }
    },
  })

  pi.registerTool({
    name: OVERVIEW_TOOL,
    label: "Beads overview",
    description: OVERVIEW_DESCRIPTION,
    promptSnippet: "Overview of the Beads ledger: agents at work, blocked beads, a map of epics and features",
    // SAFETY: OVERVIEW_INPUT is a plain JSON Schema object literal, the shape TSchema describes;
    // pi reads it as JSON Schema and never calls TypeBox methods on it.
    parameters: OVERVIEW_INPUT as unknown as TSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const read = readOverviewParams(params)
      if (typeof read === "string") throw new Error(`${OVERVIEW_TOOL}: ${read}`)
      // The script sees what this session's bash calls see: its store pin and its actor.
      const env = actorEnvironment(pinnedEnvironment(ctx.cwd, baseEnv(), cachedPinFor), identityOf(ctx).actor)
      const outcome = await runOverview(read, ctx.cwd, env, signal, deps.overviewExec)
      if (!outcome.ok && outcome.exitCode !== NO_CURRENT_EPIC) throw new Error(outcome.text)
      return { content: [{ type: "text" as const, text: outcome.text }], details: { ok: outcome.ok, exitCode: outcome.exitCode } }
    },
  })

  pi.registerTool({
    name: FORMULAS_TOOL,
    label: "Beads: install formulas",
    description: FORMULAS_DESCRIPTION,
    promptSnippet: "Install the beads-feature formula into a Beads workspace",
    // SAFETY: FORMULAS_INPUT is a plain JSON Schema object literal, the shape TSchema describes;
    // pi reads it as JSON Schema and never calls TypeBox methods on it.
    parameters: FORMULAS_INPUT as unknown as TSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const store = pinnedEnvironment(ctx.cwd, baseEnv(), cachedPinFor).BEADS_DIR
      const outcome = await runFormulas(params, ctx.cwd, store)
      if (!outcome.metadata.ok) throw new Error(outcome.content)
      return { content: [{ type: "text" as const, text: outcome.content }], details: outcome.metadata }
    },
  })
}

export default function (pi: ExtensionAPI): void {
  setupBeadsPi(pi)
}
