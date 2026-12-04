/**
 * Beads gates pi adds beyond the OpenCode plugin's shell gates:
 *
 * - claim before work: `bd close`/`done` and a lifecycle `bd update` (a `--status`, `--assignee` or
 *   `--defer` change, other than a claim) on a bead need that bead `in_progress` under this
 *   session's actor or one of its descendants', so a parent may still close the bead its child
 *   worked. Notes, labels, fields and comments are not work: any session may record them. Two
 *   reopens guarded by bd's `--if-status`/`--if-assignee` compare-and-set pass without a claim: the
 *   owner of a blocked bead, and any session on an in_progress bead with no assignee;
 * - close with evidence: a close needs a `--reason` (or `--reason-file`) that carries checkable
 *   evidence (a command, a changed path, a commit or PR, or a test result);
 * - a pi-subagents child edits files in a Beads checkout only while it holds a claim there;
 * - epic host (federated ledger): a claim must name its bead literally, and is refused when an
 *   `remote_workers_host=<label>` on the bead or any ancestor names another host than this machine's;
 * - reclaim host: `bd reclaim --any-replica` must give bd a literal `--id`.
 *
 * The claim and reclaim gates read bd's argv with the write planner's structured scanner
 * (`scannedBdCalls`): redirections are split off before options are parsed, `--help` counts only
 * in an option position, and the target ledger key is the planner's. Limits, refused outright:
 * a gated `bd` behind a wrapper (`env`, `sudo`, `xargs`), and a claim whose ledger the planner
 * does not place (inside `bash -c` or a substitution).
 *
 * Every lookup fails closed: when bd cannot answer, the work is refused, not let through.
 */

import { existsSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { invocationFromArgv } from "@srobroek/opencode-lib/bd-actor-gate"
import { type BdTargets, scannedBdCalls } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { parse, parsedInvocations } from "@srobroek/opencode-lib/beads-shell"
import { readBounded } from "@srobroek/opencode-lib/bounded-read"
import { DEFAULT_GIT_WRAPPERS, gitWrapperPattern } from "@srobroek/opencode-lib/git-wrappers"
import { lookupSite } from "../opencode/src/bd-close-gate.ts"
import { type BdRun, envelopeData, lifecycleBdEnvironment, parseTrailingJson } from "../opencode/src/gate-admission.ts"
import { actorCovers } from "./pi-session.ts"
import { shellQuote } from "./preflight.ts"

/** A refusal in the shell gates' shape: the gate, what is wrong and what to do. */
export type WorkRefusal = { gate: string; cause: string; resolution: string }

export const CLAIM_GATE = "bd-claim-gate"
export const EVIDENCE_GATE = "bd-close-evidence-gate"
export const WRITE_CLAIM_GATE = "write-claim-gate"

/** The work a gated invocation does to the beads it names. */
export type WorkVerb = "close" | "update" | "claim"

/** Where a close reads its reason: the text on the command line, or a file it names. */
export type CloseReason = { kind: "text"; text: string } | { kind: "file"; path: string }

/** One gated `bd` invocation: the beads it works on and where its lookup runs. */
export type WorkSite = {
  verb: WorkVerb
  /** The bead ids exactly as the command names them (bd also accepts a unique short id). */
  ids: string[]
  /** Words in an id position that the shell rewrites before bd sees them. */
  dynamic: string[]
  /** `-C`/`--db`/`--directory` words (and `--global`) to replay on the lookup. */
  dbArgs: string[]
  /** A command-local `BEADS_DIR=`, which reaches this `bd` alone. */
  beadsDir?: string
  /** The reasons a close gives, in order; empty for other verbs. */
  reasons: CloseReason[]
  /** The words bd receives after the verb, redirections dropped. */
  words: string[]
  /** What names this invocation among the command's resolved write targets. */
  shape: { verb: string; args: string[]; globals: string[] }
}

/** Global flags of `bd` that take a value (bd 1.3.1 `--help`). */
const GLOBAL_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "--actor": true,
  "--database": true,
  "--db": true,
  "-C": true,
  "--directory": true,
  "--dolt-auto-commit": true,
  "--mem-profile": true,
}

/** The flags of `bd update` that take a value (bd 1.3.1 `--help`). */
const UPDATE_VALUE_FLAGS: Readonly<Record<string, true>> = {
    "--acceptance": true,
    "--add-label": true,
    "--append-notes": true,
    "--assignee": true,
    "-a": true,
    "--await-id": true,
    "--body-file": true,
    "--defer": true,
    "--description": true,
    "-d": true,
    "--design": true,
    "--design-file": true,
    "--due": true,
    "--estimate": true,
    "-e": true,
    "--external-ref": true,
    "--if-assignee": true,
    "--if-status": true,
    "--metadata": true,
    "--notes": true,
    "--parent": true,
    "--priority": true,
    "-p": true,
    "--remove-label": true,
    "--session": true,
    "--set-labels": true,
    "--set-metadata": true,
    "--spec-id": true,
    "--status": true,
    "-s": true,
    "--title": true,
    "--type": true,
    "-t": true,
    "--unset-metadata": true,
}

