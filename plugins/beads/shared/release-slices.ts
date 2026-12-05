/**
 * Release-slice analysis of a Beads ledger (beads-guide skill, `references/release-slices.md`).
 * Pure: it reads a snapshot of the ledger and returns findings. The `beads_slice` tool and the
 * `release-slices` preflight check share it; `common/skills/beads-guide/preflight.py`
 * reimplements the same rules over the same bd JSON, and both are tested on one fixture.
 */

import { envelopeData } from "../opencode/src/gate-admission.ts"
import {
  BACKLOG_LABEL,
  CUT_METADATA_KEY,
  compareVersions,
  FINAL_CUT,
  isReleaseLabel,
  labelProblem,
  readSlice,
  releaseVersion,
  type SliceState,
  sliceNumber,
} from "../opencode/src/release-labels.ts"

/**
 * Issue types that root a feature. bd 1.3.4 gives a root poured from the `beads-feature`
 * formula (`bd mol bond ... --pour`) the type `molecule`, not `feature`, and its steps the type
 * `task`; a hand-made or speckit feature root has the type `feature`. A feature root carries its
 * own slice; every bead below it carries no release label.
 */
export const FEATURE_ROOT_TYPES: ReadonlySet<string> = new Set(["feature", "molecule"])

/** Issue types that need a slice (or `release:backlog`) while open, unless inside a feature root. */
export const SLICED_TYPES: ReadonlySet<string> = new Set(["epic", "bug", "task", ...FEATURE_ROOT_TYPES])

export type SliceIssue = {
  id: string
  type: string
  status: string
  labels: string[]
  metadata: Record<string, unknown>
  parent?: string
}

/** A dependency edge: `from` depends on `to` (`bd dep add FROM TO`). */
export type SliceEdge = { from: string; to: string; type: string }

export type LedgerSnapshot = { issues: SliceIssue[]; edges: SliceEdge[]; current?: string }

export type SliceRule =
  | "slice"
  | "feature-step"
  | "label-grammar"
  | "epic-order"
  | "cut"
  | "cut-scope"
  | "cut-order"
  | "release-current"
  | "released-slice"

/** One violation. `beadId` is a bead id, or `release.current`, `cut:rc.N` or `cut:final` for a ledger-level finding. */
export type Finding = { beadId: string; rule: SliceRule; message: string; fix: string }

const isDict = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

