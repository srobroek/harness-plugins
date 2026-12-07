/**
 * The OpenCode side of the beads plugin: settings, refusal text, actor identity and
 * shell-call input. Everything else in this package is harness-neutral and imports
 * from here rather than from `@opencode/plugin`.
 */

import { hostname as osHostname } from "node:os"
import { isAbsolute, resolve } from "node:path"
import { type ShellWord, scanShell } from "./shell-command.ts"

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

  /** A refusal whose text is `text` exactly, with no resolution or disable advice added. */
  static verbatim(gate: string, text: string): GateRefusal {
    const refusal = new GateRefusal(gate, text)
    refusal.message = text
    return refusal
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

/**
 * `bd heartbeat` refusing a bead another actor holds: `heartbeat <id>: issue already claimed by <holder>`, the
 * holder running to the end of the line. It does not name the caller. With `--json` the same sentence is the
 * `error` string of a JSON object.
 */
const HEARTBEAT_REFUSAL = /^(?:Error: )?heartbeat (\S+): issue already claimed by (.+?)\s*$/gm

/** The JSON strings a `"error": "..."` member holds, decoded. */
function jsonErrors(output: string): string[] {
  const errors: string[] = []
  for (const [, literal] of output.matchAll(/"error"\s*:\s*("(?:[^"\\]|\\.)*")/g)) {
    try {
      const decoded: unknown = JSON.parse(literal as string)
      if (typeof decoded === "string") errors.push(decoded)
    } catch {
      // not a JSON string: nothing to decode
    }
  }
  return errors
}

/**
 * `bd update --claim` / `bd claim` refusing a bead another actor holds: `... issue already claimed by <holder>`, the
 * holder running to the end of the line. The text names the bead after `updating`/`claiming` when it names one; with
 * `--json` each refusal is a `failed[]` entry of `{ id, error }`.
 */
const CLAIM_REFUSAL = /issue already claimed by (.+?)\s*$/
const CLAIM_REFUSAL_ID = /(?:updating|claiming|claim)\s+(?:issue\s+)?(\S+?):/

/** The `(id, holder)` pairs a refused `bd update --claim` or `bd claim` printed; `fallback` names the bead when a line names none. */
function claimRefusals(output: string, fallback: string[]): Array<[string | undefined, string]> {
  const found: Array<[string | undefined, string]> = []
  for (const entry of output.matchAll(/\{[^{}]*?"id"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"error"\s*:\s*("(?:[^"\\]|\\.)*")/g)) {
    try {
      const id: unknown = JSON.parse(entry[1] as string)
      const error: unknown = JSON.parse(entry[2] as string)
      const holder = typeof error === "string" ? CLAIM_REFUSAL.exec(error)?.[1] : undefined
      if (typeof id === "string" && holder !== undefined) found.push([id, holder])
    } catch {
      // not a JSON string: nothing to decode
    }
  }
  if (found.length > 0) return found
  for (const line of output.split("\n")) {
    const holder = CLAIM_REFUSAL.exec(line)?.[1]
    if (holder === undefined) continue
    const id = CLAIM_REFUSAL_ID.exec(line)?.[1] ?? (fallback.length === 1 ? fallback[0] : undefined)
    found.push([id, holder])
  }
  return found
}

const SAFE_WORD = /^[A-Za-z0-9._/][A-Za-z0-9._/:@+=-]*$/

const shellWord = (word: string): string => (SAFE_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Global flags of bd that take the next word, which `--flag=value` spells in one. */
const GLOBAL_VALUE_FLAGS = new Set(["--actor", "--database", "--db", "-C", "--directory", "--dolt-auto-commit", "--mem-profile"])

/** The global flags that choose the ledger, which the move must repeat. */
const LEDGER_FLAGS = new Set(["--database", "--db", "-C", "--directory"])

/** A refused command read as one plain `bd close` or `bd heartbeat`: what to repeat to reach the same ledger. */
type RefusedCommand = { verb: string; words: string[]; ledger: { env: string[]; flags: string[] } }

/**
 * Read `command` as exactly one simple `bd <verb> ...` command with nothing around it: no other command, pipe,
 * substitution or wrapper. The ledger it chose is the `BEADS_DIR=` prefix and the `--db`, `--database`, `-C`,
 * `--directory` and `--global` flags. `undefined` when it is anything else, or when it chose its ledger or its
 * actor in a way that cannot be copied: an expansion, an `--actor` flag or a `BEADS_ACTOR`/`BD_ACTOR`/other
 * `BEADS_*`/`BD_*` prefix.
 */
function refusedCommand(command: string): RefusedCommand | undefined {
  const scan = scanShell(command)
  if (!scan.complete || scan.substitutions.length > 0 || scan.items.length !== 1) return undefined
  const item = scan.items[0]
  if (item === undefined || item.kind !== "command" || item.hereDocuments.length > 0) return undefined
  const words = item.words
  const env: string[] = []
  let at = 0
  while (at < words.length && ASSIGNMENT_WORD.test(command.slice(words[at]?.start, words[at]?.end))) {
    const word = words[at] as ShellWord
    const name = word.value.slice(0, word.value.indexOf("="))
    if (name === "BEADS_DIR") {
      if (word.expands) return undefined
      env.push(`BEADS_DIR=${shellWord(word.value.slice("BEADS_DIR=".length))}`)
    } else if (name.startsWith("BEADS_") || name.startsWith("BD_")) return undefined
    at++
  }
  const program = words[at]
  if (program === undefined || program.quoted || program.value !== "bd") return undefined
  at++
  const flags: string[] = []
  /** Read the global flag at `words[from]`: how many words it takes, or `undefined` when the command cannot be copied. */
  const readFlag = (from: number, skipUnknownValue: boolean): number | undefined => {
    const flag = words[from] as ShellWord
    const [name = ""] = flag.value.split("=", 1)
    const joined = flag.value.includes("=")
    const value = joined ? undefined : words[from + 1]
    if (name === "--actor" || (name.startsWith("--dolt-") && name !== "--dolt-auto-commit")) return undefined
    if (LEDGER_FLAGS.has(name)) {
      if (flag.expands || (joined ? false : value === undefined || value.expands)) return undefined
      flags.push(joined ? `${name}=${shellWord(flag.value.slice(name.length + 1))}` : `${name} ${shellWord((value as ShellWord).value)}`)
    } else if (name === "--global") flags.push(name)
    return skipUnknownValue && GLOBAL_VALUE_FLAGS.has(name) && !joined ? 2 : 1
  }
  while (at < words.length && words[at]?.value.startsWith("-") === true) {
    const step = readFlag(at, true)
    if (step === undefined) return undefined
    at += step
  }
  const verb = words[at]
  if (verb === undefined || verb.quoted) return undefined
  // The global flags are also valid after the verb: they choose the ledger and the actor all the same.
  for (let i = at + 1; i < words.length; i++) {
    if (words[i]?.value.startsWith("-") !== true) continue
    const step = readFlag(i, true)
    if (step === undefined) return undefined
    i += step - 1
  }
  return { verb: verb.value, words: words.slice(at + 1).map((word) => word.value), ledger: { env, flags } }
}

/**
 * What to show the agent when `bd close`, `bd heartbeat`, `bd update --claim` or `bd claim` refused a bead held by this session's own
 * legacy actor (`legacyActor(actor, host)`): the guarded command that moves the claim, and what to do
 * with it. It needs all of:
 * - `failed`: the command exited with an error;
 * - `command`: exactly one plain `bd close` or `bd heartbeat` that names the refused bead, so a read-only
 *   command that prints an old refusal gets nothing, and the move repeats its ledger selectors;
 * - `output`: the refusal that names the whole holder as the legacy actor (and, for a close, this actor as
 *   the caller). A heartbeat refusal does not name the caller, so a command that chose its own actor gets
 *   nothing.
 * Anything else leaves bd's text alone. Nothing here runs the command.
 */
export function legacyReassignHint(input: {
  command: string
  output: string
  failed: boolean
  actor: string | undefined
  host?: string
}): string | undefined {
  const { command, output, failed, actor } = input
  if (!failed || actor === undefined || actor === "") return undefined
  const legacy = legacyActor(actor, input.host ?? actorHost())
  if (legacy === undefined) return undefined
  const refused = refusedCommand(command)
  if (refused === undefined) return undefined
  const claims = refused.verb === "claim" || (refused.verb === "update" && refused.words.includes("--claim"))
  if (refused.verb !== "close" && refused.verb !== "heartbeat" && !claims) return undefined
  const ids = new Set<string>()
  const isNamed = (id: string | undefined): id is string => id !== undefined && refused.words.includes(id)
  if (refused.verb === "close")
    for (const [, id, holder, caller] of output.matchAll(CLOSE_REFUSAL)) {
      if (isNamed(id) && holder === legacy && caller === actor) ids.add(id)
    }
  else if (claims) {
    const named = refused.words.filter((word) => !word.startsWith("-"))
    for (const [id, holder] of claimRefusals(output, named.slice(0, 1)))
      if (id !== undefined && refused.words.includes(id) && holder === legacy) ids.add(id)
  } else
    for (const text of [...jsonErrors(output), output])
      for (const [, id, holder] of text.matchAll(HEARTBEAT_REFUSAL)) if (isNamed(id) && holder === legacy) ids.add(id)
  if (ids.size === 0) return undefined
  const bd = [...refused.ledger.env, "bd", ...refused.ledger.flags].join(" ")
  const commands = [...ids].map(
    (id) => `${bd} update ${shellWord(id)} -a ${shellWord(actor)} --if-assignee ${shellWord(legacy)} --if-status in_progress`,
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
