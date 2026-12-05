/**
 * Claude Code hooks for the beads plugin, run by `hooks/claude-hooks.json`:
 *
 *   bun dist/claude-hook.js session-start  # SessionStart: `bd prime` and the session-start
 *                                          # advisories as context, BEADS_DIR for later shells
 *   bun dist/claude-hook.js pre-tool-use   # PreToolUse on Bash: the shell gates
 *
 * The decision is the one the OpenCode plugin runs on `shell` (`decideShell`): a data-safety
 * refusal becomes `permissionDecision: "deny"`, a rewrite becomes `updatedInput`, and
 * advisories become `additionalContext`. Claims, lease heartbeats, the stop nudge, subagent
 * routing and goal handling stay OpenCode-only.
 *
 * Every failure of the hook itself is non-blocking: it writes to stderr and exits 0, so
 * Claude Code goes on as if the plugin were absent.
 */

import { randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import { actorHost } from "@srobroek/opencode-lib/beads-host"
import { type BdRun, bdStoreDir, holdStoreWrites, lifecycleBdEnvironment, runBdResult } from "./gate-admission.ts"
import { legacyMigrationNotice, migrateLegacyClaims } from "./legacy-claims.ts"
import { readPrime } from "./prime.ts"
import { type StartDeps, sessionStartAdvisories } from "./session-start.ts"
import { decideShell, type ShellGateDeps, TOOL_CALL_BUDGET_MS, withActorPrefix } from "./shell-gates.ts"
import { pinnedEnvironment, selectionExports, selectStore } from "./store-pin.ts"

/** The fields of Claude Code's hook input this hook reads. */
export type HookInput = {
  session_id?: string
  /** SessionStart only: `startup`, `resume`, `clear` or `compact`. */
  source?: string
  cwd?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  tool_use_id?: string
  agent_id?: string
  agent_type?: string
}

export type PreToolUseOutput = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse"
    permissionDecision?: "deny"
    permissionDecisionReason?: string
    updatedInput?: Record<string, unknown>
    additionalContext?: string
  }
}

export type SessionStartOutput = { hookSpecificOutput: { hookEventName: "SessionStart"; additionalContext: string } }

/** Claude Code caps `additionalContext` at 10,000 characters and moves the rest to a file. */
export const CONTEXT_CAP = 10_000

const TRUNCATED = "\n\n[beads context truncated; run `bd prime` for the rest]"

/** A parameter, command or arithmetic expansion, or a backtick substitution. */
const EXPANSION = /[$`]/

/** Commands no gate looks at skip the gates: no `bd`, `git` or `gh` word anywhere, with or without its quotes, and no expansion. */
const GATED_WORD = /(?:^|[^\w.-])(?:bd|git|gh)(?=$|[^\w.-])/

/**
 * The actor a subagent writes under, prefixed onto each of its shell calls as the OpenCode
 * plugin does: `claude/<host>/<session>/<agent type>/<agent id>`. A main session has none.
 */
export function claudeActor(input: HookInput, host: string = actorHost()): string | undefined {
  if (input.agent_id === undefined || input.agent_id === "") return undefined
  const session = input.session_id !== undefined && input.session_id !== "" ? input.session_id : "session"
  const agent = input.agent_type !== undefined && input.agent_type !== "" ? input.agent_type : "subagent"
  return `claude/${host}/${session}/${agent}/${input.agent_id}`
}

export type ClaudeDeps = {
  env: NodeJS.ProcessEnv
  /** Overrides the time the gates may take; defaults to `TOOL_CALL_BUDGET_MS`. */
  budgetMs?: number
  pinFor?: (cwd: string) => string | undefined
  runnerLookup?: ShellGateDeps["runnerLookup"]
}

/** The PreToolUse answer for one Bash call, or `undefined` to leave it to Claude Code. */
export async function claudeDecision(input: HookInput, deps: ClaudeDeps): Promise<PreToolUseOutput | undefined> {
  if (input.tool_name !== "Bash") return undefined
  const toolInput = input.tool_input ?? {}
  const command = toolInput.command
  if (typeof command !== "string" || command.trim() === "") return undefined
  const actor = claudeActor(input, actorHost(deps.env))
  // No gate looks at a command without bd, git or gh, but a script or tool it runs may call `bd`,
  // so a subagent's command still starts with its actor.
  // Quotes and backslashes are dropped first, so `g''h` is the word `gh` the shell will run. A `$` or a
  // backtick may put a program in command position, which `mayCreatePr` reads as a possible `gh`.
  if (!GATED_WORD.test(command) && !GATED_WORD.test(command.replace(/['"\\]/g, "")) && !EXPANSION.test(command))
    return actor === undefined
      ? undefined
      : {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            updatedInput: { ...toolInput, command: withActorPrefix(command, actor) },
          },
        }
  const cwd = input.cwd ?? process.cwd()
  const env = pinnedEnvironment(cwd, deps.env, deps.pinFor)
  const decision = await decideShell(command, cwd, {
    options: undefined,
    actor,
    env,
    callID: input.tool_use_id ?? randomUUID(),
    deadline: Date.now() + (deps.budgetMs ?? TOOL_CALL_BUDGET_MS),
    runnerLookup: deps.runnerLookup,
  })
  if (decision.kind === "block")
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${decision.cause}; ${decision.resolution}. (beads gate ${decision.gate})`,
      },
    }
  const rewritten = decision.command !== command
  if (!rewritten && decision.advisories.length === 0) return undefined
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      ...(rewritten ? { updatedInput: { ...toolInput, command: decision.command } } : {}),
      ...(decision.advisories.length > 0 ? { additionalContext: decision.advisories.join("\n\n") } : {}),
    },
  }
}

