/**
 * `beads_slice`: check, move and cut release slices in a Beads ledger that opted in with
 * `bd config set release.model rc` (beads-guide skill, `references/release-slices.md`).
 * OpenCode and pi register the same handler; the analysis lives in `release-slices.ts`.
 * Writes run one by one through the host's `bd` runner, which takes the embedded write lock.
 */

import { withEmbeddedWriteLock } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import {
  type BdRunResult,
  envelopeData,
  internalWriteOwner,
  lifecycleBdEnvironment,
  parseTrailingJson,
  runBdAs,
} from "../opencode/src/gate-admission.ts"
import {
  DEFAULT_TAG_PREFIX,
  RC_MODEL,
  RELEASE_CURRENT_KEY,
  RELEASE_MODEL_KEY,
  RELEASE_TAG_PREFIX_KEY,
  sliceNumber,
} from "../opencode/src/release-labels.ts"
import { runCommand, shellQuote } from "./preflight.ts"
import {
  analyze,
  type CutReadiness,
  cutReadiness,
  type Finding,
  type LedgerSnapshot,
  moveTarget,
  planMove,
  readConfig,
  snapshotFrom,
} from "./release-slices.ts"

export const SLICE_TOOL = "beads_slice"

export const SLICE_DESCRIPTION =
  "Check, move or cut release slices of a Beads ledger that sets release.model rc.\n" +
  "check: list rule findings (read-only). move {id, to: rc.N|backlog, raiseEpic?}: relabel a bead and its cut edges. " +
  "cut {slice: rc.N|final}: readiness; with {tag, url} it verifies the tag on origin, records them on the cut bead and closes it. " +
  "It never creates tags or releases."

export const SLICE_INPUT = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["check", "move", "cut"] },
    id: { type: "string", description: "move: the bead to move" },
    to: { type: "string", description: "move: target slice, rc.N or backlog" },
    raiseEpic: { type: "boolean", description: "move: first move an epic whose slice is earlier than the target" },
    slice: { type: "string", description: "cut: rc.N or final" },
    tag: { type: "string", description: "cut: the pushed tag, e.g. v1.2.0-rc.1 (prefix: release.tag_prefix); with url, closes the cut bead" },
    url: { type: "string", description: "cut: the public release URL" },
  },
  required: ["action"],
  additionalProperties: false,
} as const

/** How the handler reaches `bd` and `git`; both resolve `{output}` or `{failure}`. */
export type SliceDeps = {
  bd: (args: string[]) => Promise<BdRunResult>
  git: (args: string[]) => Promise<BdRunResult>
  /**
   * The host's permission check for a write. It throws to refuse; a {@link WriteRefused} becomes a
   * refusal outcome that lists the planned commands, any other error propagates.
   */
  authorize?: (action: "move" | "cut", beads: string[], commands: string[]) => Promise<void>
  /**
   * Run `work` holding the store's embedded write lock, so no other writer lands between the
   * re-read that revalidates a plan and the last of its writes. `bd` writes inside `work` join
   * the hold. Absent, `work` runs as is (a store with no lock to take).
   */
  exclusive?: <T>(work: () => Promise<T>) => Promise<{ kind: "done"; value: T } | { kind: "failed"; reason: string }>
}

/** A host refusal of a write: the outcome reports it with the planned commands, and nothing is written. */
export class WriteRefused extends Error {}

export type WriteReport = {
  ran: string[]
  failed?: string
  /** The bead whose write failed; `repair` reads it first. */
  failedBead?: string
  error?: string
  remaining?: string[]
  repair?: string[]
}

export type SliceDetails = {
  ok: boolean
  action?: string
  error?: string
  findings?: Finding[]
  readiness?: CutReadiness
  note?: string
  /** The commands a refused or unapproved write would have run. */
  planned?: string[]
} & Partial<WriteReport>

export type SliceOutcome = { content: string; metadata: SliceDetails }

/** One `bd` argv as a command a person can run. */
export const bdCommand = (args: readonly string[]): string => ["bd", ...args.map(shellQuote)].join(" ")

