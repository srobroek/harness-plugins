/**
 * The beads plugin on pi: the same shell decision the OpenCode plugin runs on `shell` and the
 * Claude Code hook runs on Bash (it refuses no command for policy; the embedded-store write
 * serialisation stays), the subagent handoff check and the `beads_preflight` tool. `bd prime` context is left to pi-beads-companion.
 *
 * Every bash call gets this session's store pin and actor as a fixed command prefix: pi has
 * no hook into a shell child's environment, and a foreground subagent shares the parent's
 * process environment, so the prefix is the only per-session place for them.
 */

import { realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { ExtensionAPI, ExtensionContext, ToolCallEventResult, ToolLoadoutChanges } from "@earendil-works/pi-coding-agent"
import { embeddedWriteRunner } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { actorHost } from "@srobroek/opencode-lib/beads-host"
import { existingStore, sessionPinCandidates } from "@srobroek/opencode-lib/beads-store"
import { readSessionHeader, type SessionHeaderView } from "@srobroek/opencode-lib/pi-session-header"
import { type TSchema, Type } from "typebox"
import { contentionAdvisory } from "../opencode/src/claims.ts"
import { FORMULAS_DESCRIPTION, FORMULAS_INPUT, FORMULAS_TOOL, runFormulas } from "../opencode/src/formulas.ts"
import { type BdRun, bdStoreDir, holdStoreWrites, runBdResult } from "../opencode/src/gate-admission.ts"
import { legacyMigrationNotice, migrateLegacyClaims, migrationSettled } from "../opencode/src/legacy-claims.ts"
import {
  NO_CURRENT_EPIC,
  OVERVIEW_DESCRIPTION,
  OVERVIEW_INPUT,
  OVERVIEW_TOOL,
  type OverviewExec,
  readOverviewParams,
  runOverview,
} from "../opencode/src/overview.ts"
import { RELEASE_CEILING_MS } from "../opencode/src/release.ts"
import { actorEnvironment, decideShell, type ShellGateDeps, TOOL_CALL_BUDGET_MS } from "../opencode/src/shell-gates.ts"
import { pinnedEnvironment, selectionExports, selectStore, withoutInheritedPin } from "../opencode/src/store-pin.ts"
import { beadsSurfaceFor } from "../opencode/src/surface.ts"
import { actorCovers, isSubagentChild, piActor, sessionLineage } from "../shared/pi-session.ts"
import { APPLY_NOTE, optionsError, type PreflightDeps, runPreflight, systemDeps } from "../shared/preflight.ts"
import {
  approvalPrompt,
  runSlice,
  SLICE_DESCRIPTION,
  SLICE_INPUT,
  SLICE_TOOL,
  type SliceDeps,
  systemSliceDeps,
  WriteRefused,
} from "../shared/slice.ts"
import { type Assignment, bindHandoff, handoffVerified, type VerifyProgress, verifyWithHelper } from "./handoff.ts"

/** How long a store pin lookup (a `git rev-parse`) is reused. */
const PIN_CACHE_MS = 5_000

/**
 * The directory this bundle sits in, where the build puts `bd-embedded-write-runner.js`. pi
 * loads an extension through jiti, which keeps `import.meta.url` on the file but evaluates the
 * module from a `data:` URL, so Bun's own `import.meta.dir` does not name the directory.
 */
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url))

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

/** Who a session is: the actor its `bd` calls write under, and whether pi-subagents started it. */
export type SessionIdentity = { actor: string; child: boolean }

/** The `session_start` reasons whose session may predate this extension: `new` and `fork` make a fresh session id. */
const RESUMABLE_STARTS: ReadonlySet<string> = new Set(["startup", "reload", "resume"])

/** How long a claim migration that left work waits before a bash call naming `bd` retries it. */
const MIGRATION_RETRY_MS = 60_000

