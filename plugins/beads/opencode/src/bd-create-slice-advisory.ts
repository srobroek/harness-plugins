/**
 * Warn about `bd create` commands that break the release-slice rules (beads-ledger skill,
 * `references/release-slices.md`) in a ledger whose `release.model` is `rc`. Guidance only:
 * the command always runs, and the agent sees the advisory with its result.
 *
 * 1. A create with `--parent` should pass `--no-inherit-labels`: bd copies the parent's labels
 *    otherwise, slice labels included.
 * 2. A create without a parent, of type epic, feature, bug or task (bd's default), should carry
 *    `rc.N,release:X.Y.Z` or `release:backlog`. A cut bead (metadata `release_cut`) carries
 *    `release:X.Y.Z` and no `rc.N`, with or without a parent.
 * 3. Release-grammar labels with problems (deprecated, unpaired, doubled) are flagged on any create.
 * 4. `bd create --graph FILE` applies rules 2 and 3 to the plan's root nodes.
 *
 * A create that reads no file is checked first and reads the store's `release.model` only
 * when it has a problem. A create that names a graph plan or `@file` metadata reads the
 * opt-in first, then the file: a regular file of at most 1 MiB, opened without waiting.
 * `release.model` is read once per store and process. A read failure, or any value other
 * than `rc`, stays silent. Parent beads are never read. `--help`, `--dry-run`, a markdown
 * batch (`-f`) and a file the advisory cannot read stay silent too.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { invocationFromArgv } from "@srobroek/opencode-lib/bd-actor-gate"
import { type BdTarget, type BdTargets, bdStoreFor } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { type ParsedCommand, parsedInvocations } from "@srobroek/opencode-lib/beads-shell"
import { supervise } from "@srobroek/opencode-lib/subprocess"
import { CUT_METADATA_KEY, isReleaseLabel, RC_MODEL, RELEASE_MODEL_KEY, readSlice } from "./release-labels.ts"

const CREATE_VERBS: Readonly<Record<string, true>> = { create: true, new: true }
/** Types that carry their own slice when they sit outside a feature. */
const SLICED_TYPES: Readonly<Record<string, true>> = { epic: true, feature: true, bug: true, task: true }
const TYPE_ALIASES: Readonly<Record<string, string>> = { enhancement: "feature", feat: "feature" }
const DEFAULT_TYPE = "task"
const TRUE_VALUES: Readonly<Record<string, true>> = { true: true, "1": true, t: true, T: true, TRUE: true, True: true }

/** `bd create` and global flags that take no value (`bd create --help`, bd 1.3.x). */
const BOOLEAN_LONG: Readonly<Record<string, true>> = {
  "--allow-empty-description": true,
  "--dry-run": true,
  "--ephemeral": true,
  "--force": true,
  "--help": true,
  "--no-history": true,
  "--no-inherit-labels": true,
  "--silent": true,
  "--stdin": true,
  "--validate": true,
  "--cpu-profile": true,
  "--global": true,
  "--ignore-schema-skew": true,
  "--json": true,
  "--no-color": true,
  "--quiet": true,
  "--readonly": true,
  "--sandbox": true,
  "--verbose": true,
}
const BOOLEAN_SHORT: Readonly<Record<string, string>> = { h: "--help", q: "--quiet", v: "--verbose" }
const SHORT_VALUE: Readonly<Record<string, string>> = {
  a: "--assignee",
  d: "--description",
  e: "--estimate",
  f: "--file",
  l: "--labels",
  p: "--priority",
  s: "--status",
  t: "--type",
  C: "--directory",
}

/** What the advisory reads off one `bd create`'s words. */
export type CreateShape = {
  parent: string | undefined
  noInheritLabels: boolean
  type: string
  labels: string[]
  metadata: string | undefined
  graph: string | undefined
  /** A markdown batch (`-f` / `--file`): one bead per heading, which this advisory does not read. */
  file: string | undefined
  help: boolean
  dryRun: boolean
}