/** The flags that take a value, per verb (bd 1.3.1 `--help`): `-a` and `-f` differ between verbs. */
const VERB_VALUE_FLAGS: Readonly<Record<WorkVerb, Readonly<Record<string, true>>>> = {
  close: { "--reason": true, "-r": true, "--reason-file": true, "--session": true },
  update: UPDATE_VALUE_FLAGS,
  claim: UPDATE_VALUE_FLAGS,
}

/** The flags of `bd ready` that take a value (bd 1.3.4 `--help`). */
const READY_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "--assignee": true,
  "-a": true,
  "--exclude-label": true,
  "--exclude-type": true,
  "--has-metadata-key": true,
  "--label": true,
  "-l": true,
  "--label-any": true,
  "--label-pattern": true,
  "--label-regex": true,
  "--limit": true,
  "-n": true,
  "--max-rows": true,
  "--metadata-field": true,
  "--mol": true,
  "--mol-type": true,
  "--offset": true,
  "--parent": true,
  "--priority": true,
  "-p": true,
  "--sort": true,
  "-s": true,
  "--type": true,
  "-t": true,
}

/** The flags of `bd reclaim` that take a value (bd 1.3.4 `--help`). */
const RECLAIM_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "--assignee": true,
  "-a": true,
  "--exclude-label": true,
  "--id": true,
  "--label": true,
  "-l": true,
  "--label-any": true,
  "--older-than": true,
}

/** A pflag boolean value that means false. */
const FALSE_VALUE = /^(?:0|f|false)$/i

/**
 * Read the options in `words` (bd's words after the verb) as pflag does: a flag in `valueFlags`
 * or the global value flags takes the next word unless written `--flag=value`, and `--` ends the
 * options. Returns whether boolean `name` ends up set, and every value given to `valued`.
 */
function readOptions(
  words: readonly string[],
  valueFlags: Readonly<Record<string, true>>,
  name: string,
  valued?: string,
): { set: boolean; values: string[] } {
  let set = false
  const values: string[] = []
  for (let i = 0; i < words.length; i++) {
    const token = words[i] ?? ""
    if (token === "--") break
    if (!token.startsWith("-") || token === "-") continue
    const eq = token.indexOf("=")
    const flag = eq < 0 ? token : token.slice(0, eq)
    const inline = eq < 0 ? undefined : token.slice(eq + 1)
    if (flag === name) {
      set = inline === undefined || !FALSE_VALUE.test(inline)
      continue
    }
    const takesValue = valueFlags[flag] === true || GLOBAL_VALUE_FLAGS[flag] === true
    if (!takesValue) continue
    const value = inline ?? words[++i]
    if (flag === valued) values.push(value ?? "")
  }
  return { set, values }
}

/** The gate that keeps a lane off the beads of an epic another host owns (`remote_workers_host`). */
export const EPIC_HOST_GATE = "bd-epic-host-gate"

/** The gate that keeps `bd reclaim` off leases other hosts granted. */
export const RECLAIM_HOST_GATE = "bd-reclaim-host-gate"

/**
 * Refuse a `bd reclaim --any-replica` unless bd receives a literal, nonempty `--id` for it: bd
 * otherwise reverts every stale lease another replica granted, live hosts included. The check
 * reads bd's argv as the write planner does, redirections split off, and skips other flags' values.
 */
export function reclaimRefusal(command: string): WorkRefusal | undefined {
  const calls = bdCalls(command)
  if (typeof calls === "string") return undefined
  for (const call of calls) {
    if (call.verb !== "reclaim" || helpRequested(call, RECLAIM_VALUE_FLAGS)) continue
    const { set, values } = readOptions(call.args, RECLAIM_VALUE_FLAGS, "--any-replica", "--id")
    if (!set) continue
    if (values.length > 0 && values.every((value) => value.trim() !== "" && !DYNAMIC.test(value))) continue
    return {
      gate: RECLAIM_HOST_GATE,
      cause: "bd reclaim --any-replica without a literal --id reverts the stale leases of every other host, live ones included",
      resolution: "reclaim on the host that granted the lease; when that host is gone for good, name each bead with `bd reclaim --any-replica --id ID`",
    }
  }
  return undefined
}

/** The `bd update` flags that change who works a bead or where it stands; every other flag edits its record. */
const LIFECYCLE_FLAGS: Readonly<Record<string, true>> = {
  "--status": true,
  "-s": true,
  "--assignee": true,
  "-a": true,
  "--defer": true,
}

/** Whether an update's words (after its verb) change the bead's status, holder or deferral. */
function changesLifecycle(words: readonly string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    const token = words[i] ?? ""
    if (!token.startsWith("-") || token === "-") continue
    const flag = token.split("=", 1)[0] ?? token
    if (LIFECYCLE_FLAGS[flag] === true) return true
    if (!token.includes("=") && (VERB_VALUE_FLAGS.update[flag] === true || GLOBAL_VALUE_FLAGS[flag] === true)) i++
  }
  return false
}

const DB_FLAGS: Readonly<Record<string, true>> = { "--db": true, "-C": true, "--directory": true }

