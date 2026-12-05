/**
 * The OpenCode side of the beads plugin: settings, refusal text, actor identity and
 * shell-call input. Everything else in this package is harness-neutral and imports
 * from here rather than from `@opencode/plugin`.
 */

import { hostname as osHostname } from "node:os"
import { isAbsolute, resolve } from "node:path"

/** Gates the plugin options can switch off: `{ gates: { "<gate>": { enabled: false } } }` or `{ gates: { "<gate>": false } }`. */
export const GATES = [
  "bead-agent-routing",
  "binary-git-hooks",
  "bd-actor-gate",
  "bd-create-slice-advisory",
  "bd-embedded-write-lock",
  "beads-dir-pin",
  "beads-prime",
  "beads-claim-tracking",
  "beads-stop-nudge",
  "beads-claim-release",
  "bd-lease-heartbeat",
  "beads-session-advisories",
  "beads-skills",
] as const

export type Gate = (typeof GATES)[number]

export type Options = Readonly<Record<string, unknown>>

/** Whether a gate is on. Every gate defaults to on; only an explicit `false` turns one off. */
export function gateEnabled(options: Options | undefined, gate: Gate): boolean {
  const gates = options?.gates
  if (gates === null || typeof gates !== "object") return true
  const value = (gates as Record<string, unknown>)[gate]
  if (value === false) return false
  if (value !== null && typeof value === "object") return (value as Record<string, unknown>).enabled !== false
  return true
}

/** One refusal string: the cause, what to do, and how to switch the gate off. */
export function blockReason(input: { gate: string; cause: string; resolution: string }): string {
  return `${input.cause}; ${input.resolution}. Disable: set the srobroek.beads plugin option gates.${input.gate}.enabled=false`
}

/** A gate refusal. Thrown from `execute.before`, so the model sees it as the tool error. */
export class GateRefusal extends Error {
  readonly gate: string
  constructor(gate: string, cause: string, resolution = "inspect the command and retry") {
    super(blockReason({ gate, cause, resolution }))
    this.name = "GateRefusal"
    this.gate = gate
  }
}

/** Where a session sits in its spawn tree. */
export type SessionChain = { sessionID: string; parentID?: string; rootID: string; agent?: string }

/** A host label as it may appear in an actor: letters, digits, `.`, `_` and `-`, at most 64 characters. */
const HOST_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * The machine an actor names: `BEADS_NODE_ID` from `env` when it is a usable label, else the process's own
 * `BEADS_NODE_ID` (an injected environment that names no label is still this process's machine), else the
 * short hostname (up to its first dot), else `unknown`. The same label identifies the machine for `bd reclaim`.
 */
export function actorHost(env: NodeJS.ProcessEnv = process.env, hostname: () => string = osHostname): string {
  const clean = (value: string | undefined): string | undefined => {
    const label = value?.trim().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64)
    return label !== undefined && HOST_SEGMENT.test(label) ? label : undefined
  }
  let short: string | undefined
  try {
    short = clean(hostname().split(".")[0])
  } catch {
    short = undefined
  }
  return clean(env.BEADS_NODE_ID) ?? clean(process.env.BEADS_NODE_ID) ?? short ?? "unknown"
}

/**
 * The actor this machine gave `actor` before actors named the host: `actor` with its host segment
 * removed, only when that segment is this machine's `host`. A session resumed across the upgrade
 * still holds claims under it. Any other actor has no legacy form: an actor without a host segment
 * does not name a machine, so the host is never stripped to compare two actors in general.
 */
export function legacyActor(actor: string, host: string = actorHost()): string | undefined {
  const [harness, segment, ...rest] = actor.split("/")
  if (harness === undefined || segment !== host || rest.length === 0) return undefined
  return [harness, ...rest].join("/")
}

