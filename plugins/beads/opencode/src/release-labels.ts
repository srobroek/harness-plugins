/**
 * The label grammar of release slices (beads-ledger skill, `references/release-slices.md`).
 * A ledger opts in with `bd config set release.model rc`. A bead that carries a slice has one
 * `rc.N` label and one `release:X.Y.Z` label; an unscheduled bead has `release:backlog` alone.
 * A cut bead (metadata `release_cut`) has `release:X.Y.Z` and no `rc.N` label.
 * Pure functions only: the create-slice advisory, the `beads_slice` tool and preflight share them.
 */

export const RELEASE_MODEL_KEY = "release.model"
export const RELEASE_CURRENT_KEY = "release.current"
export const RELEASE_GATE_KEY = "release.gate"
export const RELEASE_TAG_PREFIX_KEY = "release.tag_prefix"
export const DEFAULT_TAG_PREFIX = "v"
export const RC_MODEL = "rc"
export const BACKLOG_LABEL = "release:backlog"
export const CUT_METADATA_KEY = "release_cut"
export const FINAL_CUT = "final"

// A slice number has no leading zero and at most four digits, so it stays exact in a JS number.
const SLICE = /^rc\.([1-9][0-9]{0,3})$/
// Each version component has at most six digits, so compareVersions stays exact.
const RELEASE = /^release:([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6})$/
const DEPRECATED: readonly RegExp[] = [
  /^rc[0-9]+$/, // rc1
  /^rc\.?[0-9]+-candidate$/, // rc1-candidate
  /^post-rc\.?[0-9]+$/, // post-rc1
  /^release:rc\.?[0-9]+$/, // release:rc.1
  /^release:[0-9]+\.[0-9]+\.[0-9]+-rc\.?[0-9]+$/, // release:3.0.0-rc.1
  /^release-blocking$/,
  /-blocker$/, // rc.1-blocker
]

/** The slice number of an `rc.N` label, or undefined. */
export function sliceNumber(label: string): number | undefined {
  const match = SLICE.exec(label)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

/** The version of a `release:X.Y.Z` label, or undefined. `release:backlog` is not a version. */
export function releaseVersion(label: string): string | undefined {
  return RELEASE.exec(label)?.[1]
}

/** Whether a label is a deprecated slice spelling that the ledger must not carry. */
export function isDeprecatedSliceLabel(label: string): boolean {
  return DEPRECATED.some((pattern) => pattern.test(label))
}

/** Whether a label belongs to the release grammar, valid or deprecated. Every `rc.*` label does. */
export function isReleaseLabel(label: string): boolean {
  return (
    sliceNumber(label) !== undefined ||
    releaseVersion(label) !== undefined ||
    label === BACKLOG_LABEL ||
    label.startsWith("release:") ||
    label.startsWith("rc.") ||
    isDeprecatedSliceLabel(label)
  )
}

/** The grammar problem of one label on its own (deprecated or malformed), or undefined. */
export function labelProblem(label: string): string | undefined {
  if (isDeprecatedSliceLabel(label)) return `deprecated label ${label}`
  if (label.startsWith("release:") && label !== BACKLOG_LABEL && releaseVersion(label) === undefined)
    return `malformed release label ${label}`
  if (label.startsWith("rc.") && sliceNumber(label) === undefined) return `malformed slice label ${label}`
  return undefined
}

/** Order two `X.Y.Z` versions numerically: negative when `a` is earlier, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number)
  const right = b.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export type SliceState =
  | { kind: "sliced"; slice: number; release: string }
  | { kind: "backlog" }
  | { kind: "cut"; release: string }
  | { kind: "none" }

export type SliceReading = { state: SliceState; problems: string[] }

/**
 * Read a bead's release labels. `isCut` says the bead is a cut bead (metadata `release_cut`).
 * `problems` lists every grammar violation; the state is the best reading despite them.
 */
export function readSlice(labels: readonly string[], isCut = false): SliceReading {
  const problems: string[] = []
  const slices = labels.filter((label) => sliceNumber(label) !== undefined)
  const releases = labels.filter((label) => releaseVersion(label) !== undefined)
  const backlog = labels.includes(BACKLOG_LABEL)
  for (const label of labels) {
    const problem = labelProblem(label)
    if (problem !== undefined) problems.push(problem)
  }
  if (slices.length > 1) problems.push(`more than one slice label: ${slices.join(", ")}`)
  if (releases.length > 1) problems.push(`more than one release label: ${releases.join(", ")}`)
  const release = releases[0] === undefined ? undefined : releaseVersion(releases[0])
  const slice = slices[0] === undefined ? undefined : sliceNumber(slices[0])
  if (isCut) {
    if (slice !== undefined) problems.push("a cut bead carries no rc.N label")
    if (backlog) problems.push(`a cut bead carries no ${BACKLOG_LABEL} label`)
    if (release === undefined) {
      problems.push("a cut bead needs a release:X.Y.Z label")
      return { state: { kind: "none" }, problems }
    }
    return { state: { kind: "cut", release }, problems }
  }
  if (backlog) {
    if (slice !== undefined || release !== undefined)
      problems.push(`${BACKLOG_LABEL} stands alone, without rc.N or release:X.Y.Z`)
    return { state: { kind: "backlog" }, problems }
  }
  if (slice !== undefined && release === undefined) problems.push(`rc.${slice} needs a release:X.Y.Z label`)
  if (slice === undefined && release !== undefined) problems.push(`release:${release} needs an rc.N label`)
  if (slice !== undefined && release !== undefined) return { state: { kind: "sliced", slice, release }, problems }
  return { state: { kind: "none" }, problems }
}

/** The labels to pass to `bd label add` for a slice: `rc.N,release:X.Y.Z`. */
export function sliceLabels(slice: number, release: string): string[] {
  return [`rc.${slice}`, `release:${release}`]
}
