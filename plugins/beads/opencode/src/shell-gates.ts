/**
 * The beads plugin's one `shell` decision. It refuses no command for policy: the guards that
 * remain protect data, namely the binary-hook guard and the embedded-write runner that
 * serialises writers to an embedded store.
 *
 * Order: binary-hook guard, actor advisory, embedded-write runner rewrite, create-slice advisory, subagent actor
 * prefix. The store pin is not a command rewrite on OpenCode: `shell.create.before`
 * sets `BEADS_DIR` in the child's environment.
 */

import { decideActorParsed } from "@srobroek/opencode-lib/bd-actor-gate"
import {
  decideEmbeddedWrite,
  type EmbeddedWriteRunnerLookup,
  embeddedWriteRunner,
  resolveBdTargets,
  writeWaitFromOptions,
} from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { type Gate, gateEnabled, type Options } from "@srobroek/opencode-lib/beads-host"
import { parse } from "@srobroek/opencode-lib/beads-shell"
import { bdCreateSliceAdvisory, type ReleaseModelLookup } from "./bd-create-slice-advisory.ts"
import { protectBinaryHookCommands } from "./binary-hooks.ts"

/**
 * One budget for the whole call. OpenCode has no hook timeout, but a gate that waits
 * forever stalls the turn, so admission and every gate draw on the same deadline.
 */
export const TOOL_CALL_BUDGET_MS = 25_000

export type ShellDecision =
  | { kind: "block"; gate: string; cause: string; resolution: string; refusal?: string }
  | { kind: "allow"; command: string; advisories: string[] }

export type ShellGateDeps = {
  options: Options | undefined
  /** The actor a subagent writes under, prefixed onto every shell call; `undefined` in a main session. */
  actor: string | undefined
  /** The environment the child shell starts from, with this plugin's store pin applied. */
  env: NodeJS.ProcessEnv
  callID: string
  deadline: number
  runnerLookup?: () => EmbeddedWriteRunnerLookup
  /** Reads a store's `release.model` for the create-slice advisory; the default runs `bd config get` and caches per store. */
  releaseModel?: ReleaseModelLookup
}

const BINARY_HOOKS_NOTE = "# Beads hooks skipped to keep the existing (binary) Git hooks intact."

function block(gate: Gate, cause: string, resolution = "inspect the command and retry"): ShellDecision {
  return { kind: "block", gate, cause, resolution }
}

/**
 * A refusal whose text every host shows exactly as written, with no resolution, gate name or disable advice
 * after it: the write lock's refusal ends with its own closing sentence, and nothing may follow that.
 */
function blockVerbatim(gate: Gate, refusal: string): ShellDecision {
  return { kind: "block", gate, cause: refusal, resolution: "", refusal }
}

/** The text a host shows for a refusal: the verbatim refusal if there is one, else the cause, resolution and gate. */
export function refusalText(decision: Extract<ShellDecision, { kind: "block" }>): string {
  return decision.refusal ?? `${decision.cause}; ${decision.resolution}. (beads gate ${decision.gate})`
}

/**
 * The fixed prefix every subagent shell call starts with. `bd` resolves its actor as
 * `--actor`, then BEADS_ACTOR, then BD_ACTOR, so the prefix clears an inherited BEADS_ACTOR and
 * exports BD_ACTOR, the lowest choice. Whatever the agent sets later in its own command wins by
 * normal shell order and bd precedence; no parse decides whether to inject.
 */
export function withActorPrefix(command: string, actor: string): string {
  return `unset BEADS_ACTOR; export BD_ACTOR='${actor.replaceAll("'", "'\\''")}'; ${command}`
}

/** The environment a subagent command starts from once the actor prefix has run. */
export function actorEnvironment(env: NodeJS.ProcessEnv, actor: string | undefined): NodeJS.ProcessEnv {
  if (actor === undefined) return env
  const { BEADS_ACTOR: _cleared, ...rest } = env
  return { ...rest, BD_ACTOR: actor }
}

/**
 * Decide one `shell` call. Never throws: an unexpected error lets the command through as written,
 * with only the actor prefix, since no policy gate is left to fail closed.
 */
export async function decideShell(command: string, cwd: string, deps: ShellGateDeps): Promise<ShellDecision> {
  try {
    return await decide(command, cwd, deps)
  } catch {
    return { kind: "allow", command: deps.actor === undefined ? command : withActorPrefix(command, deps.actor), advisories: [] }
  }
}

async function decide(original: string, cwd: string, deps: ShellGateDeps): Promise<ShellDecision> {
  const { options, deadline } = deps
  const on = (gate: Gate): boolean => gateEnabled(options, gate)
  const advisories: string[] = []
  let command = original
  let hooksSkipped = false

  if (on("binary-git-hooks")) {
    const hookGuard = protectBinaryHookCommands({ command }, command, cwd)
    if (hookGuard?.kind === "block") return block("binary-git-hooks", hookGuard.reason)
    if (hookGuard?.kind === "rewrite" && typeof hookGuard.input.command === "string") {
      command = hookGuard.input.command
      hooksSkipped = true
    }
  }

  // The write plan is resolved once, where the lock runs the write.
  const targets = resolveBdTargets(command, cwd, deps.env)
  // The command the plan was resolved for, before any runner rewrite.
  const planned = command
  // A command the parser cannot read is not refused for it; the write planner still sees its text.
  const parsed = parse(command)

  // Only a subagent has an injected actor to lose. A main session chooses its own actor, so
  // there is nothing for the gate to attribute and it stays silent.
  if (on("bd-actor-gate") && deps.actor !== undefined && !parsed.unknown) {
    const env = actorEnvironment(deps.env, deps.actor)
    const decision = decideActorParsed(parsed, env)
    // A subagent's calls start with the plugin's actor prefix, so reaching a refusal here means
    // the command itself cleared or blanked the actor. This gate guards against forgetting
    // attribution, not against deliberate evasion, so it only warns.
    if (decision.kind === "block") advisories.push(decision.reason)
    else if (decision.kind === "advisory") advisories.push(decision.text)
  }

  // Serialising writers to an embedded store is data safety, not policy: it stays.
  if (on("bd-embedded-write-lock")) {
    const embedded = await decideEmbeddedWrite(
      parsed,
      cwd,
      deps.env,
      deps.callID,
      deadline,
      deps.runnerLookup ?? embeddedWriteRunner,
      writeWaitFromOptions(options),
      targets.plan,
    )
    if (embedded?.kind === "block") return blockVerbatim("bd-embedded-write-lock", embedded.reason)
    if (embedded?.kind === "rewrite") command = embedded.command
  }

  // Release-slice rules are guidance. The advisory runs after the write lock has decided, on the
  // command as written, so it cannot change that decision; any error drops the advisory alone.
  if (on("bd-create-slice-advisory") && !parsed.unknown) {
    try {
      const slice = await bdCreateSliceAdvisory(planned, deps.env, { targets, lookup: deps.releaseModel, deadline })
      if (slice !== undefined) advisories.push(slice)
    } catch {
      // No advisory.
    }
  }

  // The actor prefix goes on after the runner rewrite so the executed command keeps it.
  if (deps.actor !== undefined) command = withActorPrefix(command, deps.actor)
  if (hooksSkipped && command !== original) {
    command = `${BINARY_HOOKS_NOTE}\n${command}`
    advisories.push("Hooks were skipped to keep the existing (binary) Git hooks intact.")
  }
  return { kind: "allow", command, advisories }
}
