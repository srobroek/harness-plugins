/**
 * Refuse `bd close` on a gate bead.
 *
 * A gate's id is an ordinary bd id, so nothing in the command reveals what is
 * being closed: `issue_type: gate` is the only marker and it lives in the
 * database. The former advisory could only infer intent from shapes such as a placeholder
 * naming a gate, a reason mentioning one, or a gate id piped from `bd gate list`.
 * This database-aware gate closes that hole by resolving every literal id on the
 * command line through
 * `bd show --json` and blocks when any of them is a gate.
 *
 * Advisory-class, but database lookup failures fail closed at the Bash dispatcher.
 * An unreachable database, a missing `bd`, or malformed lookup output refuses the
 * close without gate proof. A command whose ids are shell variables, or `bd close`
 * with no id at all, has no lookup to perform and remains allowed.
 */


import { supervise } from "@srobroek/opencode-lib/subprocess"

/** The shell gates' shared 25,000 ms budget also bounds every gate lookup. */
const TIMEOUT_MS = 25_000

/** Runs `bd show`; `env` is the environment the lookup would get, store pin included. */
export type BdShowRun = (
  argv: string[],
  cwd: string,
  deadline?: number,
  env?: NodeJS.ProcessEnv,
) => { exitCode: number; stdout: string }

let injectedRun: BdShowRun | null = null

/** Replace the `bd show` seam. Pass `null` to restore the real one. */
export function setBdShowRunForTests(fn: BdShowRun | null): void {
  injectedRun = fn
}

function timeoutError(): Error {
  return new Error("bd show lookup timed out; gate types remain unverified")
}

/**
 * Canonical ids among a `bd show --json` reply whose `issue_type` is `gate`.
 *
 * An unavailable or incomplete reply is a refusal: allowing a close without
 * proving its type would make the gate safety check a silent no-op.
 */
function parseGateRows(result: { exitCode: number; stdout: string }): string[] {
  if (result.exitCode !== 0)
    throw new Error(`bd show lookup failed with exit code ${result.exitCode}; gate types remain unverified`)
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error("bd show returned unreadable JSON; gate types remain unverified")
  }
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    "schema_version" in parsed &&
    "data" in parsed
  )
    parsed = parsed.data
  if (!Array.isArray(parsed)) throw new Error("bd show returned no issue array; gate types remain unverified")
  const gates: string[] = []
  for (const row of parsed) {
    if (!row || typeof row !== "object")
      throw new Error("bd show returned malformed issues; gate types remain unverified")
    const issue = row as { id?: unknown; issue_type?: unknown }
    if (typeof issue.id !== "string" || typeof issue.issue_type !== "string") {
      throw new Error("bd show omitted issue identity or type; gate types remain unverified")
    }
    if (issue.issue_type === "gate") gates.push(issue.id)
  }
  return gates
}

export function denyReason(gateIds: string[]): string {
  return (
    `blocked by beads (a gate bead is resolved, never closed): ${gateIds.join(", ")} ` +
    "is a gate. `bd close` on it flips status to closed and does unblock the waiting " +
    "bead, so nothing fails loudly -- but no gate resolution happens. A `human` gate " +
    "loses the decision it stood for, and a `timer`/`gh:run`/`gh:pr`/`bead` gate is " +
    "asserted satisfied without anything evaluating it. Run `bd gate check` to have the " +
    "conditions evaluated, or `bd gate resolve <gate-id>` for the manual human answer; " +
    "then `bd close <step-id> --reason ...` on the step the gate blocked. `--force` does " +
    "not lift this guard: it forces the same unrecorded close."
  )
}

import { invocationFromArgv } from "@srobroek/opencode-lib/bd-actor-gate"
import type { BdTarget, BdTargets, ScannedBdCall } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { scannedBdCalls, scannedBdLaunches, writesStore } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import {
  type CloseInvocation,
  type CloseSite,
  closeParts,
  closeSites,
  isCloseVerb,
  type ParsedCommand,
} from "@srobroek/opencode-lib/beads-shell"