/** A `bd` word anywhere in a command, quoted or not. */
const BD_WORD = /(?:^|[^\w.-])bd(?=$|[^\w.-])/

/** Seams for tests; production passes none. */
export type BeadsPiDeps = {
  env?: NodeJS.ProcessEnv
  /** Replaces the whole store lookup; without it the lookup is `pinCandidates`, then a `stat` of each. */
  pinFor?: (cwd: string) => string | undefined
  /** Replaces `sessionPinCandidates`, the Git lookup of the `.beads` paths to check. */
  pinCandidates?: (cwd: string) => readonly string[]
  readHeader?: (file: string) => SessionHeaderView | undefined
  runnerLookup?: ShellGateDeps["runnerLookup"]
  preflight?: (env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal) => PreflightDeps
  now?: () => number
  /** Replaces `os.hostname()` for the epic host check. */
  hostname?: () => string
  verifyProgress?: VerifyProgress
  /** Replaces the `beads_overview` script run. */
  overviewExec?: OverviewExec
  /** The package's `skills/` directory, whose skills leave the prompt without a store. */
  skillsDirectory?: string
  /** Replaces the real bd and git runners of `beads_slice`; `authorize` is the Pi confirmation. */
  slice?: (cwd: string, env: NodeJS.ProcessEnv, authorize: SliceDeps["authorize"]) => SliceDeps
  /** Replaces the bd runner of the resumed-session claim migration. */
  run?: BdRun
  /** Receives the detached claim migration of each session start; tests join it. */
  detach?: (task: Promise<unknown>) => void
}

/** The tools this extension registers, all left out of the model's requests without a Beads store. */
export const BEADS_PI_TOOLS: readonly string[] = ["beads_preflight", OVERVIEW_TOOL, FORMULAS_TOOL, SLICE_TOOL]

/** Whether `file` sits inside `directory`, both compared as real paths. */
function isInside(file: string, directory: string): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return resolve(path)
    }
  }
  const relation = relative(real(directory), real(file))
  return relation !== "" && !relation.startsWith("..") && !isAbsolute(relation)
}

type Pending = { advisories: string[] }