function metadataOf(value: unknown): Record<string, unknown> {
  if (isDict(value)) return value
  if (typeof value !== "string" || value.trim() === "") return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isDict(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** What `bd config get KEY --json` answered: a value, unset (bd 1.3.4 prints `"value": ""`), or an unrecognized shape. */
export type ConfigRead = { kind: "value"; value: string } | { kind: "unset" } | { kind: "invalid" }

/** Read `bd config get KEY --json` (bare or `BD_JSON_ENVELOPE=1`); only a string `value` field is a valid answer. */
export function readConfig(value: unknown): ConfigRead {
  const data = envelopeData(value)
  if (!isDict(data) || typeof data.value !== "string") return { kind: "invalid" }
  const text = data.value.trim()
  return text === "" ? { kind: "unset" } : { kind: "value", value: text }
}

/**
 * Read `bd config list --json` (bare or enveloped) for one key, keeping the value as stored (no trim).
 * The list keeps empty values, so a key that is set to "" is `present` and an unset key is `absent`.
 */
export function readConfigEntry(value: unknown, key: string): { kind: "present"; value: string } | { kind: "absent" } | { kind: "invalid" } {
  const data = envelopeData(value)
  if (!isDict(data)) return { kind: "invalid" }
  if (!Object.hasOwn(data, key)) return { kind: "absent" }
  const entry = data[key]
  return typeof entry === "string" ? { kind: "present", value: entry } : { kind: "invalid" }
}

/** The value of `bd config get KEY --json`, `undefined` when unset or unreadable. */
export function configValue(value: unknown): string | undefined {
  const read = readConfig(value)
  return read.kind === "value" ? read.value : undefined
}

/** A snapshot from `bd list --all --json --limit 0` (bare or enveloped), or an error message. */
export function snapshotFrom(value: unknown, current?: string): LedgerSnapshot | string {
  const rows = envelopeData(value)
  if (!Array.isArray(rows)) return "bd list --all --json --limit 0 did not return an array of issues"
  const issues: SliceIssue[] = []
  const edges: SliceEdge[] = []
  for (const row of rows) {
    if (!isDict(row) || typeof row.id !== "string") continue
    let parent = typeof row.parent === "string" && row.parent !== "" ? row.parent : undefined
    for (const dep of Array.isArray(row.dependencies) ? row.dependencies : []) {
      if (!isDict(dep) || typeof dep.depends_on_id !== "string") continue
      const from: string = typeof dep.issue_id === "string" ? dep.issue_id : row.id
      const type: string = typeof dep.type === "string" ? dep.type : "blocks"
      edges.push({ from, to: dep.depends_on_id, type })
      if (type === "parent-child" && from === row.id) parent ??= dep.depends_on_id
    }
    issues.push({
      id: row.id,
      type: typeof row.issue_type === "string" ? row.issue_type : typeof row.type === "string" ? row.type : "",
      status: typeof row.status === "string" ? row.status : "",
      labels: strings(row.labels),
      metadata: metadataOf(row.metadata),
      ...(parent === undefined ? {} : { parent }),
    })
  }
  return { issues, edges, ...(current === undefined ? {} : { current }) }
}

const closed = (issue: SliceIssue): boolean => issue.status === "closed"

/** The `release_cut` value of a cut bead: a slice number, `final`, `invalid`, or undefined for a bead that is no cut. */
export function cutValue(issue: SliceIssue): number | "final" | "invalid" | undefined {
  // Only a missing key means "not a cut"; a present key with any other value ("", null) is an invalid cut.
  if (!Object.hasOwn(issue.metadata, CUT_METADATA_KEY)) return undefined
  const raw = issue.metadata[CUT_METADATA_KEY]
  if (raw === FINAL_CUT) return "final"
  const slice = typeof raw === "string" ? sliceNumber(raw) : undefined
  return slice ?? "invalid"
}

/** Why a bead with `release_cut` metadata is not a valid cut bead: a task whose labels are `release:X.Y.Z` alone. */
export function cutProblems(issue: SliceIssue): string[] {
  const value = cutValue(issue)
  if (value === undefined) return []
  const problems: string[] = []
  if (issue.type !== "task") problems.push(`a cut bead is a task, not ${issue.type || "an untyped bead"}`)
  if (value === "invalid") problems.push(`${CUT_METADATA_KEY} must be rc.N or ${FINAL_CUT}`)
  return [...problems, ...readSlice(issue.labels, true).problems]
}

/** The slice a valid cut bead cuts, or undefined for any other bead, an invalid cut record included. */
export function validCut(issue: SliceIssue): number | "final" | undefined {
  const value = cutValue(issue)
  if (value === undefined || value === "invalid" || cutProblems(issue).length > 0) return undefined
  return value
}

/** Lookups over one snapshot. */
class Ledger {
  readonly byId = new Map<string, SliceIssue>()
  constructor(readonly snapshot: LedgerSnapshot) {
    for (const issue of snapshot.issues) this.byId.set(issue.id, issue)
  }

  /** Ancestors nearest first, stopping at a cycle or a parent outside the snapshot. */
  ancestors(id: string): SliceIssue[] {
    const seen = new Set([id])
    const found: SliceIssue[] = []
    let next = this.byId.get(id)?.parent
    while (next !== undefined && !seen.has(next)) {
      seen.add(next)
      const issue = this.byId.get(next)
      if (issue === undefined) break
      found.push(issue)
      next = issue.parent
    }
    return found
  }

  featureRootAbove(id: string): SliceIssue | undefined {
    return this.ancestors(id).find((issue) => FEATURE_ROOT_TYPES.has(issue.type))
  }

  nearestEpic(id: string): SliceIssue | undefined {
    return this.ancestors(id).find((issue) => issue.type === "epic")
  }

  /** The slice a valid cut bead cuts; a bead inside a feature root is never a cut. */
  cutOf(issue: SliceIssue): number | "final" | undefined {
    return this.featureRootAbove(issue.id) === undefined ? validCut(issue) : undefined
  }

  /** Valid cut beads of `release` whose `release_cut` is `slice`. */
  cuts(slice: number | "final", release: string): SliceIssue[] {
    return this.snapshot.issues.filter((issue) => this.cutOf(issue) === slice && issue.labels.includes(`release:${release}`))
  }

  blocks(from: string): string[] {
    return this.snapshot.edges.filter((edge) => edge.from === from && edge.type === "blocks").map((edge) => edge.to)
  }

  /**
   * Beads whose labels literally include `rc.N` and `release:<release>`, any status. Cut metadata
   * plays no part, so a malformed cut record with those labels still belongs to the scope.
   */
  labelled(slice: number, release: string): string[] {
    return this.snapshot.issues
      .filter((issue) => issue.labels.includes(`rc.${slice}`) && issue.labels.includes(`release:${release}`))
      .map((issue) => issue.id)
  }

  /** Beads of `release` in no rc slice, valid cut beads aside: the final cut's own scope, normally empty. */
  releaseOnly(release: string): string[] {
    return this.snapshot.issues
      .filter((issue) => this.cutOf(issue) === undefined && issue.labels.includes(`release:${release}`))
      .filter((issue) => !issue.labels.some((label) => sliceNumber(label) !== undefined))
      .map((issue) => issue.id)
  }

  /** Slice numbers of `release` in use: on any bead's labels, or on a valid cut bead. */
  slicesInUse(release: string): number[] {
    const used = new Set<number>()
    for (const issue of this.snapshot.issues) {
      const cut = this.cutOf(issue)
      if (typeof cut === "number" && issue.labels.includes(`release:${release}`)) used.add(cut)
      if (!issue.labels.includes(`release:${release}`)) continue
      for (const label of issue.labels) {
        const slice = sliceNumber(label)
        if (slice !== undefined) used.add(slice)
      }
    }
    return [...used].sort((a, b) => a - b)
  }

  /** The slice whose cut precedes `slice`: `rc.(N-1)`, or for the final cut the last slice in use. */
  previous(slice: number | "final", release: string): number | undefined {
    if (slice === "final") return this.slicesInUse(release).at(-1)
    return slice > 1 ? slice - 1 : undefined
  }
}

export type SliceScope = {
  slice: number | "final"
  /** Every cut bead of the slice; exactly one is valid. */
  cuts: string[]
  cut?: string
  /** The previous cut: `rc.(N-1)`'s, or for the final cut the cut of the last slice in use. */
  predecessor?: string
  /** The slice of the predecessor, whether or not its cut exists. */
  previous?: number
  /** The cut's `blocks` edges minus the predecessor. */
  scope: string[]
  /** Beads the scope must equal: labelled `rc.N` plus `release:<current>`, or for the final cut the beads of the release in no rc slice. */
  labelled: string[]
  /** Scope beads that are not closed, or that the snapshot does not hold. */
  open: string[]
}

function scopeOf(ledger: Ledger, slice: number | "final"): SliceScope {
  const release = ledger.snapshot.current
  if (release === undefined) return { slice, cuts: [], scope: [], labelled: [], open: [] }
  const cuts = ledger.cuts(slice, release).map((issue) => issue.id)
  const cut = cuts.length === 1 ? cuts[0] : undefined
  const previous = ledger.previous(slice, release)
  const before = previous === undefined ? [] : ledger.cuts(previous, release)
  const predecessor = before.length === 1 ? before[0]?.id : undefined
  const scope = cut === undefined ? [] : ledger.blocks(cut).filter((id) => id !== predecessor)
  const labelled = slice === "final" ? ledger.releaseOnly(release) : ledger.labelled(slice, release)
  const open = scope.filter((id) => {
    const issue = ledger.byId.get(id)
    return issue === undefined || !closed(issue)
  })
  return {
    slice,
    cuts,
    ...(cut === undefined ? {} : { cut }),
    ...(predecessor === undefined ? {} : { predecessor }),
    ...(previous === undefined ? {} : { previous }),
    scope,
    labelled,
    open,
  }
}

/** The scope of slice `rc.N` (or the final cut) in `release.current`: cut, predecessor, scope and open scope beads. */
export function scope(snapshot: LedgerSnapshot, slice: number | "final"): SliceScope {
  return scopeOf(new Ledger(snapshot), slice)
}

/** Beads the cut must cover without an edge (`missing`), and cut edges to beads it must not cover (`extra`). */
export function scopeMismatch(found: SliceScope): { missing: string[]; extra: string[] } {
  const edges = new Set(found.scope)
  const labels = new Set(found.labelled)
  return { missing: found.labelled.filter((id) => !edges.has(id)), extra: found.scope.filter((id) => !labels.has(id)) }
}

const sliceName = (slice: number | "final"): string => (slice === "final" ? FINAL_CUT : `rc.${slice}`)

function cutCreate(slice: number | "final", release: string): string {
  const title = slice === "final" ? `Cut ${release}` : `Cut ${release}-rc.${slice}`
  return `bd create '${title}' -t task -l release:${release} --metadata '{"${CUT_METADATA_KEY}":"${sliceName(slice)}"}'`
}

/** Whether a sliced child sits after its epic: a later release, or the same release and a later slice. */
function laterThan(child: SliceState, epic: SliceState): boolean {
  if (child.kind !== "sliced") return false
  if (epic.kind === "backlog") return true
  if (epic.kind !== "sliced") return false
  const order = compareVersions(child.release, epic.release)
  return order > 0 || (order === 0 && child.slice > epic.slice)
}

function beadFindings(ledger: Ledger, issue: SliceIssue, current: string | undefined, out: Finding[]): void {
  const grammar = new Set<string>()
  for (const label of issue.labels) {
    const problem = labelProblem(label)
    if (problem === undefined) continue
    grammar.add(problem)
    out.push({ beadId: issue.id, rule: "label-grammar", message: problem, fix: `bd label remove ${issue.id} ${label}` })
  }
  const open = !closed(issue)
  // Every open bead, cut beads included, belongs to release.current; checked before any cut-specific return.
  const versions = issue.labels.map(releaseVersion).filter((version): version is string => version !== undefined)
  const stale = current === undefined ? undefined : versions.find((version) => version !== current)
  if (open && current !== undefined && stale !== undefined) {
    const slice = issue.labels.find((label) => sliceNumber(label) !== undefined)
    out.push({
      beadId: issue.id,
      rule: "release-current",
      message: `open bead in release ${stale}, not release.current ${current}`,
      fix:
        cutValue(issue) !== undefined
          ? `close the stale cut bead ${issue.id}, or relabel it release:${current} (bd label remove ${issue.id} release:${stale}; bd label add ${issue.id} release:${current})`
          : `move it to a slice of ${current} (bd label remove ${issue.id} ${slice === undefined ? "" : `${slice},`}release:${stale}; bd label add ${issue.id} rc.N,release:${current}; fix its cut edges) or close it`,
    })
  }
  const cut = cutValue(issue)
  // Ancestry first: a bead inside a feature root carries no release label and is never a cut.
  const root = ledger.featureRootAbove(issue.id)
  if (root !== undefined) {
    const labels = issue.labels.filter((label) => isReleaseLabel(label) && labelProblem(label) === undefined)
    if (labels.length > 0)
      out.push({
        beadId: issue.id,
        rule: "feature-step",
        message: `inside feature ${root.id}, so it carries no release label: ${labels.join(", ")}`,
        fix: `bd label remove ${issue.id} ${labels.join(",")}`,
      })
    if (cut !== undefined)
      out.push({
        beadId: issue.id,
        rule: "cut",
        message: `invalid cut bead: inside feature ${root.id}, a bead is never a cut bead`,
        fix: `bd update ${issue.id} --unset-metadata ${CUT_METADATA_KEY}; a cut bead is a task outside every feature`,
      })
    return
  }
  if (cut !== undefined) {
    for (const problem of cutProblems(issue).filter((text) => !grammar.has(text)))
      out.push({
        beadId: issue.id,
        rule: "cut",
        message: `invalid cut bead: ${problem}`,
        fix: `a cut bead is a task with ${CUT_METADATA_KEY}=rc.N or ${FINAL_CUT} and the release:X.Y.Z label alone; repair it or bd update ${issue.id} --unset-metadata ${CUT_METADATA_KEY}`,
      })
    return
  }
  const reading = readSlice(issue.labels)
  const structural = reading.problems.filter((text) => !grammar.has(text))
  if (open && structural.length > 0)
    out.push({
      beadId: issue.id,
      rule: "slice",
      message: structural.join("; "),
      fix: `leave one rc.N label plus release:X.Y.Z, or ${BACKLOG_LABEL} alone (bd label remove / bd label add)`,
    })
  else if (open && reading.state.kind === "none" && SLICED_TYPES.has(issue.type))
    out.push({
      beadId: issue.id,
      rule: "slice",
      message: `an open ${issue.type} needs one rc.N label plus release:X.Y.Z, or ${BACKLOG_LABEL}`,
      fix: `bd label add ${issue.id} rc.N,release:${current ?? "X.Y.Z"} (then bd dep add CUT ${issue.id}), or bd label add ${issue.id} ${BACKLOG_LABEL}`,
    })
  const state = reading.state
  if (state.kind !== "sliced") return
  const released = open ? releasedCut(ledger, state.slice, state.release) : undefined
  if (released !== undefined)
    out.push({
      beadId: issue.id,
      rule: "released-slice",
      message: `open bead in rc.${state.slice} of ${state.release}, which is released: its cut ${released} is closed`,
      fix: `beads_slice move ${issue.id} to a later slice (or backlog), or close it`,
    })
  const epic = ledger.nearestEpic(issue.id)
  if (epic === undefined) return
  const epicState = readSlice(epic.labels).state
  if (laterThan(state, epicState))
    out.push({
      beadId: issue.id,
      rule: "epic-order",
      message: `slice rc.${state.slice} (${state.release}) is later than its epic ${epic.id} (${epicState.kind === "sliced" ? `rc.${epicState.slice}, ${epicState.release}` : BACKLOG_LABEL})`,
      fix:
        epicState.kind === "sliced"
          ? `beads_slice move ${issue.id} to rc.${epicState.slice}, or move the epic first (raiseEpic)`
          : `beads_slice move ${issue.id} to backlog, or slice the epic ${epic.id} first (raiseEpic)`,
    })
}

function cutFindings(ledger: Ledger, current: string, out: Finding[]): void {
  // An rc ledger with release.current always plans a final cut, even with only backlog work.
  const slices: Array<number | "final"> = [...ledger.slicesInUse(current), "final"]
  for (const slice of slices) {
    const found = scopeOf(ledger, slice)
    const name = sliceName(slice)
    if (found.cuts.length === 0) {
      out.push({ beadId: `cut:${name}`, rule: "cut", message: `no cut bead for ${name} of ${current}`, fix: cutCreate(slice, current) })
      continue
    }
    if (found.cut === undefined) {
      out.push({
        beadId: found.cuts[0] ?? `cut:${name}`,
        rule: "cut",
        message: `more than one cut bead for ${name} of ${current}: ${found.cuts.join(", ")}`,
        fix: "keep one cut bead per slice; tell the maintainer",
      })
      continue
    }
    const cut = found.cut
    const { missing, extra } = scopeMismatch(found)
    for (const id of missing)
      out.push({ beadId: id, rule: "cut-scope", message: `labelled ${name} but cut ${cut} has no edge to it`, fix: `bd dep add ${cut} ${id}` })
    for (const id of extra)
      out.push({
        beadId: id,
        rule: "cut-scope",
        message:
          slice === "final"
            ? `final cut ${cut} blocks on it but it belongs to an rc slice or to no part of ${current}`
            : `cut ${cut} of ${name} blocks on it but it is not labelled ${name},release:${current}`,
        fix: slice === "final" ? `bd dep remove ${cut} ${id}` : `bd dep remove ${cut} ${id}, or label it ${name},release:${current}`,
      })
    const previous = found.previous
    if (previous === undefined) continue
    if (found.predecessor === undefined) {
      out.push({
        beadId: cut,
        rule: "cut-order",
        message: `cut ${cut} of ${name} has no single cut bead for rc.${previous} to depend on`,
        fix: `create or deduplicate the rc.${previous} cut bead, then bd dep add ${cut} CUT_rc.${previous}`,
      })
      continue
    }
    if (!ledger.blocks(cut).includes(found.predecessor))
      out.push({
        beadId: cut,
        rule: "cut-order",
        message: `cut ${cut} of ${name} does not depend on the rc.${previous} cut ${found.predecessor}`,
        fix: `bd dep add ${cut} ${found.predecessor}`,
      })
  }
}

/** Every release-slice finding of a ledger that opted in (`release.model rc`), in snapshot order. */
export function analyze(snapshot: LedgerSnapshot): Finding[] {
  const ledger = new Ledger(snapshot)
  const out: Finding[] = []
  if (snapshot.current === undefined)
    out.push({
      beadId: "release.current",
      rule: "release-current",
      message: "release.current is not set, so no cut can be checked",
      fix: "bd config set release.current X.Y.Z (the maintainer sets it)",
    })
  for (const issue of snapshot.issues) beadFindings(ledger, issue, snapshot.current, out)
  if (snapshot.current !== undefined) cutFindings(ledger, snapshot.current, out)
  return out
}

export type CutReadiness = { ok: boolean; slice: number | "final"; cut?: string; predecessor?: string; blockers: string[] }

/** Whether a slice may be cut: one cut bead, labels and edges agree, every scope bead and the previous cut closed. */
export function cutReadiness(snapshot: LedgerSnapshot, slice: number | "final"): CutReadiness {
  const ledger = new Ledger(snapshot)
  const name = sliceName(slice)
  const blockers: string[] = []
  if (snapshot.current === undefined) return { ok: false, slice, blockers: ["release.current is not set"] }
  const found = scopeOf(ledger, slice)
  const base = { slice, ...(found.cut === undefined ? {} : { cut: found.cut }), ...(found.predecessor === undefined ? {} : { predecessor: found.predecessor }) }
  if (found.cut === undefined) {
    blockers.push(
      found.cuts.length === 0
        ? `no cut bead for ${name} of ${snapshot.current}`
        : `more than one cut bead for ${name}: ${found.cuts.join(", ")}`,
    )
    return { ...base, ok: false, blockers }
  }
  const cut = ledger.byId.get(found.cut)
  if (cut !== undefined && closed(cut)) blockers.push(`cut ${found.cut} is already closed`)
  const previous = found.previous
  if (previous !== undefined) {
    if (found.predecessor === undefined) blockers.push(`no single cut bead for rc.${previous}`)
    else {
      if (!ledger.blocks(found.cut).includes(found.predecessor))
        blockers.push(`cut ${found.cut} does not depend on the rc.${previous} cut ${found.predecessor}`)
      const before = ledger.byId.get(found.predecessor)
      if (before === undefined || !closed(before)) blockers.push(`the rc.${previous} cut ${found.predecessor} is not closed`)
    }
  }
  const { missing, extra } = scopeMismatch(found)
  if (missing.length > 0) blockers.push(`${slice === "final" ? "beads of the release in no rc slice" : `labelled ${name}`} without a cut edge: ${missing.join(", ")}`)
  if (extra.length > 0) blockers.push(`cut edges to beads outside the ${name} scope: ${extra.join(", ")}`)
  if (found.open.length > 0) blockers.push(`open scope beads: ${found.open.join(", ")}`)
  // A cut is cumulative: every earlier slice's scope must be closed too, not only its cut bead.
  for (const earlier of ledger.slicesInUse(snapshot.current).filter((number) => slice === "final" || number < slice))
    for (const id of ledger.labelled(earlier, snapshot.current)) {
      const bead = ledger.byId.get(id)
      if (bead !== undefined && !closed(bead) && ledger.cutOf(bead) === undefined) blockers.push(`open bead ${id} is still in the earlier slice rc.${earlier}`)
    }
  return { ...base, ok: blockers.length === 0, blockers }
}

export type MovePlan =
  | { ok: true; writes: string[][]; note: string }
  | { ok: false; reason: string }

/** The closed cut bead of slice `slice` of `release`, when that slice is released; undefined otherwise. */
function releasedCut(ledger: Ledger, slice: number, release: string): string | undefined {
  const cuts = ledger.cuts(slice, release)
  return cuts.length === 1 && cuts[0] !== undefined && closed(cuts[0]) ? cuts[0].id : undefined
}

function cutFor(ledger: Ledger, slice: number): { id: string } | { reason: string } {
  const found = scopeOf(ledger, slice)
  if (found.cut !== undefined) return { id: found.cut }
  return {
    reason:
      found.cuts.length === 0
        ? `no cut bead for rc.${slice}; tell the maintainer`
        : `more than one cut bead for rc.${slice} (${found.cuts.join(", ")}); tell the maintainer`,
  }
}

/** Parse a move target: `rc.N` or `backlog`. */
export function moveTarget(to: unknown): number | "backlog" | undefined {
  if (to === "backlog" || to === BACKLOG_LABEL) return "backlog"
  return typeof to === "string" ? sliceNumber(to) : undefined
}

function planOne(ledger: Ledger, id: string, to: number | "backlog", raiseEpic: boolean, depth: number): MovePlan {
  const current = ledger.snapshot.current
  if (current === undefined) return { ok: false, reason: "release.current is not set" }
  const issue = ledger.byId.get(id)
  if (issue === undefined) return { ok: false, reason: `no bead ${id}` }
  if (cutValue(issue) !== undefined) return { ok: false, reason: `${id} is a cut bead; it has no slice` }
  const root = ledger.featureRootAbove(id)
  if (root !== undefined) return { ok: false, reason: `${id} is inside feature ${root.id}, so it follows that feature's slice; move ${root.id}` }
  const reading = readSlice(issue.labels)
  if (reading.problems.length > 0) return { ok: false, reason: `repair ${id}'s labels first: ${reading.problems.join("; ")}` }
  const from = reading.state
  if (from.kind === "sliced" && from.release !== current)
    return { ok: false, reason: `${id} is in release ${from.release}, not release.current ${current}` }
  if (from.kind !== "sliced" && from.kind !== "backlog") return { ok: false, reason: `${id} has no slice or ${BACKLOG_LABEL} label to move from` }
  if ((from.kind === "backlog" && to === "backlog") || (from.kind === "sliced" && from.slice === to))
    return { ok: true, writes: [], note: `${id} is already in ${to === "backlog" ? BACKLOG_LABEL : `rc.${to}`}` }
  const released = to === "backlog" ? undefined : releasedCut(ledger, to, current)
  if (released !== undefined)
    return { ok: false, reason: `rc.${to} of ${current} is released: its cut ${released} is closed, so no bead moves into it; pick a later slice` }
  const writes: string[][] = []
  const notes: string[] = []
  if (to !== "backlog") {
    const epic = ledger.nearestEpic(id)
    const target: SliceState = { kind: "sliced", slice: to, release: current }
    if (epic !== undefined && laterThan(target, readSlice(epic.labels).state)) {
      if (!raiseEpic) return { ok: false, reason: `rc.${to} is later than the slice of epic ${epic.id}; moving the epic is a decision of its own (raiseEpic)` }
      if (depth > 16) return { ok: false, reason: "the epic chain is too deep" }
      const raised = planOne(ledger, epic.id, to, raiseEpic, depth + 1)
      if (!raised.ok) return { ok: false, reason: `cannot raise epic ${epic.id}: ${raised.reason}` }
      writes.push(...raised.writes)
      notes.push(raised.note)
    }
  }
  // Moving an epic earlier, or to the backlog, must not leave a child, closed or open, later than it.
  const targetState: SliceState = to === "backlog" ? { kind: "backlog" } : { kind: "sliced", slice: to, release: current }
  const later =
    issue.type !== "epic"
      ? []
      : ledger.snapshot.issues.filter(
          (child) =>
            cutValue(child) === undefined &&
            ledger.nearestEpic(child.id)?.id === id &&
            ledger.featureRootAbove(child.id) === undefined &&
            laterThan(readSlice(child.labels).state, targetState),
        )
  if (later.length > 0)
    return { ok: false, reason: `children would be later than epic ${id}: ${later.map((child) => child.id).join(", ")}; move them first` }
  const cutA = from.kind === "sliced" ? cutFor(ledger, from.slice) : undefined
  if (cutA !== undefined && "reason" in cutA) return { ok: false, reason: cutA.reason }
  const cutB = to === "backlog" ? undefined : cutFor(ledger, to)
  if (cutB !== undefined && "reason" in cutB) return { ok: false, reason: cutB.reason }
  if (from.kind === "sliced") {
    if (to === "backlog") {
      writes.push(["label", "remove", id, `rc.${from.slice},release:${current}`], ["label", "add", id, BACKLOG_LABEL])
    } else writes.push(["label", "remove", id, `rc.${from.slice}`], ["label", "add", id, `rc.${to}`])
    if (cutA !== undefined) writes.push(["dep", "remove", cutA.id, id])
  } else {
    writes.push(["label", "remove", id, BACKLOG_LABEL], ["label", "add", id, `rc.${to},release:${current}`])
  }
  if (cutB !== undefined) writes.push(["dep", "add", cutB.id, id])
  notes.push(`${id}: ${from.kind === "sliced" ? `rc.${from.slice}` : BACKLOG_LABEL} -> ${to === "backlog" ? BACKLOG_LABEL : `rc.${to}`}`)
  return { ok: true, writes, note: notes.join("; ") }
}

/**
 * The writes that move bead `id` to slice `to` of release.current, in order (`bd` argv without
 * `bd`), as the reference's "Move a bead to another slice" lists them. With `raiseEpic`, an epic
 * whose slice is earlier than `to` moves first.
 */
export function planMove(snapshot: LedgerSnapshot, id: string, to: number | "backlog", raiseEpic = false): MovePlan {
  return planOne(new Ledger(snapshot), id, to, raiseEpic, 0)
}