/** Read the flags of `bd create` from the words after the verb; globals mixed in are skipped. */
export function readCreateArgs(args: readonly string[]): CreateShape {
  const values = new Map<string, string[]>()
  const booleans = new Map<string, boolean>()
  const add = (flag: string, value: string) => values.set(flag, [...(values.get(flag) ?? []), value])
  for (let index = 0; index < args.length; index++) {
    const token = args[index] as string
    if (token === "--") break
    if (token.startsWith("--")) {
      const equals = token.indexOf("=")
      const flag = equals < 0 ? token : token.slice(0, equals)
      if (BOOLEAN_LONG[flag] === true) booleans.set(flag, equals < 0 || TRUE_VALUES[token.slice(equals + 1)] === true)
      else if (equals >= 0) add(flag, token.slice(equals + 1))
      else if (index + 1 < args.length) add(flag, args[++index] as string)
      continue
    }
    if (!/^-[A-Za-z]/.test(token)) continue
    const letters = token.slice(1)
    // `-h=true`, `-q=false`: a short boolean with an explicit value.
    const explicit = /^([A-Za-z])=(.*)$/.exec(letters)
    const explicitName = explicit === null ? undefined : BOOLEAN_SHORT[explicit[1] as string]
    if (explicit !== null && explicitName !== undefined) {
      booleans.set(explicitName, TRUE_VALUES[explicit[2] as string] === true)
      continue
    }
    if ([...letters].every((letter) => BOOLEAN_SHORT[letter] !== undefined)) {
      for (const letter of letters) booleans.set(BOOLEAN_SHORT[letter] as string, true)
      continue
    }
    const flag = SHORT_VALUE[letters[0] as string] ?? `-${letters[0]}`
    const inline = letters.slice(1).replace(/^=/, "")
    if (inline !== "") add(flag, inline)
    else if (index + 1 < args.length) add(flag, args[++index] as string)
  }
  const last = (flag: string) => values.get(flag)?.at(-1)
  const rawType = (last("--type") ?? DEFAULT_TYPE).toLowerCase()
  return {
    parent: last("--parent") || undefined,
    noInheritLabels: booleans.get("--no-inherit-labels") === true,
    type: TYPE_ALIASES[rawType] ?? rawType,
    labels: (values.get("--labels") ?? []).flatMap(splitLabels),
    metadata: last("--metadata"),
    graph: last("--graph") || undefined,
    file: last("--file") || undefined,
    help: booleans.get("--help") === true,
    dryRun: booleans.get("--dry-run") === true,
  }
}

function splitLabels(value: string): string[] {
  return value
    .split(",")
    .map((label) => label.trim())
    .filter((label) => label !== "")
}

/** Whether metadata names a cut bead; `undefined` when it cannot be read. */
export function metadataIsCut(metadata: unknown): boolean | undefined {
  let value = metadata
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (value === undefined || value === null) return false
  if (typeof value !== "object" || Array.isArray(value)) return undefined
  const cut = (value as Record<string, unknown>)[CUT_METADATA_KEY]
  return cut !== undefined && cut !== null && cut !== ""
}

/** Rules 2 and 3 for one bead about to be created. `parented`: it has a parent, in the ledger or the plan. */
export function sliceLabelProblems(bead: {
  type: string
  labels: readonly string[]
  isCut: boolean
  parented: boolean
}): string[] {
  const reading = readSlice(bead.labels, bead.isCut)
  if (bead.isCut) {
    return reading.problems.length === 0
      ? []
      : [`a cut bead (metadata ${CUT_METADATA_KEY}) carries release:X.Y.Z and no rc.N: ${reading.problems.join(", ")}`]
  }
  if (!bead.parented && SLICED_TYPES[bead.type] === true) {
    if (reading.problems.length > 0) return [`release labels: ${reading.problems.join(", ")}`]
    if (reading.state.kind === "none")
      return [`a ${bead.type} without a parent needs its slice: -l rc.N,release:X.Y.Z, or -l release:backlog`]
    return []
  }
  if (bead.labels.some(isReleaseLabel) && reading.problems.length > 0)
    return [`release labels: ${reading.problems.join(", ")}`]
  return []
}

/** Rules 2 and 3 for the root nodes of a `bd create --graph` plan. A plan of another shape has none. */
export function graphPlanProblems(plan: unknown): string[] {
  if (plan === null || typeof plan !== "object") return []
  const { nodes, edges } = plan as { nodes?: unknown; edges?: unknown }
  if (!Array.isArray(nodes)) return []
  const children = new Set<string>()
  if (Array.isArray(edges)) {
    for (const edge of edges) {
      if (edge === null || typeof edge !== "object") continue
      const { type, from_key: fromKey } = edge as { type?: unknown; from_key?: unknown }
      // bd links `from_key` as the child of `to_key` (checked on bd 1.3.x).
      if (type === "parent-child" && typeof fromKey === "string") children.add(fromKey)
    }
  }
  const problems: string[] = []
  for (const node of nodes) {
    if (node === null || typeof node !== "object") continue
    const fields = node as Record<string, unknown>
    const key = typeof fields.key === "string" ? fields.key : "?"
    const parented =
      (typeof fields.parent_key === "string" && fields.parent_key !== "") ||
      (typeof fields.parent_id === "string" && fields.parent_id !== "") ||
      children.has(key)
    if (parented) continue
    const isCut = metadataIsCut(fields.metadata)
    if (isCut === undefined) continue
    const labels = Array.isArray(fields.labels)
      ? fields.labels.filter((label): label is string => typeof label === "string")
      : typeof fields.labels === "string"
        ? splitLabels(fields.labels)
        : []
    const rawType = typeof fields.type === "string" && fields.type !== "" ? fields.type.toLowerCase() : DEFAULT_TYPE
    const type = TYPE_ALIASES[rawType] ?? rawType
    for (const problem of sliceLabelProblems({ type, labels, isCut, parented: false }))
      problems.push(`graph node ${key}: ${problem}`)
  }
  return problems
}