export function setupBeadsPi(pi: ExtensionAPI, deps: BeadsPiDeps = {}): void {
  const now = deps.now ?? Date.now
  const readHeader = deps.readHeader ?? readSessionHeader
  // A pi started from a shell this plugin pinned inherits that pin; each session resolves its own.
  const baseEnv = (): NodeJS.ProcessEnv => withoutInheritedPin(deps.env ?? process.env)
  const calls = claimedCalls()
  const pins = new Map<string, { at: number; pin: string | undefined; candidates?: readonly string[] }>()
  const identities = new Map<string, SessionIdentity>()
  const pending = new Map<string, Pending>()
  const handoffKey = Symbol.for("com.srobroek.beads.pi.handoffs.v1")
  const registry = globalThis as typeof globalThis & { [handoffKey]?: Map<string, Assignment> }
  registry[handoffKey] ??= new Map<string, Assignment>()
  const handoffs = registry[handoffKey]
  const helper = join(EXTENSION_DIR, "../skills/beads-guide/work_check.py")
  const verify = deps.verifyProgress ?? verifyWithHelper(helper)

  const freshPinFor = (cwd: string): string | undefined => {
    if (deps.pinFor !== undefined) {
      const pin = deps.pinFor(cwd)
      pins.set(cwd, { at: now(), pin })
      return pin
    }
    const candidates = (deps.pinCandidates ?? sessionPinCandidates)(cwd)
    const pin = existingStore(candidates)
    pins.set(cwd, { at: now(), pin, candidates })
    return pin
  }
  const cachedPinFor = (cwd: string): string | undefined => {
    const hit = pins.get(cwd)
    if (hit !== undefined && now() - hit.at < PIN_CACHE_MS) return hit.pin
    return freshPinFor(cwd)
  }
  /**
   * The pin lookup of the loadout hook, which pi runs on every turn. A cached miss is not trusted,
   * since `bd init` may just have made the store: the paths the last Git lookup found are checked
   * again, a `stat` each, so a warm turn runs no Git.
   */
  const loadoutPinFor = (cwd: string): string | undefined => {
    const hit = pins.get(cwd)
    if (hit === undefined || now() - hit.at >= PIN_CACHE_MS || hit.candidates === undefined) return freshPinFor(cwd)
    if (hit.pin !== undefined) return hit.pin
    const pin = existingStore(hit.candidates)
    if (pin !== undefined) pins.set(cwd, { ...hit, at: now(), pin })
    return pin
  }

  // The session directory the surface is judged in, from the latest session event.
  let surfaceCwd: string | undefined
  /**
   * The `prepareLoadout` hook of every Beads tool. pi runs it whenever it prepares the tool
   * declarations (each run, each turn, each loadout change); without a store the Beads tools stay
   * in the user's active list but their declarations leave the request.
   */
  const hideWithoutStore = (): ToolLoadoutChanges | undefined => {
    if (surfaceCwd === undefined || beadsSurfaceFor(surfaceCwd, baseEnv(), loadoutPinFor).tools) return undefined
    return { hiddenDeclarations: BEADS_PI_TOOLS }
  }
  const skillsDirectory = deps.skillsDirectory ?? join(EXTENSION_DIR, "../skills")

  pi.on("session_start", (event, ctx) => {
    surfaceCwd = ctx.cwd
    if (RESUMABLE_STARTS.has(event.reason)) {
      const { actor, child } = identityOf(ctx)
      if (!child) startMigration(actor, ctx.cwd, (message, type) => ctx.ui.notify(message, type))
    }
  })
  // Each run looks the store up afresh, so a store `bd init` just created shows on the next prompt.
  pi.on("before_agent_start", (event, ctx) => {
    surfaceCwd = ctx.cwd
    if (beadsSurfaceFor(ctx.cwd, baseEnv(), freshPinFor).skill) return undefined
    const skills = event.systemPromptOptions.skills
    for (let index = skills.length - 1; index >= 0; index--) {
      const skill = skills[index]
      if (skill !== undefined && isInside(skill.filePath, skillsDirectory)) skills.splice(index, 1)
    }
    return undefined
  })

  const identityOf = (ctx: ExtensionContext): SessionIdentity => {
    const manager = ctx.sessionManager
    const id = manager.getSessionId()
    const known = identities.get(id)
    if (known !== undefined) return known
    const parentSession = manager.getHeader()?.parentSession
    const header = parentSession === undefined || parentSession === "" ? { id } : { id, parentSession }
    const identity = {
      actor: piActor(sessionLineage(header, readHeader), actorHost(deps.env ?? process.env)),
      child: isSubagentChild({ env: deps.env ?? process.env, parentSession, sessionFile: manager.getSessionFile() }),
    }
    identities.set(id, identity)
    return identity
  }

  const detach =
    deps.detach ??
    ((task: Promise<unknown>) => {
      void task.catch((error) => console.error("srobroek.beads: claim migration failed", error))
    })
  /** In-flight claim migrations, by the root actor they run for. */
  const migrations = new Map<string, Promise<void>>()
  /** Root sessions whose last migration left a move or renewal that may still land, and when to try again. */
  const retries = new Map<string, { at: number; cwd: string; notify: (message: string, type: "info" | "warning") => void }>()
  /**
   * A started, reloaded or resumed session may have claimed before actors named the host. Its
   * live claims and its descendants' move to its actor, so bd lets it close them. pi kept no record
   * of the old actor, so a claim moves only when bd names this node as its granting node. A
   * subagent child is covered by its root's move.
   */
  const migrateResumed = async (actor: string, cwd: string, notify: (message: string, type: "info" | "warning") => void): Promise<void> => {
    retries.delete(actor)
    const env = actorEnvironment(pinnedEnvironment(cwd, baseEnv(), cachedPinFor), actor)
    const store = bdStoreDir(cwd, env)
    if (store === undefined) return
    const migration = await migrateLegacyClaims({
      actor,
      host: actorHost(deps.env ?? process.env),
      store,
      run: deps.run ?? runBdResult,
      deadline: now() + RELEASE_CEILING_MS,
      base: env,
      evidence: { recorded: [], descendants: true },
      hold: deps.run === undefined ? holdStoreWrites : undefined,
    })
    if (!migrationSettled(migration)) retries.set(actor, { at: now() + MIGRATION_RETRY_MS, cwd, notify })
    const notice = legacyMigrationNotice(migration, actor)
    if (notice !== undefined) notify(notice, migration.failures.length > 0 || migration.refused.length > 0 ? "warning" : "info")
  }
  const startMigration = (actor: string, cwd: string, notify: (message: string, type: "info" | "warning") => void): void => {
    if (migrations.has(actor)) return
    const task = migrateResumed(actor, cwd, notify).finally(() => migrations.delete(actor))
    migrations.set(actor, task)
    detach(task)
  }
  /**
   * Before a bash call that names `bd`: start a due retry, then wait (within the call budget) for every
   * migration that covers this session, so its first `bd close` meets the moved claim.
   */
  const joinMigrations = async (actor: string, command: string): Promise<void> => {
    if (!BD_WORD.test(command)) return
    for (const [root, retry] of retries) if (actorCovers(root, actor) && now() >= retry.at) startMigration(root, retry.cwd, retry.notify)
    const running = [...migrations].filter(([root]) => actorCovers(root, actor)).map(([, task]) => task)
    if (running.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TOOL_CALL_BUDGET_MS)
      timer.unref?.()
    })
    await Promise.race([Promise.allSettled(running), budget])
    clearTimeout(timer)
  }

  const gateBash = async (input: { command?: unknown }, callID: string, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
    const command = input.command
    if (typeof command !== "string" || command.trim() === "") return undefined
    const { actor } = identityOf(ctx)
    await joinMigrations(actor, command)
    const cwd = ctx.cwd
    const selection = selectStore(cwd, baseEnv(), cachedPinFor)
    const decision = await decideShell(command, cwd, {
      options: undefined,
      actor,
      env: selection.env,
      callID,
      deadline: now() + TOOL_CALL_BUDGET_MS,
      runnerLookup: deps.runnerLookup ?? (() => embeddedWriteRunner(EXTENSION_DIR)),
    })
    if (decision.kind === "block") return { block: true, reason: `${decision.cause}; ${decision.resolution}. (beads gate ${decision.gate})` }
    input.command = [...selectionExports(selection), decision.command].join("\n")
    pending.set(callID, { advisories: decision.advisories })
    return undefined
  }

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "subagent") {
      const key = `${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`
      if (!claimCall(calls, key)) return undefined
      const binding = bindHandoff(event.input as Record<string, unknown>, () => ({
        cwd: ctx.cwd,
        store: bdStoreDir(ctx.cwd, pinnedEnvironment(ctx.cwd, baseEnv(), cachedPinFor)),
        parent: ctx.sessionManager.getSessionFile(), actor: identityOf(ctx).actor, now: now(),
      }), helper)
      if (typeof binding === "string") {
        // Progress tracking could not be attached: warn and let the native dispatch run untracked.
        ctx.ui?.notify?.(`Beads handoff not tracked: ${binding}`, "warning")
        return undefined
      }
      if (binding) handoffs.set(key, binding)
      return undefined
    }
    if (event.toolName !== "bash") return undefined
    if (!claimCall(calls, `${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`)) return undefined
    const input = event.input as { command?: unknown }
    return keptAlive(() => gateBash(input, event.toolCallId, ctx))
  })

  pi.on("tool_execution_end", (event, ctx) => {
    if (event.toolName === "subagent") handoffs.delete(`${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`)
  })
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName === "subagent") {
      const key = `${ctx.sessionManager.getSessionId()}\0${event.toolCallId}`
      const binding = handoffs.get(key)
      if (event.isError) return undefined
      // A call left untracked at dispatch (the call hook warned) keeps its native result.
      if (!binding) return undefined
      if (binding?.background) {
        const receipt = event.details as { mode?: string; asyncId?: string; runId?: string; results?: unknown[] } | undefined
        if (receipt?.mode === "single" && receipt.asyncId && receipt.asyncId === receipt.runId && Array.isArray(receipt.results) && receipt.results.length === 0) {
          return { content: event.content, details: receipt, structuredContent: { handoff: "pending", runId: receipt.asyncId, bead: binding.bead } }
        }
      } else if (binding && await handoffVerified(binding, event.details, readHeader, verify, baseEnv())) return undefined
      const failure: Record<string, string> = { handoff: "unverified", bead: binding.bead, event: binding.event }
      const why = `for ${binding.bead} (event ${binding.event})`
      return { isError: true, details: { ...failure, results: [] }, structuredContent: failure, content: [{ type: "text" as const,
        text: `Handoff unverified ${why}. Do not mark it complete. Inspect the worker session and bead comments; recover the checkpoint before retrying.`,
      }] }
    }
    if (event.toolName !== "bash") return undefined
    const call = pending.get(event.toolCallId)
    if (call === undefined) return undefined
    pending.delete(event.toolCallId)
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
    prepareLoadout: hideWithoutStore,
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
    prepareLoadout: hideWithoutStore,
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
    prepareLoadout: hideWithoutStore,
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

  pi.registerTool({
    name: SLICE_TOOL,
    label: "Beads: release slices",
    description: SLICE_DESCRIPTION,
    promptSnippet: "Check, move or cut release slices (release.model rc)",
    // SAFETY: SLICE_INPUT is a plain JSON Schema object literal, the shape TSchema describes;
    // pi reads it as JSON Schema and never calls TypeBox methods on it.
    parameters: SLICE_INPUT as unknown as TSchema,
    prepareLoadout: hideWithoutStore,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // The tool reads and writes as this session's bash calls would: its store pin and its actor.
      const env = actorEnvironment(pinnedEnvironment(ctx.cwd, baseEnv(), cachedPinFor), identityOf(ctx).actor)
      const outcome = await runSlice(params, (deps.slice ?? systemSliceDeps)(ctx.cwd, env, sliceAuthorizer(ctx)))
      // A readiness-only cut answers with its blockers, and a write the user did not approve answers
      // with its planned commands; every other refusal or failed write is an error.
      const readinessOnly = outcome.metadata.readiness !== undefined && (params as { tag?: unknown }).tag === undefined
      const unapproved = outcome.metadata.planned !== undefined
      if (!outcome.metadata.ok && !readinessOnly && !unapproved) throw new Error(outcome.content)
      return { content: [{ type: "text" as const, text: outcome.content }], details: outcome.metadata }
    },
  })
}

/**
 * The Pi confirmation for a `beads_slice` write: with a UI, ask the user, listing every bead and
 * command; without one, refuse, so the tool returns the planned commands and writes nothing.
 */
export function sliceAuthorizer(ctx: Pick<ExtensionContext, "hasUI" | "ui">): NonNullable<SliceDeps["authorize"]> {
  return async (action, beads, commands) => {
    if (!ctx.hasUI) throw new WriteRefused(`${SLICE_TOOL} ${action} needs confirmation, and this session has no UI to ask`)
    const { title, message } = approvalPrompt(action, beads, commands)
    if (!(await ctx.ui.confirm(title, message))) throw new WriteRefused(`the user declined the ${SLICE_TOOL} ${action}`)
  }
}

export default function (pi: ExtensionAPI): void {
  setupBeadsPi(pi)
}