/** A word the shell rewrites: a parameter, command or arithmetic expansion, or a backtick. */
const DYNAMIC = /[$`]/

/** The gated verb an invocation is, and how many positional words precede its ids. */
function workVerb(verb: string, words: readonly string[]): { verb: WorkVerb; skip: number } | undefined {
  switch (verb) {
    case "close":
    case "done":
      return { verb: "close", skip: 0 }
    case "update":
      // A claim is how work starts; bd itself refuses one on a bead another actor holds. Only the
      // epic host check reads it. `--claim` counts only as an option, never as another flag's value.
      if (readOptions(words, UPDATE_VALUE_FLAGS, "--claim").set) return { verb: "claim", skip: 0 }
      return !changesLifecycle(words) ? undefined : { verb: "update", skip: 0 }
    case "claim":
      return { verb: "claim", skip: 0 }
    case "ready":
      // `bd ready --claim` claims whatever bd picks, so it names no bead the gate can check.
      return readOptions(words, READY_VALUE_FLAGS, "--claim").set ? { verb: "claim", skip: Number.POSITIVE_INFINITY } : undefined
    default:
      return undefined
  }
}

/** One `bd` call as bd receives it: verb, the words after it, the globals before it, and a command-local `BEADS_DIR`. */
type BdCall = { verb: string; args: string[]; globals: string[]; beadsDir?: string }

/** The verbs the claim, evidence and reclaim gates read. */
const GATED_VERBS: Readonly<Record<string, true>> = { close: true, done: true, update: true, claim: true, ready: true, reclaim: true }

/** How many calls of each gated verb `verbs` lists. */
function gatedCounts(verbs: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const verb of verbs) if (GATED_VERBS[verb] === true) counts.set(verb, (counts.get(verb) ?? 0) + 1)
  return counts
}

/**
 * Every `bd` call in `command`, read as the write planner reads it ({@link scannedBdCalls}), then
 * those in nested sources (`bash -c`, `$(...)`). A string when the gates cannot read the command:
 * an incomplete scan, or a gated `bd` call the planner's shapes do not list (behind a wrapper such
 * as `env` or `sudo`). An unparseable command has no calls here; other gates judge it.
 */
function bdCalls(command: string): BdCall[] | string {
  const parsed = parse(command)
  if (parsed.unknown) return []
  const scanned = scannedBdCalls(command)
  if (scanned === undefined) return "it leaves a quote, substitution or here-document open, so its bd calls cannot be read"
  const calls: BdCall[] = []
  for (const { argv, assignments } of scanned) {
    const invocation = invocationFromArgv(argv.map((word) => word.value))
    if (invocation === undefined) continue
    const beadsDir = assignments.findLast((word) => word.value.startsWith("BEADS_DIR="))?.value.slice("BEADS_DIR=".length)
    calls.push({ verb: invocation.verb, args: invocation.args, globals: invocation.globals, ...(beadsDir === undefined ? {} : { beadsDir }) })
  }
  for (const child of parsed.nested) {
    const nested = bdCalls(child.command)
    if (typeof nested === "string") return nested
    calls.push(...nested)
  }
  // A gated call the structured scan misses (`env bd`, `sudo bd`, `xargs bd`) would go unchecked.
  const read = gatedCounts(calls.map((call) => call.verb))
  for (const [verb, count] of gatedCounts(parsedInvocations(parsed).map((invocation) => invocation.verb?.toLowerCase() ?? "")))
    if (count > (read.get(verb) ?? 0)) return `its bd ${verb} runs behind a wrapper (such as env, sudo or xargs) that the gates do not read`
  return calls
}

/** Why the claim gates cannot read `command`'s bd calls, or `undefined` when they can. */
export function unreadableBdCalls(command: string): string | undefined {
  const calls = bdCalls(command)
  return typeof calls === "string" ? calls : undefined
}

/** Whether bd prints help instead of running: `--help`/`-h` in an option position, never as another flag's value. */
function helpRequested(call: BdCall, valueFlags: Readonly<Record<string, true>>): boolean {
  return ["--help", "-h"].some((flag) => readOptions(call.globals, {}, flag).set || readOptions(call.args, valueFlags, flag).set)
}

/** The `--db`/`-C`/`--directory` words (and `--global`) among a call's globals. */
function globalSelectors(globals: readonly string[]): string[] {
  const dbArgs: string[] = []
  for (let i = 0; i < globals.length; i++) {
    const token = globals[i] ?? ""
    const flag = token.split("=", 1)[0] ?? ""
    if (DB_FLAGS[flag] === true) {
      dbArgs.push(token)
      if (!token.includes("=") && globals[i + 1] !== undefined) dbArgs.push(globals[++i] as string)
    } else if (token === "--global") dbArgs.push(token)
    else if (GLOBAL_VALUE_FLAGS[flag] === true && !token.includes("=")) i++
  }
  return dbArgs
}

/** Every gated invocation in `command`, nested children included. An unreadable command has none here. */
export function workSites(command: string): WorkSite[] {
  const calls = bdCalls(command)
  if (typeof calls === "string") return []
  const sites: WorkSite[] = []
  for (const call of calls) {
    const { globals, args } = call
    const kind = workVerb(call.verb, args)
    if (kind === undefined) continue
    const valueFlags = call.verb === "ready" ? READY_VALUE_FLAGS : VERB_VALUE_FLAGS[kind.verb]
    if (helpRequested(call, valueFlags)) continue
    const dbArgs = globalSelectors(globals)
    const positionals: string[] = []
    const reasons: CloseReason[] = []
    for (let i = 0; i < args.length; i++) {
      const token = args[i] ?? ""
      if (token === "--") {
        positionals.push(...args.slice(i + 1))
        break
      }
      if (!token.startsWith("-") || token === "-") {
        positionals.push(token)
        continue
      }
      const flag = token.split("=", 1)[0] ?? token
      const inline = token.includes("=")
      const value = inline ? token.slice(flag.length + 1) : args[i + 1]
      if (DB_FLAGS[flag] === true) {
        dbArgs.push(token)
        if (!inline && value !== undefined) dbArgs.push(value)
      } else if (token === "--global") dbArgs.push(token)
      if (kind.verb === "close" && (flag === "--reason" || flag === "-r")) reasons.push({ kind: "text", text: value ?? "" })
      if (kind.verb === "close" && flag === "--reason-file") reasons.push({ kind: "file", path: value ?? "" })
      if (!inline && (valueFlags[flag] === true || GLOBAL_VALUE_FLAGS[flag] === true)) i++
    }
    const idWords = positionals.slice(kind.skip)
    sites.push({
      verb: kind.verb,
      ids: idWords.filter((word) => !DYNAMIC.test(word)),
      dynamic: idWords.filter((word) => DYNAMIC.test(word)),
      dbArgs,
      ...(call.beadsDir === undefined ? {} : { beadsDir: call.beadsDir }),
      reasons,
      words: args,
      shape: { verb: call.verb, args, globals },
    })
  }
  return sites
}

/**
 * Evidence a close reason can carry, after the bar `beads-guide` references/evidence.md sets: the command run,
 * the file path changed, or the test result. Restating the title matches none of them.
 */
const EVIDENCE: readonly RegExp[] = [
  /`[^`\n]+`/, // a quoted command or path
  /(?:^|[\s("'=:])(?:\.{1,2}|~)?\/[\w@.+-]+/, // a rooted path: /tmp/x, ./x, ../x, ~/x
  /\b[\w@.+-]+\/[\w@.+-]+\/[\w@.+/-]*/, // a path two directories deep: plugins/beads/x
  /\b[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|md|json|jsonl|ya?ml|toml|sh|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|css|scss|html|sql|txt|lock|xml|gradle|tf)\b/i,
  /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i, // a commit
  /\bhttps?:\/\/\S+/i,
  /(?:^|[\s(])(?:#|!)\d+\b|\b(?:PR|MR|pull request|merge request)\s*[#!]?\d+\b/i,
  /\b\d+\s+(?:pass(?:ed|es|ing)?|fail(?:ed|s|ures?|ing)?|tests?|specs?|checks?|errors?)\b/i,
  /\bexit(?:ed)?\s+(?:code\s+|status\s+)?\d+\b/i,
  /\bgo\s+(?:test|build|vet|run)\b/,
]

/** A command run with its subcommand (`bun test`, `git push`), where git is any of `gitWrappers`. */
const commandEvidence = (gitWrappers: readonly string[]): RegExp =>
  new RegExp(
    `\\b(?:bun|bunx|npm|npx|pnpm|yarn|cargo|pytest|python3?|uv|just|make|tsc|biome|eslint|gh|${gitWrapperPattern(gitWrappers)}|bd|wt|pi)\\s+[\\w-]+`,
  )

/** Whether a reason carries at least one piece of checkable evidence; `gitWrappers` name the git commands. */
export function hasCheckableEvidence(text: string, gitWrappers: readonly string[] = DEFAULT_GIT_WRAPPERS): boolean {
  return text.trim() !== "" && (EVIDENCE.some((pattern) => pattern.test(text)) || commandEvidence(gitWrappers).test(text))
}

const EVIDENCE_RESOLUTION =
  'give the close a factual --reason naming the evidence, for example `bd close ID --reason "bun test x.test.ts: 12 pass; changed src/x.ts"`, or --reason-file with that text'

/** Why a close's reasons do not meet the evidence bar, or `undefined` when they do; `gitWrappers` name the git commands. */
export function closeEvidenceRefusal(
  reasons: readonly CloseReason[],
  cwd: string,
  gitWrappers: readonly string[] = DEFAULT_GIT_WRAPPERS,
): string | undefined {
  if (reasons.length === 0) return "bd close has no --reason, so the close records no evidence"
  for (const reason of reasons) {
    if (reason.kind === "file") {
      if (reason.path === "" || reason.path === "-" || DYNAMIC.test(reason.path))
        return "bd close reads its --reason-file from stdin or a path the shell computes, so its evidence cannot be checked first"
      const read = readBounded(resolve(cwd, reason.path))
      if (read.kind !== "text") return `bd close --reason-file ${JSON.stringify(reason.path)} is not a small readable file`
      if (!hasCheckableEvidence(read.text, gitWrappers)) return `the reason in ${JSON.stringify(reason.path)} carries no checkable evidence`
      continue
    }
    if (!hasCheckableEvidence(reason.text, gitWrappers))
      return `the close reason ${JSON.stringify(reason.text.slice(0, 120))} carries no checkable evidence (a command run, a changed path, a commit or PR, or a test result)`
  }
  return undefined
}

/**
 * One bead as `bd show --json` reports it. `parents` are its parent edges, from `parent` and from
 * `dependencies[]` entries of type `parent-child`; `ancestryUnreadable` says why they, or its
 * `remote_workers_host`, cannot be trusted.
 */
export type IssueRow = {
  id: string
  status: string
  assignee: string
  parents?: string[]
  remoteAgentsHost?: string
  ancestryUnreadable?: string
}

/** The metadata key that reserves an epic's beads for the lanes on one host. */
export const REMOTE_WORKERS_HOST_KEY = "remote_workers_host"

/** The `remote_workers_host` a bead's metadata (an object, or bd's JSON text of one) names, or why it cannot be read. */
function remoteAgentsHostOf(metadata: unknown): { host?: string; unreadable?: string } {
  if (metadata === undefined || metadata === null || metadata === "") return {}
  let value = metadata
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return { unreadable: "its metadata is not JSON" }
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { unreadable: "its metadata is not an object" }
  const host = (value as Record<string, unknown>)[REMOTE_WORKERS_HOST_KEY]
  if (host === undefined) return {}
  if (typeof host !== "string" || host.trim() === "") return { unreadable: `its ${REMOTE_WORKERS_HOST_KEY} is not a host label` }
  return { host: host.trim() }
}

/** A bead's parent edges: its `parent` field and its `parent-child` dependencies, or why they cannot be read. */
function parentsOf(row: { parent?: unknown; dependencies?: unknown }): { parents: string[]; unreadable?: string } {
  const parents = new Set<string>()
  if (typeof row.parent === "string" && row.parent !== "") parents.add(row.parent)
  else if (row.parent !== undefined && row.parent !== null && row.parent !== "") return { parents: [], unreadable: "its parent is not an id" }
  if (row.dependencies !== undefined && row.dependencies !== null) {
    if (!Array.isArray(row.dependencies)) return { parents: [], unreadable: "its dependencies are not a list" }
    for (const item of row.dependencies) {
      const edge = item as { id?: unknown; dependency_type?: unknown } | null
      if (edge === null || typeof edge !== "object") return { parents: [], unreadable: "a dependency is not an object" }
      if (edge.dependency_type !== "parent-child") continue
      if (typeof edge.id !== "string" || edge.id === "") return { parents: [], unreadable: "a parent-child edge names no id" }
      parents.add(edge.id)
    }
  }
  return { parents: [...parents] }
}

/** The issues in bd's `--json` output (envelope or bare), or `undefined` when it is not an issue list. */
export function issueRows(output: string): IssueRow[] | undefined {
  const data = envelopeData(parseTrailingJson(output))
  if (data === null) return []
  const list = Array.isArray(data) ? data : data !== undefined && typeof data === "object" ? [data] : undefined
  if (list === undefined) return undefined
  const rows: IssueRow[] = []
  for (const item of list) {
    const row = item as { id?: unknown; status?: unknown; assignee?: unknown; parent?: unknown; dependencies?: unknown; metadata?: unknown } | null
    if (row === null || typeof row !== "object" || typeof row.id !== "string" || typeof row.status !== "string") return undefined
    rows.push({ id: row.id, status: row.status, assignee: typeof row.assignee === "string" ? row.assignee.trim() : "", ...ancestry(row) })
  }
  return rows
}

/** The epic-host fields of a raw `bd show` row. */
function ancestry(row: { parent?: unknown; dependencies?: unknown; metadata?: unknown }): Pick<IssueRow, "parents" | "remoteAgentsHost" | "ancestryUnreadable"> {
  const host = remoteAgentsHostOf(row.metadata)
  const edges = parentsOf(row)
  const unreadable = host.unreadable ?? edges.unreadable ?? (edges.parents.length > 1 ? `it has ${edges.parents.length} parents` : undefined)
  return {
    ...(edges.parents.length === 0 ? {} : { parents: edges.parents }),
    ...(host.host === undefined ? {} : { remoteAgentsHost: host.host }),
    ...(unreadable === undefined ? {} : { ancestryUnreadable: unreadable }),
  }
}

/** The most ancestors a claim's host check reads: a task, its feature and its epic fit well within it. */
export const MAX_HOST_DEPTH = 8

/** An `remote_workers_host` on a bead or one of its ancestors: the bead that names it, and the host. */
export type HostReservation = { owner: string; host: string }

/**
 * Every `remote_workers_host` on `row` and its ancestors, nearest first, walked to the root. `show` reads
 * one bead (`undefined` when bd lists none, a string when the read failed). The walk fails closed:
 * a failed read, a missing parent, an unreadable or ambiguous parent edge, a cycle, or a chain
 * deeper than `maxDepth` ancestors is a failure, never "no reservation".
 */
export async function ancestorReservations(
  row: IssueRow,
  show: (id: string) => Promise<IssueRow | undefined | string>,
  maxDepth = MAX_HOST_DEPTH,
): Promise<{ reservations: HostReservation[] } | { failure: string }> {
  const reservations: HostReservation[] = []
  const seen = new Set<string>([row.id])
  let current = row
  for (let read = 0; ; read++) {
    if (current.ancestryUnreadable !== undefined) return { failure: `${current.id}: ${current.ancestryUnreadable}` }
    if (current.remoteAgentsHost !== undefined) reservations.push({ owner: current.id, host: current.remoteAgentsHost })
    const parent = current.parents?.[0]
    if (parent === undefined) return { reservations }
    if (seen.has(parent)) return { failure: `the ancestry of ${row.id} loops back to ${parent}` }
    if (read >= maxDepth) return { failure: `the ancestry of ${row.id} is deeper than ${maxDepth} levels` }
    const next = await show(parent)
    if (typeof next === "string") return { failure: next }
    if (next === undefined) return { failure: `${parent}, the parent of ${current.id}, is not in the ledger` }
    seen.add(next.id)
    current = next
  }
}

/**
 * The reservation that keeps a session on `host` off the bead, or `undefined` when none does. Every
 * reservation on the chain must name `host`, so a nearer bead's field cannot override its epic's;
 * the outermost mismatch is reported. An unknown host matches no reservation. Labels compare without case.
 */
export function reservedElsewhere(reservations: readonly HostReservation[], host: string | undefined): HostReservation | undefined {
  return reservations.findLast((reservation) => host === undefined || reservation.host.toLowerCase() !== host.toLowerCase())
}

/** The row bd returned for a requested id: the same id, or the full id of a short one. */
function rowFor(rows: readonly IssueRow[], id: string): IssueRow | undefined {
  return rows.find((row) => row.id === id) ?? rows.find((row) => row.id.endsWith(`-${id}`))
}

/** The beads among `ids` this actor may not work on, each with why; empty when it may work on all. */
export function unclaimedBeads(actor: string, ids: readonly string[], rows: readonly IssueRow[]): string[] {
  const refused: string[] = []
  for (const id of ids) {
    const row = rowFor(rows, id)
    if (row === undefined) refused.push(`${id} (not found)`)
    else if (row.status !== "in_progress") refused.push(`${row.id} (${row.status}${row.assignee === "" ? "" : `, ${row.assignee}`})`)
    else if (row.assignee === "") refused.push(`${row.id} (in_progress, unassigned)`)
    else if (!actorCovers(actor, row.assignee)) refused.push(`${row.id} (held by ${row.assignee})`)
  }
  return refused
}

export type WorkGateDeps = {
  /** This session's actor. */
  actor: string
  /** This machine's label (`hostIdentity`), which an epic's `remote_workers_host` must name for a claim; `undefined` when unknown. */
  host: string | undefined
  /** The environment the command's shell starts from, store pin applied. */
  env: NodeJS.ProcessEnv
  deadline: number
  run: BdRun
  /** The command's write targets, as the write lock resolves them. */
  targets: BdTargets
  /** Command names a close reason may cite as git (the `gitWrappers` option); only `git` when absent. */
  gitWrappers?: readonly string[]
}

/**
 * Whether `site` is exactly `bd update ID --status open --if-status <from> --if-assignee <holder>` on
 * one bead whose row bd just returned matches both guards. bd checks the guards again when it writes.
 */
function isGuardedReopen(site: WorkSite, rows: readonly IssueRow[], from: string, holder: string): boolean {
  const [id] = site.ids
  if (!id || site.ids.length !== 1 || site.verb !== "update" || site.shape.globals.length !== 0) return false
  const expected = [id, "--status", "open", "--if-status", from, "--if-assignee", holder]
  return (
    site.words.length === expected.length &&
    expected.every((word, index) => site.words[index] === word) &&
    rows.some((row) => row.id === id && row.status === from && row.assignee === holder)
  )
}

/** The owner of a blocked bead reopens it. */
function isGuardedOwnerUnblock(site: WorkSite, actor: string, rows: readonly IssueRow[]): boolean {
  return actor !== "" && isGuardedReopen(site, rows, "blocked", actor)
}

/**
 * Any session reopens an in_progress bead nobody holds, so that a session can then claim it: bd
 * refuses `--claim` on an in_progress bead, and no session owns one without an assignee.
 */
function isGuardedUnownedReopen(site: WorkSite, rows: readonly IssueRow[]): boolean {
  return isGuardedReopen(site, rows, "in_progress", "")
}

/**
 * The words that put a bd command on the ledger the lookup read: its resolved `BEADS_DIR`, absolute and
 * quoted. A hint runs from the session's directory, so a command that ran elsewhere (`cd sub && ...`)
 * must not carry a relative spelling. `--global` selects another store, so it gets no prefix.
 */
function ledgerPrefix(site: WorkSite, lookup: Lookup, cwd: string): string {
  if (site.dbArgs.includes("--global")) return ""
  if (site.beadsDir === undefined && lookup.cwd === cwd) return ""
  const dir = lookup.env.BEADS_DIR
  return dir === undefined || dir === "" ? "" : `BEADS_DIR=${shellQuote(resolve(lookup.cwd, dir))} `
}

type Lookup = { cwd: string; env: NodeJS.ProcessEnv }

/** `bd` with the `--db`/`-C`/`--global` selectors the refused command gave, quoted. */
function bdWithSelectors(site: WorkSite): string {
  return ["bd", ...site.dbArgs.map(shellQuote)].join(" ")
}

/** What a refused claim check tells the session to run instead, on the ledger the command selected. */
function claimResolution(site: WorkSite, actor: string, rows: readonly IssueRow[], lookup: Lookup, cwd: string): string {
  const prefix = ledgerPrefix(site, lookup, cwd)
  const global = site.dbArgs.includes("--global")
  // The guarded reopen must match its exact grammar, so it cannot carry --db/-C/--global; omit it then.
  const reopenable = site.dbArgs.length === 0
  // A selector given from another directory cannot be repeated from here without a proven mapping.
  const moved = site.dbArgs.length > 0 && lookup.cwd !== cwd
  const claim = `${prefix}${bdWithSelectors(site)} update`
  if (reopenable && site.verb === "update" && rows.some((row) => row.status === "blocked" && row.assignee === actor))
    return `to unblock your bead, run ${prefix}bd update FULL_ID --status open --if-status blocked --if-assignee ${shellQuote(actor)}; claim it before other updates`
  if (rows.some((row) => row.status === "in_progress" && row.assignee === ""))
    return reopenable
      ? `nobody holds an in_progress bead without an assignee: reopen it with ${prefix}bd update FULL_ID --status open --if-status in_progress --if-assignee '', then claim it with \`${claim} FULL_ID --claim\``
      : global
        ? "nobody holds an in_progress bead without an assignee: the guarded reopen cannot target the global store (--global is a different store from a project ledger), so no command is given"
        : `nobody holds an in_progress bead without an assignee: its reopen cannot name this ledger through --db/-C; select it with BEADS_DIR=<ledger> instead, or run from its checkout`
  if (moved)
    return `claim the bead first with --claim, from the directory the refused command ran in (${lookup.cwd}); a bead another session holds is worked and closed by that session or a session above it`
  return `claim the bead first with \`${claim} ID --claim\`; a bead another session holds is worked and closed by that session or a session above it`
}

/** Decide the claim and evidence gates for one bash command; `undefined` lets it through. */
export async function decideBeadWork(command: string, cwd: string, deps: WorkGateDeps): Promise<WorkRefusal | undefined> {
  const reclaim = reclaimRefusal(command)
  if (reclaim !== undefined) return reclaim
  const unreadable = unreadableBdCalls(command)
  if (unreadable !== undefined)
    return {
      gate: CLAIM_GATE,
      cause: `the command cannot be checked: ${unreadable}`,
      resolution: "run each bd command plainly at the top level: `bd update ID --claim`, not `env bd ...` or `sudo bd ...`",
    }
  const sites = workSites(command)
  for (const site of sites) {
    const named = `bd ${site.shape.verb}`
    // A claim must name its bead literally: the epic host check reads that bead's ancestry, and a
    // claim of whatever bd picks (`bd ready --claim`) or a computed id cannot be checked first.
    if (site.dynamic.length > 0)
      return {
        gate: CLAIM_GATE,
        cause: `${named} names its bead through ${site.dynamic.join(", ")}, which the shell computes, so its claim cannot be checked first`,
        resolution: "name the bead id literally",
      }
    if (site.ids.length === 0)
      return {
        gate: CLAIM_GATE,
        cause: `${named} names no bead id, so its ${site.verb === "claim" ? "epic host" : "claim"} cannot be checked`,
        resolution:
          site.verb === "claim" ? "pick the bead with `bd ready --json`, then claim it with `bd update ID --claim`" : "name the bead id literally",
      }
  }
  for (const site of sites) {
    if (site.verb !== "close") continue
    const target = deps.targets.get(site.shape)
    const where = target !== undefined && !("unresolved" in target) ? target.cwd : cwd
    const refusal = closeEvidenceRefusal(site.reasons, where, deps.gitWrappers)
    if (refusal !== undefined) return { gate: EVIDENCE_GATE, cause: refusal, resolution: EVIDENCE_RESOLUTION }
  }
  for (const site of sites) {
    const named = `bd ${site.shape.verb}`
    const target = deps.targets.get(site.shape)
    // A claim lands where the write planner places it; a claim it did not place cannot be checked
    // against the right ledger, so it is refused rather than read from the session's ledger.
    if (site.verb === "claim" && target === undefined)
      return {
        gate: EPIC_HOST_GATE,
        cause: `${named} runs where the gate cannot tell which ledger it writes (inside \`bash -c\`, a substitution or a wrapper), so its epic host cannot be checked`,
        resolution: "run the claim as a plain top-level command: `bd update ID --claim`",
      }
    let lookup: { cwd: string; env: NodeJS.ProcessEnv }
    try {
      lookup = lookupSite(site, cwd, deps.env, target)
    } catch {
      return {
        gate: CLAIM_GATE,
        cause: `${named} selects its store only at run time, so its claim cannot be checked first`,
        resolution: "run the bd command from the checkout it belongs to, without a shell-computed BEADS_DIR",
      }
    }
    const result = await deps.run(
      lookup.cwd,
      [...site.dbArgs, "show", ...site.ids, "--json"],
      deps.deadline,
      lifecycleBdEnvironment(lookup.cwd, lookup.env),
    )
    if ("failure" in result)
      return {
        gate: CLAIM_GATE,
        cause: `the claim on ${site.ids.join(", ")} could not be read (${result.failure})`,
        resolution: "retry once bd answers; the command was refused without proof of the claim",
      }
    const rows = issueRows(result.output)
    if (rows === undefined)
      return {
        gate: CLAIM_GATE,
        cause: `bd show printed no issue list for ${site.ids.join(", ")}, so the claim cannot be checked`,
        resolution: "retry once bd answers; the command was refused without proof of the claim",
      }
    if (site.verb === "claim") {
      const refusal = await epicHostRefusal(site, rows, lookup, deps)
      if (refusal !== undefined) return refusal
      continue
    }
    if (isGuardedOwnerUnblock(site, deps.actor, rows) || isGuardedUnownedReopen(site, rows)) continue
    const refused = unclaimedBeads(deps.actor, site.ids, rows)
    if (refused.length > 0)
      return {
        gate: CLAIM_GATE,
        cause: `${named} works on ${refused.join(", ")}, which this session (${deps.actor}) has not claimed`,
        resolution: claimResolution(site, deps.actor, rows, lookup, cwd),
      }
  }
  return undefined
}

/**
 * Refuse a claim on a bead whose epic, or any ancestor or the bead itself, reserves it for another
 * host through `remote_workers_host`, and a claim whose ancestry cannot be read in full.
 */
async function epicHostRefusal(
  site: WorkSite,
  rows: readonly IssueRow[],
  lookup: Lookup,
  deps: WorkGateDeps,
): Promise<WorkRefusal | undefined> {
  const show = async (id: string): Promise<IssueRow | undefined | string> => {
    const answer = await deps.run(lookup.cwd, [...site.dbArgs, "show", id, "--json"], deps.deadline, lifecycleBdEnvironment(lookup.cwd, lookup.env))
    if ("failure" in answer) return answer.failure
    const parents = issueRows(answer.output)
    return parents === undefined ? "bd show printed no issue list" : rowFor(parents, id)
  }
  for (const id of site.ids) {
    const row = rowFor(rows, id)
    if (row === undefined)
      return {
        gate: EPIC_HOST_GATE,
        cause: `bd show did not list ${id}, so whether another host owns its epic is unknown`,
        resolution: "name the bead by its full id and retry once bd answers",
      }
    const walk = await ancestorReservations(row, show)
    if ("failure" in walk)
      return {
        gate: EPIC_HOST_GATE,
        cause: `the ancestry of ${row.id} could not be read in full (${walk.failure}), so whether another host owns its epic is unknown`,
        resolution: "retry once bd answers, or repair the bead's parent edge; the claim was refused without proof of the epic's host",
      }
    const blocking = reservedElsewhere(walk.reservations, deps.host)
    if (blocking === undefined) continue
    if (deps.host === undefined)
      return {
        gate: EPIC_HOST_GATE,
        cause: `${row.id} is under ${blocking.owner}, whose ${REMOTE_WORKERS_HOST_KEY}=${blocking.host} reserves it for one host, and this machine's host is unknown (no BEADS_NODE_ID and no hostname)`,
        resolution: "export BEADS_NODE_ID=<this machine's label> and retry",
      }
    return {
      gate: EPIC_HOST_GATE,
      cause: `${row.id} is under ${blocking.owner}, whose ${REMOTE_WORKERS_HOST_KEY}=${blocking.host} reserves its beads for that host; this session runs on ${deps.host}`,
      resolution: `leave it to ${blocking.host}; only the epic's owner moves the field, with \`bd update ${blocking.owner} --set-metadata ${REMOTE_WORKERS_HOST_KEY}=${deps.host}\``,
    }
  }
  return undefined
}

/** The nearest existing directory at or above the target of a file write. */
export function existingDirectory(path: string): string {
  let dir = dirname(path)
  for (;;) {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) return dir
    } catch {
      // Treat an unreadable entry like a missing one and keep walking up.
    }
    const parent = dirname(dir)
    if (parent === dir) return dir
    dir = parent
  }
}

/** The bd call asking whether `actor` holds any claim: one row is enough. */
export const heldClaimArgs = (actor: string): string[] => [
  "list",
  "--assignee",
  actor,
  "--status",
  "in_progress",
  "--limit",
  "1",
  "--json",
]

/** Whether bd's answer to {@link heldClaimArgs} lists a claim, or `undefined` when it is unreadable. */
export function holdsClaim(output: string): boolean | undefined {
  const rows = issueRows(output)
  return rows === undefined ? undefined : rows.length > 0
}

/** The refusal for a child's file write in `store` while it holds no claim there. */
export function writeClaimRefusal(path: string, store: string, actor: string, failure?: string): WorkRefusal {
  return failure === undefined
    ? {
        gate: WRITE_CLAIM_GATE,
        cause: `this subagent (${actor}) holds no claim in ${store}, so it may not change ${path} yet`,
        resolution: "claim your bead with `bd update ID --claim` before editing files in this checkout",
      }
    : {
        gate: WRITE_CLAIM_GATE,
        cause: `whether this subagent (${actor}) holds a claim in ${store} could not be read (${failure})`,
        resolution: "retry once bd answers; the write was refused without proof of a claim",
      }
}