/** `bd close` refusing a bead another actor holds: `cannot close <id>: assignee is "<holder>", actor is "<actor>"; reclaim or ...`. */
const CLOSE_REFUSAL = /cannot close (\S+): assignee is "([^"]*)", actor is "([^"]*)"/g

/** `bd heartbeat` refusing a bead another actor holds: `heartbeat <id>: issue already claimed by <holder>`. It does not name the caller. */
const HEARTBEAT_REFUSAL = /heartbeat (\S+): issue already claimed by (\S+)/g

const SAFE_WORD = /^[A-Za-z0-9][A-Za-z0-9._\/:@+=-]*$/

const shellWord = (word: string): string => (SAFE_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

/**
 * What to show the agent when `bd close` or `bd heartbeat` refused a bead held by this session's own
 * legacy actor (`legacyActor(actor, host)`): the guarded command that moves the claim, and what to do
 * with it. `output` is what the shell printed, `actor` the `BD_ACTOR` the command ran under. Any other
 * holder, any other refusal and a `close` refusal naming another caller give `undefined`: bd's text
 * stands alone. Nothing here runs the command.
 */
export function legacyReassignHint(output: string, actor: string | undefined, host: string = actorHost()): string | undefined {
  if (actor === undefined || actor === "") return undefined
  const legacy = legacyActor(actor, host)
  if (legacy === undefined) return undefined
  const ids = new Set<string>()
  for (const [, id, holder, caller] of output.matchAll(CLOSE_REFUSAL))
    if (id !== undefined && holder === legacy && caller === actor) ids.add(id)
  for (const [, id, holder] of output.matchAll(HEARTBEAT_REFUSAL)) if (id !== undefined && holder === legacy) ids.add(id)
  if (ids.size === 0) return undefined
  const commands = [...ids].map(
    (id) => `bd update ${shellWord(id)} -a ${shellWord(actor)} --if-assignee ${shellWord(legacy)} --if-status in_progress`,
  )
  return `${commands.join("\n")}\nThis claim was made by this session before actors named the host. Run the command above to move it, then retry. Do not work around this with a different BD_ACTOR; ask the user for permission if you are unsure.`
}

/**
 * The run-scoped actor a subagent writes under: `opencode/<host>/<rootSessionID>/<agent>/<sessionID>`.
 * Claim tooling should match on the final session segment. A main session has none; it writes
 * under the actor its own environment or command chooses.
 */
export function agentActor(chain: SessionChain | undefined, host: string = actorHost()): string | undefined {
  if (chain === undefined || chain.parentID === undefined || chain.parentID === "") return undefined
  const agent = chain.agent !== undefined && chain.agent !== "" ? chain.agent : "subagent"
  return `opencode/${host}/${chain.rootID}/${agent}/${chain.sessionID}`
}

type SessionLookup = (sessionID: string) => Promise<{ parentID?: string } | undefined>

/** Walk `parentID` to the root session. A lookup failure stops the walk where it is. */
export async function sessionChain(
  sessionID: string,
  agent: string | undefined,
  lookup: SessionLookup,
  maxDepth = 16,
): Promise<SessionChain> {
  let parentID: string | undefined
  let rootID = sessionID
  let current = sessionID
  for (let depth = 0; depth < maxDepth; depth++) {
    let parent: string | undefined
    try {
      parent = (await lookup(current))?.parentID
    } catch {
      break
    }
    if (parent === undefined || parent === "") break
    if (depth === 0) parentID = parent
    rootID = parent
    current = parent
  }
  return { sessionID, parentID, rootID, agent }
}

/** The `shell` tool's input as the gates read it. */
export type ShellInput = { command: string; cwd: string }

/** Command and resolved working directory of a `shell` call; `workdir` is relative to the location. */
export function shellInput(input: unknown, directory: string): ShellInput | undefined {
  if (input === null || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  if (typeof record.command !== "string") return undefined
  const workdir = typeof record.workdir === "string" && record.workdir !== "" ? record.workdir : undefined
  const cwd = workdir === undefined ? directory : isAbsolute(workdir) ? workdir : resolve(directory, workdir)
  return { command: record.command, cwd }
}
