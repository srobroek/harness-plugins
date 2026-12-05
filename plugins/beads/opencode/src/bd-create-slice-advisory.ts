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
 * The advisory covers only plain literal `bd create` forms; the `release-slices` preflight check
 * is the full check. It skips a create with a word the shell could change (`$`, a backtick, a
 * glob, `~`, braces; single-quoted words are literal), a short-flag bundle, a store selector
 * after the verb, a file argument (`--graph`, `--metadata @file`, `-f`), `--help` in any
 * position and `--dry-run`. It never discovers a store: it uses only the store the write planner
 * resolved and verified for the command, and skips a create the planner did not place.
 *
 * A create is checked first, and reads its store's `release.model` only when it has a problem:
 * once per store and process, within {@link LOOKUP_TIMEOUT_MS}. A failed or slow read and any
 * value other than `rc` give no advisory.
 */

import { invocationFromArgv } from "@srobroek/opencode-lib/bd-actor-gate"
import { type BdTarget, type BdTargets, scannedBdCalls } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import type { ShellWord } from "@srobroek/opencode-lib/beads-shell"
import { supervise } from "@srobroek/opencode-lib/subprocess"
import { CUT_METADATA_KEY, isReleaseLabel, RC_MODEL, RELEASE_MODEL_KEY, readSlice } from "./release-labels.ts"

/** The longest the advisory waits for `release.model` reads in one command, all stores together, so it cannot eat the tool-call budget. */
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
/** Long names bd 1.3.x accepts for the same flag; `--label` is a hidden alias of `--labels` (checked with `--dry-run`). */
const LONG_ALIASES: Readonly<Record<string, string>> = { "--label": "--labels" }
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
  /** A short-flag bundle or attached value (`-qlx`, `-lrc.1`, `-fbatch.md`), which the advisory does not parse. */
  bundled: boolean
  /** A label value holds a double quote, a backslash or a character outside printable ASCII (a line break, U+0085), which bd's CSV reader may unquote, cut or trim differently; the advisory does not guess. */
  csvQuoted: boolean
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
  let bundled = false
  for (let index = 0; index < words.length; index++) {
    const token = words[index] as string
    if (token === "--") break
    if (token.startsWith("--")) {
      const equals = token.indexOf("=")
      const written = equals < 0 ? token : token.slice(0, equals)
      const flag = LONG_ALIASES[written] ?? written
      if (BOOLEAN_LONG[flag] === true) booleans.set(flag, equals < 0 || TRUE_VALUES[token.slice(equals + 1)] === true)
      else if (equals >= 0) add(flag, token.slice(equals + 1))
      else if (index + 1 < words.length) add(flag, words[++index] as string)
      continue
    }
    if (!/^-[A-Za-z]/.test(token)) continue
    const letters = token.slice(1)
    // `-h=true`, `-l=x`: one short flag with an explicit value.
    const explicit = /^([A-Za-z])=(.*)$/.exec(letters)
    const letter = explicit === null ? letters : (explicit[1] as string)
    if (letter.length > 1) {
      // More than one letter after a single `-` is a bundle; it is not parsed.
      bundled = true
      continue
    }
    const booleanName = BOOLEAN_SHORT[letter]
    if (booleanName !== undefined) {
      booleans.set(booleanName, explicit === null || TRUE_VALUES[explicit[2] as string] === true)
      continue
    }
    const flag = SHORT_VALUE[letter] ?? `-${letter}`
    if (explicit !== null) add(flag, explicit[2] as string)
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
  const labelValues = values.get("--labels") ?? []
  return {
    parent: last("--parent") || undefined,
    noInheritLabels: booleans.get("--no-inherit-labels") === true,
    type: TYPE_ALIASES[rawType] ?? rawType,
    labels: [...new Set(labelValues.flatMap(splitLabels))],
    csvQuoted: labelValues.some((value) => /["\\]|[^\x20-\x7e]/.test(value)),
    metadata: last("--metadata"),
    graph: last("--graph"),
    file: last("--file"),
    help: booleans.get("--help") === true,
    dryRun: booleans.get("--dry-run") === true,
    selectors,
    directory: last("--directory"),
    bundled,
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
    shape.bundled ||
    shape.csvQuoted ||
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
 * The site of one create's `release.model` read, from the target the write planner resolved and
 * verified for it: its shell directory, with its canonical store as `BEADS_DIR`. `undefined`
 * when the planner gave no verified store, so the advisory never discovers a store itself.
 */
export function releaseModelSite(target: BdTarget | undefined, env: NodeJS.ProcessEnv): ReleaseModelSite | undefined {
  if (target === undefined || "unresolved" in target || target.store === undefined) return undefined
  return { key: target.store, cwd: target.cwd, env: { ...env, BEADS_DIR: target.store }, dbArgs: [] }
}

/**
 * Whether a word reaches `bd` exactly as written: no parameter, command or arithmetic
 * substitution, backtick, glob, tilde or brace expansion. A wholly single-quoted word always does.
 */
export function isLiteralWord(word: ShellWord, source: string): boolean {
  const raw = source.slice(word.start, word.end)
  if (/^'[^']*'$/.test(raw)) return true
  return !word.expands && !/[$`]/.test(raw)
}

/** `lookup`, given up on at `limit`: the whole advisory's one deadline. Past it, no read starts. */
async function boundedLookup(
  lookup: ReleaseModelLookup,
  site: ReleaseModelSite,
  limit: number,
): Promise<string | undefined> {
  const remaining = limit - Date.now()
  if (remaining <= 0) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), remaining)
  })
  try {
    return await Promise.race([lookup(site, limit).catch(() => undefined), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The slice-rule advisory for one shell command, or `undefined`. It reads only the top-level
 * `bd create` calls the write planner placed, and only those it can read with certainty: every
 * word literal, no short-flag bundle, no store selector after the verb, and a store the planner
 * resolved. Everything else is skipped; the `release-slices` preflight check is the full check.
 */
export async function bdCreateSliceAdvisory(
  command: string,
  env: NodeJS.ProcessEnv,
  options: { targets: BdTargets; lookup?: ReleaseModelLookup; deadline: number },
): Promise<string | undefined> {
  const lookup = options.lookup ?? readReleaseModel
  // One deadline for every read in this command, so stalled stores share one wait.
  const limit = Math.min(options.deadline, Date.now() + LOOKUP_TIMEOUT_MS)
  const notes: string[] = []
  const stores = new Map<string, Promise<boolean>>()
  for (const call of scannedBdCalls(command) ?? []) {
    const words = call.argv.map((word) => word.value)
    const invocation = invocationFromArgv(words)
    if (invocation === undefined || CREATE_VERBS[invocation.verb] !== true) continue
    if (!call.argv.every((word) => isLiteralWord(word, command))) continue
    const shape = readCreateArgs(words)
    // The planner reads selectors before the verb only; one after it moves the store.
    if (readCreateArgs(invocation.args).selectors.length > 0) continue
    const problems = problemsOf(shape)
    if (problems.length === 0) continue
    const site = releaseModelSite(options.targets.get(invocation), env)
    if (site === undefined) continue
    let sliced = stores.get(site.key)
    if (sliced === undefined) {
      sliced = boundedLookup(lookup, site, limit).then((model) => model === RC_MODEL)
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
