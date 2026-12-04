/**
 * Warn about `bd create` commands that break the release-slice rules (beads-ledger skill,
 * `references/release-slices.md`) in a ledger whose `release.model` is `rc`. Guidance only:
 * the advisory never blocks the command, and the agent sees it with the command's result.
 *
 * 1. A create with `--parent` should pass `--no-inherit-labels`: bd copies the parent's labels
 *    otherwise, slice labels included.
 * 2. A create without a parent, of type epic, feature, bug or task (bd's default), should carry
 *    `rc.N,release:X.Y.Z` or `release:backlog`. A cut bead (metadata `release_cut`) carries
 *    `release:X.Y.Z` and no `rc.N`, with or without a parent.
 * 3. Release-grammar labels with problems (deprecated, malformed, unpaired, doubled) are flagged
 *    on any create.
 *
 * The advisory reads no file the command names: `--graph FILE`, `--metadata @file` and a
 * markdown batch (`-f`) get no advisory, and the `release-slices` preflight check catches
 * them after creation. `--help`, in any position, and `--dry-run` get none either.
 *
 * A create is checked first, and reads its store's `release.model` only when it has a problem:
 * once per store and process, within {@link LOOKUP_TIMEOUT_MS}. A store the advisory cannot
 * resolve exactly, a failed or slow read, and any value other than `rc` give no advisory.
 */

import { invocationFromArgv } from "@srobroek/opencode-lib/bd-actor-gate"
import { type BdTarget, type BdTargets, bdStoreFor } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { type ParsedCommand, parsedInvocations } from "@srobroek/opencode-lib/beads-shell"
import { supervise } from "@srobroek/opencode-lib/subprocess"
import { CUT_METADATA_KEY, isReleaseLabel, RC_MODEL, RELEASE_MODEL_KEY, readSlice } from "./release-labels.ts"

/** The longest the advisory waits for one `release.model` read, so it cannot eat the tool-call budget. */
export const LOOKUP_TIMEOUT_MS = 2_000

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
/** Flags that choose the store, as the write lock reads them. */
const SELECTORS = ["--directory", "--db", "--database"] as const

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
  /** The store selectors, the last value of each flag winning: `--directory DIR`, `--db PATH`, `--database NAME`, `--global`. */
  selectors: string[]
  /** The `-C` / `--directory` value, if any. */
  directory: string | undefined
}

/**
 * Read the flags of one `bd create` from the words after `bd`, globals and verb included. Each
 * flag takes its value as bd's flag parser does, so a value such as `--description --global`
 * is a description, never a selector. Positional words (the verb, the title) are skipped.
 */