/** Bound on one bd or git call; a cold embedded store takes 30-50 s to open. */
export const SLICE_COMMAND_MS = 120_000

/**
 * The deps that reach the real `bd` and `git` from `cwd` with `env`, the session's store pin and
 * actor. `bd` runs through the plugin's own runner, under the embedded write lock for a write.
 * Every call of one deps value shares one lock owner, so writes inside `exclusive` join its hold.
 */
export function systemSliceDeps(cwd: string, env: NodeJS.ProcessEnv, authorize?: SliceDeps["authorize"]): SliceDeps {
  const bdEnv = lifecycleBdEnvironment(cwd, env)
  const owner = internalWriteOwner()
  return {
    bd: (args) => runBdAs(owner, cwd, args, Date.now() + SLICE_COMMAND_MS, bdEnv),
    git: async (args) => {
      const result = await runCommand(["git", ...args], SLICE_COMMAND_MS / 1000, env, { cwd })
      if (result.returncode === 0) return { output: result.stdout }
      const detail = result.timedOut ? "timed out" : result.stderr.trim() || `exited ${result.returncode}`
      return { failure: detail }
    },
    exclusive: (work) => withEmbeddedWriteLock(cwd, owner, work, bdEnv, Date.now() + SLICE_COMMAND_MS),
    ...(authorize === undefined ? {} : { authorize }),
  }
}

/** The title and message a host shows to confirm a write: every bead it changes and every command. */
export function approvalPrompt(action: "move" | "cut", beads: readonly string[], commands: readonly string[]): { title: string; message: string } {
  return {
    title: `${SLICE_TOOL}: ${action} changes ${beads.length} bead(s)`,
    message: [`Beads: ${beads.join(", ")}`, "Commands:", ...commands.map((command) => `  ${command}`)].join("\n"),
  }
}

const HTTP_URL = /^https?:\/\/\S+$/

function outcome(details: SliceDetails): SliceOutcome {
  const head = details.ok ? `${SLICE_TOOL}: ok` : `${SLICE_TOOL}: ${details.error ?? "not ok"}`
  return { content: `${head}\n${JSON.stringify(details)}`, metadata: details }
}

const refuse = (action: string | undefined, error: string): SliceOutcome =>
  outcome({ ok: false, ...(action === undefined ? {} : { action }), error })

async function readLedgerConfig(deps: SliceDeps, key: string): Promise<string | undefined | { failure: string }> {
  const result = await deps.bd(["config", "get", key, "--json"])
  if ("failure" in result) return { failure: `bd config get ${key}: ${result.failure}` }
  const read = readConfig(parseTrailingJson(result.output))
  if (read.kind === "invalid") return { failure: `bd config get ${key} --json returned an unrecognized JSON shape` }
  return read.kind === "value" ? read.value : undefined
}

/** The ledger snapshot, or why it cannot be read; refuses unless `release.model` is `rc`. */
export async function readSnapshot(deps: SliceDeps): Promise<LedgerSnapshot | string> {
  const model = await readLedgerConfig(deps, RELEASE_MODEL_KEY)
  if (typeof model === "object") return model.failure
  if (model !== RC_MODEL)
    return `this ledger does not use release slices (${RELEASE_MODEL_KEY} is ${model ?? "unset"}, not ${RC_MODEL})`
  const current = await readLedgerConfig(deps, RELEASE_CURRENT_KEY)
  if (typeof current === "object") return current.failure
  const list = await deps.bd(["list", "--all", "--json", "--limit", "0"])
  if ("failure" in list) return `bd list --all --json --limit 0: ${list.failure}`
  return snapshotFrom(parseTrailingJson(list.output), current)
}

/** The bead a write changes: the labelled bead, the bead a cut edge points at, or the cut bead updated or closed. */
export function writeBead(write: readonly string[]): string {
  return (write[0] === "dep" ? write[3] : write[0] === "label" ? write[2] : write[1]) ?? ""
}