async function asyncShowRun(
  argv: string[],
  cwd: string,
  deadline = Date.now() + TIMEOUT_MS,
  base: NodeJS.ProcessEnv = process.env,
): Promise<{ exitCode: number; stdout: string }> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw timeoutError()
  const proc = Bun.spawn(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...base, BD_JSON_ENVELOPE: "1", BD_NO_PAGER: "1", BD_NON_INTERACTIVE: "1" },
  })
  const run = await supervise(proc, { timeoutMs: remaining })
  if (run.kind === "lost") throw new Error("bd show ended without an exit status; gate types remain unverified")
  if (run.kind !== "exited" || Date.now() >= deadline) throw timeoutError()
  return { exitCode: run.exitCode, stdout: run.stdout }
}

async function gateIdsAmongAsync(
  ids: string[],
  dbArgs: string[],
  cwd: string,
  deadline: number,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  if (ids.length === 0) return []
  if (Date.now() >= deadline) throw timeoutError()
  const run =
    injectedRun === null
      ? (argv: string[], dir: string, limit: number) => asyncShowRun(argv, dir, limit, env)
      : async (argv: string[], dir: string, limit: number) =>
          injectedRun?.(argv, dir, limit, env) ?? asyncShowRun(argv, dir, limit, env)
  const result = await run(["bd", ...dbArgs, "show", ...ids, "--json"], cwd, deadline)
  if (Date.now() >= deadline) throw timeoutError()
  return parseGateRows(result)
}

/**
 * Evaluate parsed command positions recursively, using async lookups at the shell boundary.
 *
 * `targets` are the command's write targets as the write lock resolves them. A top-level
 * close is looked up where its write lands: in the directory and with the `BEADS_DIR` the
 * command's own `cd`, `export`, `unset` and prefixes leave it. A close whose store the
 * shell picks only at run time is refused, since its gate type cannot be read first.
 */
export async function decideBdCloseParsed(
  parsed: ParsedCommand,
  cwd = process.cwd(),
  deadline?: number,
  env: NodeJS.ProcessEnv = process.env,
  targets?: BdTargets,
): Promise<{ block: true; reason: string } | undefined> {
  const sharedDeadline = deadline ?? Date.now() + TIMEOUT_MS
  if (targets !== undefined) return decideWithTargets(parsed, cwd, sharedDeadline, env, targets)
  for (const position of parsed.commands) {
    const invocations = closeSites(position.raw)
    if (invocations.length === 0) continue
    const gates = new Set<string>()
    for (const invocation of invocations) {
      const site = lookupSite(invocation, cwd, env, undefined)
      for (const id of await gateIdsAmongAsync(invocation.ids, invocation.dbArgs, site.cwd, sharedDeadline, site.env))
        gates.add(id)
    }
    if (gates.size > 0) return { block: true, reason: denyReason([...gates]) }
  }
  return decideNested(parsed, cwd, sharedDeadline, env)
}

async function decideNested(
  parsed: ParsedCommand,
  cwd: string,
  deadline: number,
  env: NodeJS.ProcessEnv,
): Promise<{ block: true; reason: string } | undefined> {
  for (const child of parsed.nested) {
    const decision = await decideBdCloseParsed(child, cwd, deadline, env)
    if (decision) return decision
  }
  return undefined
}