export function readCreateArgs(words: readonly string[]): CreateShape {
  const values = new Map<string, string[]>()
  const booleans = new Map<string, boolean>()
  const add = (flag: string, value: string) => values.set(flag, [...(values.get(flag) ?? []), value])
  for (let index = 0; index < words.length; index++) {
    const token = words[index] as string
    if (token === "--") break
    if (token.startsWith("--")) {
      const equals = token.indexOf("=")
      const flag = equals < 0 ? token : token.slice(0, equals)
      if (BOOLEAN_LONG[flag] === true) booleans.set(flag, equals < 0 || TRUE_VALUES[token.slice(equals + 1)] === true)
      else if (equals >= 0) add(flag, token.slice(equals + 1))
      else if (index + 1 < words.length) add(flag, words[++index] as string)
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
    else if (index + 1 < words.length) add(flag, words[++index] as string)
  }
  const last = (flag: string) => values.get(flag)?.at(-1)
  const rawType = (last("--type") ?? DEFAULT_TYPE).toLowerCase()
  const selectors: string[] = []
  for (const flag of SELECTORS) {
    const value = last(flag)
    if (value !== undefined) selectors.push(flag, value)
  }
  if (booleans.get("--global") === true) selectors.push("--global")
  return {
    parent: last("--parent") || undefined,
    noInheritLabels: booleans.get("--no-inherit-labels") === true,
    type: TYPE_ALIASES[rawType] ?? rawType,
    labels: (values.get("--labels") ?? []).flatMap(splitLabels),
    metadata: last("--metadata"),
    graph: last("--graph"),
    file: last("--file"),
    help: booleans.get("--help") === true,
    dryRun: booleans.get("--dry-run") === true,
    selectors,
    directory: last("--directory"),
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

/** Rules 2 and 3 for one bead about to be created. `parented`: it has a parent. */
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

/**
 * Whether the advisory leaves a create alone: help or a dry run, or a create whose beads it would
 * have to read from a file (`--graph`, `--metadata @file`, a markdown batch).
 */
function skipsCreate(shape: CreateShape): boolean {
  return (
    shape.help ||
    shape.dryRun ||
    shape.file !== undefined ||
    shape.graph !== undefined ||
    shape.metadata?.startsWith("@") === true
  )
}

/** Every slice-rule problem of one `bd create`, from the words after `bd`. Pure: it reads no file. */
export function createSliceProblems(words: readonly string[]): string[] {
  return problemsOf(readCreateArgs(words))
}

function problemsOf(shape: CreateShape): string[] {
  if (skipsCreate(shape)) return []
  const isCut = metadataIsCut(shape.metadata)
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
 * planner placed it at (the session's `cwd` and `env` otherwise), with the create's own store
 * selectors. The key is the canonical store those resolve to, as the write lock resolves it;
 * `undefined` when there is no exact store (`--global`, `--database`, a `--db` that does not exist,
 * a write placed only at run time, or no ledger at all).
 */
export function releaseModelSite(
  target: BdTarget | undefined,
  selectors: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ReleaseModelSite | undefined {
  if (target !== undefined && "unresolved" in target) return undefined
  const siteEnv = { ...env }
  if (target !== undefined) {
    if (target.beadsDir === undefined || target.beadsDir === "") delete siteEnv.BEADS_DIR
    else siteEnv.BEADS_DIR = target.beadsDir
  }
  const siteCwd = target?.cwd ?? cwd
  const key = bdStoreFor(selectors, siteCwd, siteEnv)
  return key === undefined ? undefined : { key, cwd: siteCwd, env: siteEnv, dbArgs: selectors }
}

/** `lookup`, given up on after {@link LOOKUP_TIMEOUT_MS} or at `deadline`, whichever comes first. */
async function boundedLookup(
  lookup: ReleaseModelLookup,
  site: ReleaseModelSite,
  deadline: number,
): Promise<string | undefined> {
  const limit = Math.min(deadline, Date.now() + LOOKUP_TIMEOUT_MS)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), Math.max(0, limit - Date.now()))
  })
  try {
    return await Promise.race([lookup(site, limit).catch(() => undefined), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The slice-rule advisory for a parsed command, or `undefined`. Each `bd create`, nested ones
 * included, is judged on its own words; a create with a problem then reads its store's opt-in.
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
  for (const found of parsedInvocations(parsed)) {
    const invocation = invocationFromArgv(found.args)
    if (invocation === undefined || CREATE_VERBS[invocation.verb] !== true) continue
    const shape = readCreateArgs(found.args)
    const problems = problemsOf(shape)
    if (problems.length === 0) continue
    const site = releaseModelSite(options.targets?.get(invocation), shape.selectors, cwd, env)
    if (site === undefined) continue
    let sliced = stores.get(site.key)
    if (sliced === undefined) {
      sliced = boundedLookup(lookup, site, options.deadline).then((model) => model === RC_MODEL)
      stores.set(site.key, sliced)
    }
    if (await sliced) notes.push(...problems)
  }
  if (notes.length === 0) return undefined
  return (
    `Release slices (${RELEASE_MODEL_KEY}=${RC_MODEL}): this bd create does not follow the slice rules: ${notes.join("; ")}. ` +
    "This advisory does not block the command. Fix the bead with `bd label add|remove ID ...` as the beads-ledger skill's references/release-slices.md describes."
  )
}