/** Every bead a list of writes changes, in first-write order: a moved bead, its epic, and the cut beads whose edges move. */
export function changedBeads(writes: readonly string[][]): string[] {
  const beads = new Set<string>()
  for (const write of writes) {
    beads.add(writeBead(write))
    if (write[0] === "dep" && write[2] !== undefined) beads.add(write[2])
  }
  return [...beads]
}

/** Run `writes` in order, stopping at the first failure; `repair` reads the bead whose write failed and lists what is left. */
export async function runWrites(deps: SliceDeps, writes: readonly string[][]): Promise<WriteReport> {
  const ran: string[] = []
  for (const [index, write] of writes.entries()) {
    const result = await deps.bd([...write])
    if ("failure" in result) {
      const bead = writeBead(write)
      const remaining = writes.slice(index).map(bdCommand)
      return {
        ran,
        failed: bdCommand(write),
        failedBead: bead,
        error: result.failure,
        remaining,
        repair: [bdCommand(["show", bead, "--json"]), bdCommand(["dep", "list", bead, "--direction", "up", "--json"]), ...remaining],
      }
    }
    ran.push(bdCommand(write))
  }
  return { ran }
}

/**
 * Why `name` is not a tag name `git check-ref-format refs/tags/<name>` accepts, or `undefined`.
 * Git's rules, plus two of ours: no whitespace at all (Unicode included) and no leading `-`.
 */
export function tagNameProblem(name: string): string | undefined {
  if (name === "") return "it is empty"
  if (/\s/u.test(name) || [...name].some((char) => char <= "\u001f" || char === "\u007f")) return "it holds whitespace or a control character"
  const forbidden = /[~^:?*[\\]/.exec(name)
  if (forbidden !== null) return `it holds "${forbidden[0]}"`
  if (name.includes("..")) return 'it holds ".."'
  if (name.includes("@{")) return 'it holds "@{"'
  if (name === "@") return 'it is "@"'
  if (name.startsWith("-")) return 'it starts with "-"'
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) return "it has an empty path component"
  if (name.endsWith(".")) return 'it ends with "."'
  for (const part of name.split("/")) {
    if (part.startsWith(".")) return `the path component "${part}" starts with "."`
    if (part.endsWith(".lock")) return `the path component "${part}" ends with ".lock"`
  }
  return undefined
}

/**
 * The raw `release.tag_prefix`: `bd config get` with no trimming, so a value with a stray space is
 * not read as another prefix. Unset (bd prints an empty value) is the default `v`.
 */
async function readTagPrefix(deps: SliceDeps): Promise<string | { failure: string }> {
  const result = await deps.bd(["config", "get", RELEASE_TAG_PREFIX_KEY, "--json"])
  if ("failure" in result) return { failure: `bd config get ${RELEASE_TAG_PREFIX_KEY}: ${result.failure}` }
  const data = envelopeData(parseTrailingJson(result.output))
  const value = typeof data === "object" && data !== null ? (data as { value?: unknown }).value : undefined
  if (typeof value !== "string") return { failure: `bd config get ${RELEASE_TAG_PREFIX_KEY} --json returned an unrecognized JSON shape` }
  if (value === "") return DEFAULT_TAG_PREFIX
  if (value !== value.trim())
    return { failure: `${RELEASE_TAG_PREFIX_KEY} is ${JSON.stringify(value)}, which has leading or trailing whitespace` }
  return value
}

/** The tag a cut must name: `<prefix><release>-rc.N`, or `<prefix><release>` for the final cut (prefix `v` by default). */
export function expectedTag(release: string, slice: number | "final", prefix: string = DEFAULT_TAG_PREFIX): string {
  return slice === "final" ? `${prefix}${release}` : `${prefix}${release}-rc.${slice}`
}

const sameWrites = (a: readonly string[][], b: readonly string[][]): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Ask the host; a {@link WriteRefused} becomes the refusal details with the planned commands, other errors propagate. */
async function approve(
  deps: SliceDeps,
  action: "move" | "cut",
  beads: string[],
  writes: readonly string[][],
): Promise<{ error: string; planned: string[] } | undefined> {
  const planned = writes.map(bdCommand)
  try {
    await deps.authorize?.(action, beads, planned)
    return undefined
  } catch (error) {
    if (!(error instanceof WriteRefused)) throw error
    return { error: `${error.message}; nothing was written`, planned }
  }
}