/** Words that can move a `bd` to another store: a directory change, a store flag or `BEADS_DIR`. */
const STORE_SELECTOR = /BEADS_DIR|(?:^|[\s"'=;&|(])(?:-C|--db|--database|--directory|cd|pushd)(?=$|[\s"'=;&|)])/u

/**
 * The close decision from the write planner's own reading of the command.
 *
 * Each close the planner saw is looked up where it lands, with the ids and store flags taken
 * from the words `bd` receives, so a redirection (`2>&1`, `> file`) neither hides its target
 * nor adds an id. Closes are matched by where they stand, never by id: a top-level close
 * behind a launcher (`env`, `sudo`, `xargs`, ...) is one the planner cannot place, and so is
 * any direct close beyond the ones the planner saw. Such a close is refused when the command
 * could select another store, and looked up in the session's directory otherwise.
 */
async function decideWithTargets(
  parsed: ParsedCommand,
  cwd: string,
  deadline: number,
  env: NodeJS.ProcessEnv,
  targets: BdTargets,
): Promise<{ block: true; reason: string } | undefined> {
  const gates = new Set<string>()
  let planned = 0
  for (const { invocation, target } of targets.writes) {
    if (!isCloseVerb(invocation.verb)) continue
    planned++
    const { ids, dbArgs } = closeParts([...invocation.globals, invocation.verb, ...invocation.args], invocation.verb)
    const site = lookupSite({}, cwd, env, target)
    for (const id of await gateIdsAmongAsync(ids, dbArgs, site.cwd, deadline, site.env)) gates.add(id)
  }
  // The planner's own scan, which reads words without their redirections, so `2>&1 --help` keeps
  // its `--help`; only a close that writes counts (`bd close --help`, `bd --readonly close` do not).
  const direct = scannedBdCalls(parsed.command)
  const launched = scannedBdLaunches(parsed.command)
  const directCloses = direct === undefined ? undefined : writingCloses(direct)
  const launchedCloses = launched === undefined ? undefined : writingCloses(launched)
  const unplaced =
    directCloses === undefined || launchedCloses === undefined
      ? "unknown"
      : directCloses.length > planned
        ? [...directCloses, ...launchedCloses]
        : launchedCloses
  if (unplaced === "unknown" || unplaced.length > 0) {
    if (STORE_SELECTOR.test(parsed.command))
      throw new Error("the gate cannot tell which ledger this bd close lands in; gate types remain unverified")
    const closes = unplaced === "unknown" ? parsed.commands.flatMap((position) => closeSites(position.raw)) : unplaced
    for (const close of closes) {
      const site = lookupSite(close, cwd, env, undefined)
      for (const id of await gateIdsAmongAsync(close.ids, close.dbArgs, site.cwd, deadline, site.env)) gates.add(id)
    }
  }
  if (gates.size > 0) return { block: true, reason: denyReason([...gates]) }
  return decideNested(parsed, cwd, deadline, env)
}

/** The calls among `calls` that close beads and write: their ids, store flags and command-local `BEADS_DIR`. */
function writingCloses(calls: ScannedBdCall[]): CloseInvocation[] {
  const closes: CloseInvocation[] = []
  for (const call of calls) {
    const argv = call.argv.map((word) => word.value)
    const invocation = invocationFromArgv(argv)
    if (invocation === undefined || !isCloseVerb(invocation.verb) || !writesStore(invocation)) continue
    const { ids, dbArgs } = closeParts(argv, invocation.verb)
    const beadsDir = call.assignments
      .map((word) => word.value)
      .findLast((word) => word.startsWith("BEADS_DIR="))
      ?.slice("BEADS_DIR=".length)
    closes.push(beadsDir === undefined ? { ids, dbArgs } : { ids, dbArgs, beadsDir })
  }
  return closes
}

/** The directory and environment one `bd` write's lookup runs with: where the write lands. */
export function lookupSite(
  invocation: Pick<CloseSite, "beadsDir">,
  cwd: string,
  env: NodeJS.ProcessEnv,
  target: BdTarget | undefined,
): { cwd: string; env: NodeJS.ProcessEnv } {
  if (target === undefined) {
    // A command-local `BEADS_DIR=` reaches this `bd` alone, so its lookup opens that store.
    return { cwd, env: invocation.beadsDir === undefined ? env : { ...env, BEADS_DIR: invocation.beadsDir } }
  }
  if ("unresolved" in target)
    throw new Error("bd close selects its store only at run time; gate types remain unverified")
  const lookupEnv = { ...env }
  // The canonical store, as the runner holds and writes it, not a path that may move.
  const store = target.store ?? target.beadsDir
  if (store === undefined || store === "") delete lookupEnv.BEADS_DIR
  else lookupEnv.BEADS_DIR = store
  return { cwd: target.cwd, env: lookupEnv }
}

