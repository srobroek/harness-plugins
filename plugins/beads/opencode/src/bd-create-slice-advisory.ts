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
 * The label checks are pure and run first; only a create with a problem reads the store's
 * `release.model`, once per store and process. A read failure, or any value other than `rc`,
 * stays silent. Parent beads are never read. `--help` and `--dry-run` stay silent, and so does
 * a metadata or graph file the advisory cannot read.
 */

import { existsSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { globalValue, invocationFromArgv } from "@srobroek/opencode-lib/bd-actor-gate"
import type { BdTarget, BdTargets } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { closeParts, type ParsedCommand, parsedInvocations } from "@srobroek/opencode-lib/beads-shell"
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

/** Every slice-rule problem of one `bd create`, given the words after its verb. Pure but for `read`. */
export function createSliceProblems(args: readonly string[], read: ReadText): string[] {
  const shape = readCreateArgs(args)
  if (shape.help || shape.dryRun) return []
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

/** Where one `bd config get` runs: the store's directory and environment, and the flags that select it. */
export type ReleaseModelSite = { key: string; cwd: string; env: NodeJS.ProcessEnv; dbArgs: string[] }

/** Reads a store's `release.model`; `undefined` when the read fails. */
export type ReleaseModelLookup = (site: ReleaseModelSite, deadline: number) => Promise<string | undefined>

const modelCache = new Map<string, string>()

/** Forget every cached `release.model`, for tests. */
export function clearReleaseModelCacheForTests(): void {
  modelCache.clear()
}

/** The real lookup: `bd config get release.model`, cached per store for the process once it succeeds. */
export const readReleaseModel: ReleaseModelLookup = async (site, deadline) => {
  const cached = modelCache.get(site.key)
  if (cached !== undefined) return cached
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
  const value = run.stdout.trim().split("\n", 1)[0]?.trim() ?? ""
  modelCache.set(site.key, value)
  return value
}

/** The site of one create's `release.model` read: where its write lands, or `cwd` and `env` when the planner could not place it. */
export function releaseModelSite(
  target: BdTarget | undefined,
  dbArgs: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ReleaseModelSite {
  const placed = target !== undefined && !("unresolved" in target) ? target : undefined
  const siteEnv = { ...env }
  // A placed write runs in its shell directory with its canonical store as BEADS_DIR.
  const store = placed === undefined ? undefined : (placed.store ?? placed.beadsDir)
  if (placed !== undefined) {
    if (store === undefined || store === "") delete siteEnv.BEADS_DIR
    else siteEnv.BEADS_DIR = store
  }
  const siteCwd = placed?.cwd ?? cwd
  const beadsDir = siteEnv.BEADS_DIR
  const key =
    (beadsDir !== undefined && beadsDir !== "" ? resolve(siteCwd, beadsDir) : nearestStore(siteCwd)) ?? `cwd:${siteCwd}`
  return { cwd: siteCwd, env: siteEnv, dbArgs, key: [key, ...dbArgs].join("\0") }
}

/** The nearest `.beads` directory at or above `from`: the store bd discovers without `BEADS_DIR`. */
function nearestStore(from: string): string | undefined {
  let current = resolve(from)
  for (;;) {
    const store = join(current, ".beads")
    if (existsSync(store)) return store
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function fileReader(base: string): ReadText {
  return (path) => {
    try {
      return readFileSync(isAbsolute(path) ? path : resolve(base, path), "utf8")
    } catch {
      return undefined
    }
  }
}

/**
 * The slice-rule advisory for a parsed command, or `undefined`. Each `bd create`, nested ones
 * included, is judged on its own words; its store comes from the write planner's `targets`
 * where the planner placed it, and from `cwd` and `env` otherwise. The command always runs.
 */
export async function bdCreateSliceAdvisory(
  parsed: ParsedCommand,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { targets?: BdTargets; lookup?: ReleaseModelLookup; deadline: number },
): Promise<string | undefined> {
  const lookup = options.lookup ?? readReleaseModel
  const notes: string[] = []
  const stores = new Map<string, boolean>()
  for (const found of parsedInvocations(parsed)) {
    const invocation = invocationFromArgv(found.args)
    if (invocation === undefined || CREATE_VERBS[invocation.verb] !== true) continue
    const target = options.targets?.get(invocation)
    const placed = target !== undefined && !("unresolved" in target) ? target : undefined
    const directory = globalValue(invocation.globals, ["-C", "--directory"])
    const base = resolve(placed?.cwd ?? cwd, directory ?? ".")
    const problems = createSliceProblems(invocation.args, fileReader(base))
    if (problems.length === 0) continue
    const site = releaseModelSite(target, closeParts(found.args, invocation.verb).dbArgs, cwd, env)
    let sliced = stores.get(site.key)
    if (sliced === undefined) {
      sliced = (await lookup(site, options.deadline)) === RC_MODEL
      stores.set(site.key, sliced)
    }
    if (sliced) notes.push(...problems)
  }
  if (notes.length === 0) return undefined
  return (
    `Release slices (${RELEASE_MODEL_KEY}=${RC_MODEL}): this bd create does not follow the slice rules: ${notes.join("; ")}. ` +
    "The command ran as written. Fix the bead with `bd label add|remove ID ...` as the beads-ledger skill's references/release-slices.md describes."
  )
}