/** Run `work` under `deps.exclusive` when the host offers it; a lock that cannot be taken writes nothing. */
async function underStoreLock(deps: SliceDeps, action: string, work: () => Promise<SliceOutcome>): Promise<SliceOutcome> {
  if (deps.exclusive === undefined) return work()
  const held = await deps.exclusive(work)
  return held.kind === "done" ? held.value : refuse(action, `${held.reason}; nothing was written`)
}

type Input = { action?: unknown; id?: unknown; to?: unknown; raiseEpic?: unknown; slice?: unknown; tag?: unknown; url?: unknown }

async function move(input: Input, deps: SliceDeps): Promise<SliceOutcome> {
  if (typeof input.id !== "string" || input.id === "") return refuse("move", "move needs id")
  const to = moveTarget(input.to)
  if (to === undefined) return refuse("move", "move needs to: rc.N or backlog")
  if (input.raiseEpic !== undefined && typeof input.raiseEpic !== "boolean") return refuse("move", "raiseEpic must be a boolean")
  const id = input.id
  const raise = input.raiseEpic === true
  const snapshot = await readSnapshot(deps)
  if (typeof snapshot === "string") return refuse("move", snapshot)
  const plan = planMove(snapshot, id, to, raise)
  if (!plan.ok) return refuse("move", plan.reason)
  if (plan.writes.length === 0) return outcome({ ok: true, action: "move", note: plan.note, ran: [] })
  const approval = await approve(deps, "move", changedBeads(plan.writes), plan.writes)
  if (approval !== undefined) return outcome({ ok: false, action: "move", note: plan.note, ...approval })
  // The ledger may change while the host asks. Hold the store from the re-read to the last write,
  // so no other writer lands between the revalidation and the writes; write only the approved plan.
  return underStoreLock(deps, "move", async () => {
    const fresh = await readSnapshot(deps)
    if (typeof fresh === "string") return refuse("move", fresh)
    const replanned = planMove(fresh, id, to, raise)
    if (!replanned.ok || !sameWrites(replanned.writes, plan.writes))
      return refuse("move", `the ledger changed after approval; nothing was written${replanned.ok ? "" : `: ${replanned.reason}`}`)
    const report = await runWrites(deps, plan.writes)
    const failed = report.failed !== undefined
    return outcome({
      ok: !failed,
      action: "move",
      note: plan.note,
      ...report,
      ...(failed ? { error: `write to ${report.failedBead} failed: ${report.failed}: ${report.error}` } : {}),
    })
  })
}