/** `bd prime` and the advisories within `cap`: advisories go first, from the last, then `bd prime` is cut. */
export function sessionContext(prime: string, advisories: readonly string[], cap = CONTEXT_CAP): string {
  const text = (kept: readonly string[]) => [prime, ...kept].filter((part) => part !== "").join("\n\n")
  const kept = [...advisories]
  while (kept.length > 0 && text(kept).length > cap) kept.pop()
  const joined = text(kept)
  return joined.length <= cap ? joined : `${joined.slice(0, cap - TRUNCATED.length)}${TRUNCATED}`
}

export type StartHookDeps = {
  env: NodeJS.ProcessEnv
  run?: BdRun
  pinFor?: (cwd: string) => string | undefined
  start?: Pick<StartDeps, "hooksAdvisory" | "identity">
}

/** The SessionStart sources that continue a session that may predate actors naming the host. */
const RESUMED_SOURCES: ReadonlySet<string> = new Set(["resume", "compact"])

/**
 * A resumed session's subagents may have claimed before actors named the host. Their live
 * claims, under `claude/<session>/`, move to `claude/<host>/<session>/`, so bd lets the
 * subagents close them. The hook keeps no record of old actors, so a claim moves only when bd
 * names this node as its granting node; the others stay, and the notice names the manual move.
 * A lease a move dropped is renewed on the next resume. Returns the notice for the session context, if any.
 */
export async function migrateResumedSubagentClaims(
  input: HookInput,
  cwd: string,
  env: NodeJS.ProcessEnv,
  deps: Pick<StartHookDeps, "run">,
): Promise<string | undefined> {
  if (input.source === undefined || !RESUMED_SOURCES.has(input.source) || input.session_id === undefined || input.session_id === "") return undefined
  const base = lifecycleBdEnvironment(cwd, env)
  const store = bdStoreDir(cwd, base)
  if (store === undefined) return undefined
  const host = actorHost(env)
  const actor = `claude/${host}/${input.session_id}`
  const migration = await migrateLegacyClaims({
    actor,
    host,
    store,
    run: deps.run ?? runBdResult,
    deadline: Date.now() + TOOL_CALL_BUDGET_MS,
    base,
    evidence: { recorded: [], descendants: true },
    hold: deps.run === undefined ? holdStoreWrites : undefined,
  })
  return legacyMigrationNotice(migration, actor)
}

/** The SessionStart answer and the environment lines for `CLAUDE_ENV_FILE`. */
export async function sessionStart(
  input: HookInput,
  deps: StartHookDeps,
): Promise<{ output?: SessionStartOutput; exports: string[] }> {
  const cwd = input.cwd ?? process.cwd()
  // One selection: prime, the advisories and the exported lines all use the session's store.
  const selection = selectStore(cwd, deps.env, deps.pinFor)
  const exports = selectionExports(selection)
  const prime = await readPrime(cwd, lifecycleBdEnvironment(cwd, selection.env), deps.run ?? runBdResult).catch(() => "")
  const migrated = await migrateResumedSubagentClaims(input, cwd, selection.env, deps).catch(() => undefined)
  const advisories = [
    ...(migrated === undefined ? [] : [migrated]),
    ...sessionStartAdvisories(cwd, {
      env: selection.env,
      binaryHooks: true,
      pinFor: deps.pinFor,
      ...deps.start,
    }),
  ]
  const context = sessionContext(prime, advisories)
  return {
    ...(context === "" ? {} : { output: { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } }),
    exports,
  }
}

/** The hook budget `BEADS_CLAUDE_HOOK_BUDGET_MS` asks for, when it is a positive number below the default. */
export function hookBudgetMs(env: NodeJS.ProcessEnv): number | undefined {
  const asked = Number(env.BEADS_CLAUDE_HOOK_BUDGET_MS)
  return Number.isFinite(asked) && asked > 0 && asked < TOOL_CALL_BUDGET_MS ? asked : undefined
}

async function main(argv: string[]): Promise<void> {
  const subcommand = argv[0]
  try {
    const input = JSON.parse(await Bun.stdin.text()) as HookInput
    if (subcommand === "pre-tool-use") {
      const output = await claudeDecision(input, { env: process.env, budgetMs: hookBudgetMs(process.env) })
      if (output !== undefined) await Bun.write(Bun.stdout, JSON.stringify(output))
    } else if (subcommand === "session-start") {
      const { output, exports } = await sessionStart(input, { env: process.env })
      const envFile = process.env.CLAUDE_ENV_FILE
      if (envFile !== undefined && envFile !== "" && exports.length > 0) appendFileSync(envFile, `${exports.join("\n")}\n`)
      if (output !== undefined) await Bun.write(Bun.stdout, JSON.stringify(output))
    } else {
      console.error(`srobroek beads hook: unknown subcommand ${JSON.stringify(subcommand ?? "")}`)
    }
  } catch (error) {
    console.error(`srobroek beads hook: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// Exit right away: the hook process runs no bd write and holds no lock, so ending it cannot cut one short.
if (import.meta.main) await main(process.argv.slice(2)).finally(() => process.exit(0))

export default main