/** Reads a file the command names, relative to where `bd` runs; `undefined` when unreadable. */
export type ReadText = (path: string) => string | undefined

/** Whether a create's check reads a file: a graph plan or `@file` metadata. */
export function createReadsFile(shape: CreateShape): boolean {
  return shape.graph !== undefined || shape.metadata?.startsWith("@") === true
}

/** Whether the advisory skips a create unread: help, a dry run, or a markdown batch. */
function skipsCreate(shape: CreateShape): boolean {
  return shape.help || shape.dryRun || shape.file !== undefined
}

/** Every slice-rule problem of one `bd create`, given the words after its verb. Pure but for `read`. */
export function createSliceProblems(args: readonly string[], read: ReadText): string[] {
  const shape = readCreateArgs(args)
  if (skipsCreate(shape)) return []
  if (shape.graph !== undefined) {
    if (shape.graph === "-") return []
    const text = read(shape.graph)
    if (text === undefined) return []
    try {
      return graphPlanProblems(JSON.parse(text))
    } catch {
      return []
    }
  }
  let metadata: unknown = shape.metadata
  if (shape.metadata?.startsWith("@") === true) {
    metadata = read(shape.metadata.slice(1))
    if (metadata === undefined) return []
  }
  const isCut = metadataIsCut(metadata)
  if (isCut === undefined) return []
  const problems: string[] = []
  if (shape.parent !== undefined && !shape.noInheritLabels)
    problems.push(
      "`bd create --parent` copies the parent's labels, slice labels included; add --no-inherit-labels, and give the child its own rc.N,release:X.Y.Z or release:backlog labels only when it needs a slice of its own",
    )
  problems.push(
    ...sliceLabelProblems({ type: shape.type, labels: shape.labels, isCut, parented: shape.parent !== undefined }),
  )
  return problems
}

/** The largest graph plan or metadata file the advisory reads. */
export const MAX_READ_BYTES = 1024 * 1024

/**
 * Read a regular file of at most {@link MAX_READ_BYTES}, or `undefined`. The open never waits
 * (`O_NONBLOCK`), and the type and size come from the opened descriptor, so a named pipe, a device
 * or a file swapped in after a check is never read.
 */
export function readSmallRegularFile(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) return undefined
    const buffer = Buffer.alloc(MAX_READ_BYTES + 1)
    let length = 0
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, length)
      if (read === 0) break
      length += read
      if (length > MAX_READ_BYTES) return undefined
    }
    return buffer.subarray(0, length).toString("utf8")
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function fileReader(base: string): ReadText {
  return (path) => readSmallRegularFile(isAbsolute(path) ? path : resolve(base, path))
}

/**
 * The store selectors of one `bd` invocation, from its words before and after the verb. As bd's
 * flag parser reads them, the last value of each flag wins.
 */
export function storeSelectors(words: readonly string[]): { directory?: string; selectors: string[] } {
  const values = new Map<string, string>()
  let global = false
  for (let index = 0; index < words.length; index++) {
    const token = words[index] as string
    if (token === "--") break
    const equals = token.indexOf("=")
    const flag = equals < 0 ? token : token.slice(0, equals)
    if (flag === "--global") {
      global = equals < 0 || TRUE_VALUES[token.slice(equals + 1)] === true
      continue
    }
    const name = flag === "-C" ? "--directory" : flag
    if (name === "--directory" || name === "--db" || name === "--database") {
      const value = equals >= 0 ? token.slice(equals + 1) : words[++index]
      if (value !== undefined) values.set(name, value)
    } else if (/^-C./.test(token)) values.set("--directory", token.slice(2))
  }
  const selectors: string[] = [...values].flat()
  if (global) selectors.push("--global")
  const directory = values.get("--directory")
  return directory === undefined ? { selectors } : { directory, selectors }
}

/** Where one `bd config get` runs: the store it reads (`key`), its directory and environment, and the flags that select it. */
export type ReleaseModelSite = { key: string; cwd: string; env: NodeJS.ProcessEnv; dbArgs: string[] }

/** Reads a store's `release.model`; `undefined` when the read fails. */
export type ReleaseModelLookup = (site: ReleaseModelSite, deadline: number) => Promise<string | undefined>