async function cut(input: Input, deps: SliceDeps): Promise<SliceOutcome> {
  const slice = input.slice === "final" ? "final" : typeof input.slice === "string" ? sliceNumber(input.slice) : undefined
  if (slice === undefined) return refuse("cut", "cut needs slice: rc.N or final")
  const { tag, url } = input
  if ((tag === undefined) !== (url === undefined)) return refuse("cut", "cut takes tag and url together")
  if (tag !== undefined && typeof tag !== "string") return refuse("cut", "tag must be a string")
  if (tag !== undefined) {
    const problem = tagNameProblem(tag)
    if (problem !== undefined) return refuse("cut", `tag must be a git tag name: ${problem}`)
  }
  if (url !== undefined && (typeof url !== "string" || !HTTP_URL.test(url))) return refuse("cut", "url must be an http(s) URL")
  const snapshot = await readSnapshot(deps)
  if (typeof snapshot === "string") return refuse("cut", snapshot)
  const readiness = cutReadiness(snapshot, slice)
  if (typeof tag !== "string" || typeof url !== "string")
    return outcome({ ok: readiness.ok, action: "cut", readiness, ...(readiness.ok ? {} : { error: "the slice is not ready to cut" }) })
  if (!readiness.ok || readiness.cut === undefined || snapshot.current === undefined)
    return outcome({ ok: false, action: "cut", readiness, error: "the slice is not ready to cut; nothing was written" })
  const prefix = await readTagPrefix(deps)
  if (typeof prefix === "object") return outcome({ ok: false, action: "cut", readiness, error: `${prefix.failure}; nothing was written` })
  const wanted = expectedTag(snapshot.current, slice, prefix)
  const wantedProblem = tagNameProblem(wanted)
  if (wantedProblem !== undefined)
    return outcome({
      ok: false,
      action: "cut",
      readiness,
      error: `${RELEASE_TAG_PREFIX_KEY} is "${prefix}", which makes the tag ${JSON.stringify(wanted)}, and that is not a git tag name: ${wantedProblem}; nothing was written`,
    })
  if (tag !== wanted) return outcome({ ok: false, action: "cut", readiness, error: `tag must be ${wanted} for this cut, not ${tag}` })
  const ref = `refs/tags/${tag}`
  const remote = await deps.git(["ls-remote", "--tags", "origin", ref])
  if ("failure" in remote) return outcome({ ok: false, action: "cut", readiness, error: `git ls-remote --tags origin ${ref}: ${remote.failure}` })
  if (!remote.output.split("\n").some((line) => line.trim().endsWith(`\t${ref}`) || line.trim().endsWith(` ${ref}`)))
    return outcome({ ok: false, action: "cut", readiness, error: `tag ${tag} is not on origin; the release tool pushes it` })
  const id = readiness.cut
  const writes = [
    ["update", id, "--set-metadata", `tag=${tag}`, "--set-metadata", `url=${url}`],
    ["close", id, "--reason", `Cut ${tag}, released at ${url}`],
  ]
  const approval = await approve(deps, "cut", [id], writes)
  if (approval !== undefined) return outcome({ ok: false, action: "cut", readiness, ...approval })
  // Readiness can change during the remote lookup and the prompt; check it again under the store's
  // write lock, held until the last write.
  return underStoreLock(deps, "cut", async () => {
    const fresh = await readSnapshot(deps)
    if (typeof fresh === "string") return refuse("cut", fresh)
    const recheck = cutReadiness(fresh, slice)
    if (!recheck.ok || recheck.cut !== id || fresh.current !== snapshot.current)
      return outcome({ ok: false, action: "cut", readiness: recheck, error: "the slice is no longer ready to cut; nothing was written" })
    const freshPrefix = await readTagPrefix(deps)
    if (typeof freshPrefix === "object")
      return outcome({ ok: false, action: "cut", readiness: recheck, error: `${freshPrefix.failure}; nothing was written` })
    if (freshPrefix !== prefix)
      return outcome({
        ok: false,
        action: "cut",
        readiness: recheck,
        error: `${RELEASE_TAG_PREFIX_KEY} changed from "${prefix}" to "${freshPrefix}" after approval, so ${tag} may no longer be the tag for this cut; nothing was written`,
      })
    const report = await runWrites(deps, writes)
    const failed = report.failed !== undefined
    return outcome({
      ok: !failed,
      action: "cut",
      readiness: recheck,
      ...report,
      ...(failed ? { error: `write to ${report.failedBead} failed: ${report.failed}: ${report.error}` } : {}),
    })
  })
}

/** `beads_slice` for any host: check the input, read the ledger, then check, move or cut. */
export async function runSlice(input: unknown, deps: SliceDeps): Promise<SliceOutcome> {
  const params = (input ?? {}) as Input
  switch (params.action) {
    case "check": {
      const snapshot = await readSnapshot(deps)
      if (typeof snapshot === "string") return refuse("check", snapshot)
      const findings = analyze(snapshot)
      return outcome({ ok: true, action: "check", findings, note: `${findings.length} finding(s)` })
    }
    case "move":
      return move(params, deps)
    case "cut":
      return cut(params, deps)
    default:
      return refuse(undefined, "action must be check, move or cut")
  }
}