/**
 * Share one read per store: the cache holds the promise, so concurrent calls wait on one `bd`.
 * A failed read is dropped, so a later call tries again.
 */
export function cachedReleaseModel(
  read: ReleaseModelLookup,
  cache: Map<string, Promise<string | undefined>> = new Map(),
): ReleaseModelLookup {
  return (site, deadline) => {
    const hit = cache.get(site.key)
    if (hit !== undefined) return hit
    const pending = read(site, deadline)
      .catch(() => undefined)
      .then((value) => {
        if (value === undefined && cache.get(site.key) === pending) cache.delete(site.key)
        return value
      })
    cache.set(site.key, pending)
    return pending
  }
}

const modelCache = new Map<string, Promise<string | undefined>>()

/** Forget every cached `release.model`, for tests. */
export function clearReleaseModelCacheForTests(): void {
  modelCache.clear()
}

async function bdConfigGet(site: ReleaseModelSite, deadline: number): Promise<string | undefined> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return undefined
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">
  try {
    proc = Bun.spawn(["bd", ...site.dbArgs, "config", "get", RELEASE_MODEL_KEY], {
      cwd: site.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...site.env, BD_NO_PAGER: "1", BD_NON_INTERACTIVE: "1" },
    })
  } catch {
    return undefined
  }
  const run = await supervise(proc, { timeoutMs: remaining })
  if (run.kind !== "exited" || run.exitCode !== 0) return undefined
  return run.stdout.trim().split("\n", 1)[0]?.trim() ?? ""
}

/** The real lookup: `bd config get release.model`, one read per store for the process once it succeeds. */
export const readReleaseModel: ReleaseModelLookup = cachedReleaseModel(bdConfigGet, modelCache)

/**
 * The site of one create's `release.model` read: the shell directory and `BEADS_DIR` the write
 * planner placed it at (the session's `cwd` and `env` otherwise), with its own store selectors.
 * The key is the store those resolve to, as the write lock resolves it.
 */
export function releaseModelSite(
  target: BdTarget | undefined,
  words: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ReleaseModelSite & { directory: string } {
  const placed = target !== undefined && !("unresolved" in target) ? target : undefined
  const siteEnv = { ...env }
  if (placed !== undefined) {
    if (placed.beadsDir === undefined || placed.beadsDir === "") delete siteEnv.BEADS_DIR
    else siteEnv.BEADS_DIR = placed.beadsDir
  }
  const siteCwd = placed?.cwd ?? cwd
  const { directory, selectors } = storeSelectors(words)
  const effective = resolve(siteCwd, directory ?? ".")
  const key = bdStoreFor(selectors, siteCwd, siteEnv) ?? `dir:${effective}`
  return { key, cwd: siteCwd, env: siteEnv, dbArgs: selectors, directory: effective }
}

/**
 * The slice-rule advisory for a parsed command, or `undefined`. Each `bd create`, nested ones
 * included, is judged on its own words. A create that reads a file checks the ledger's opt-in
 * first; any other create is checked first and reads the opt-in only when it has a problem.
 */
export async function bdCreateSliceAdvisory(
  parsed: ParsedCommand,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { targets?: BdTargets; lookup?: ReleaseModelLookup; deadline: number },
): Promise<string | undefined> {
  const lookup = options.lookup ?? readReleaseModel
  const notes: string[] = []
  const stores = new Map<string, Promise<boolean>>()
  const sliced = (site: ReleaseModelSite): Promise<boolean> => {
    let pending = stores.get(site.key)
    if (pending === undefined) {
      pending = lookup(site, options.deadline).then((model) => model === RC_MODEL)
      stores.set(site.key, pending)
    }
    return pending
  }
  for (const found of parsedInvocations(parsed)) {
    const invocation = invocationFromArgv(found.args)
    if (invocation === undefined || CREATE_VERBS[invocation.verb] !== true) continue
    const shape = readCreateArgs(invocation.args)
    if (skipsCreate(shape)) continue
    const site = releaseModelSite(options.targets?.get(invocation), found.args, cwd, env)
    if (createReadsFile(shape)) {
      if (!(await sliced(site))) continue
      notes.push(...createSliceProblems(invocation.args, fileReader(site.directory)))
      continue
    }
    const problems = createSliceProblems(invocation.args, () => undefined)
    if (problems.length > 0 && (await sliced(site))) notes.push(...problems)
  }
  if (notes.length === 0) return undefined
  return (
    `Release slices (${RELEASE_MODEL_KEY}=${RC_MODEL}): this bd create does not follow the slice rules: ${notes.join("; ")}. ` +
    "This advisory does not block the command. Fix the bead with `bd label add|remove ID ...` as the beads-ledger skill's references/release-slices.md describes."
  )
}
