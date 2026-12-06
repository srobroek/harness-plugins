/**
 * Shared on-disk state for "one remover per worktree".
 *
 * Two plugins touch the same agent worktrees: `subagent-worktree` creates them as lanes and
 * `delivery` records landings and could clean them up. They must not each remove on their
 * own snapshot, and they cannot import each other (each plugin bundles its own copy of this
 * lib, so module state is not shared either). The state therefore lives on disk, under the
 * repository's git common directory, which every worktree of the repository shares:
 *
 *   <git-common-dir>/opencode/lane-claims/<sha1(canonical dir)>.json   one per lane
 *   <git-common-dir>/opencode/landings/<receiptId>.json                one per landing delivery has not finished
 *   <git-common-dir>/opencode/lane-notices/<sha1(canonical dir)>.json  the notices already sent about a lane
 *   <git-common-dir>/opencode/removals/<sha1(resolved dir)>.json       a delivery removal whose absence went unproven
 *
 * A claim means "subagent-worktree owns this worktree; delivery never removes it". A landing
 * record carries delivery's facts for the owner to read: the landed head and any denial.
 * Parsers are pure; the fs adapters are thin and bounded. A file that cannot be read is
 * reported as such, never as absent, so callers fail closed.
 */

import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const MAX_FILE_BYTES = 64 * 1024
const MAX_LANDINGS = 500

export type LaneClaim = {
  directory: string
  branch: string
  sessionID: string
  parentID: string
  createdAt: number
  /**
   * Bumped, under the directory lock, by every resume of the lane's child. A removal captures it
   * before collecting facts and aborts if it changed. Plugins load once per location, so this
   * counter has to live on disk, not in memory.
   */
  generation: number
  /** When the child was last resumed, for the resume window. */
  resumedAt?: number
}

/** What delivery records about a landing whose worktree is not removed yet. */
export type LandingRecord = {
  receiptId: string
  /** The worktree the receipt names. */
  worktree: string
  /** The PR head that was merged: the landed proof for a worktree whose HEAD is still that commit. */
  headRefOid: string
  /** The session that ran `delivery_land`. */
  sessionID: string
  landedAt: number
  /** The inline cleanup (or an explicit call) was refused; only an authorized explicit call clears it. */
  denied?: { at: number; sessionID: string }
  /** The beads reminder was sent. */
  nudged?: boolean
}

/**
 * A delivery removal of a worktree whose absence it could not prove, so it moved none of the lane's
 * sessions. A later pass that proves the worktree gone moves them from this record: the lane roots and
 * the worktree's spellings, both taken by the removal's final check while the path still resolved, and
 * the physical worktree the removal verified, which must be gone too (a symlinked parent of the receipt's
 * path can vanish while the worktree behind it stays).
 */
export type RemovalRecord = {
  /** The worktree the receipt names, resolved (not canonical: the path may be gone when it is read). */
  worktree: string
  /** The physical worktree the removal was bound to, verified before it ran. */
  physicalTarget: string
  /** The lane's root sessions. */
  roots: string[]
  /** Every spelling of the worktree a lane session may be recorded in. */
  worktrees: string[]
  removedAt: number
}

export type Read<T> = { kind: "missing" } | { kind: "unreadable"; reason: string } | { kind: "present"; value: T }

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

export function parseClaim(value: unknown): LaneClaim | undefined {
  if (!isObject(value)) return undefined
  const directory = text(value.directory)
  const branch = text(value.branch)
  const sessionID = text(value.sessionID)
  const parentID = text(value.parentID)
  const createdAt = finite(value.createdAt)
  if (!directory || !branch || !sessionID || !parentID || createdAt === undefined) return undefined
  const resumedAt = finite(value.resumedAt)
  return { directory, branch, sessionID, parentID, createdAt, generation: finite(value.generation) ?? 0, ...(resumedAt === undefined ? {} : { resumedAt }) }
}

export function parseLanding(value: unknown): LandingRecord | undefined {
  if (!isObject(value)) return undefined
  const receiptId = text(value.receiptId)
  const worktree = text(value.worktree)
  const headRefOid = text(value.headRefOid)
  const sessionID = text(value.sessionID)
  const landedAt = finite(value.landedAt)
  if (!receiptId || !worktree || !headRefOid || !sessionID || landedAt === undefined) return undefined
  const denied = isObject(value.denied) ? value.denied : undefined
  const deniedAt = finite(denied?.at)
  const deniedBy = text(denied?.sessionID)
  return {
    receiptId,
    worktree,
    headRefOid,
    sessionID,
    landedAt,
    ...(deniedAt !== undefined && deniedBy ? { denied: { at: deniedAt, sessionID: deniedBy } } : {}),
    ...(value.nudged === true ? { nudged: true } : {}),
  }
}

const texts = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => text(entry) !== undefined) ? [...(value as string[])] : undefined

export function parseRemoval(value: unknown): RemovalRecord | undefined {
  if (!isObject(value)) return undefined
  const worktree = text(value.worktree)
  const physicalTarget = text(value.physicalTarget)
  const roots = texts(value.roots)
  const worktrees = texts(value.worktrees)
  const removedAt = finite(value.removedAt)
  if (!worktree || !physicalTarget || roots === undefined || worktrees === undefined || worktrees.length === 0 || removedAt === undefined) return undefined
  return { worktree, physicalTarget, roots, worktrees, removedAt }
}

/** The real path when it exists, else the resolved one: claims and landings compare by this. */
export function canonicalDirectory(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

export function claimKey(directory: string): string {
  return createHash("sha1").update(canonicalDirectory(directory)).digest("hex")
}

export const claimFile = (commonDir: string, directory: string) =>
  join(commonDir, "opencode", "lane-claims", `${claimKey(directory)}.json`)

/** Receipt ids are `<epoch>-<hex>`; anything else cannot name a file here. */
const SAFE_ID = /^[A-Za-z0-9._-]+$/
export const landingFile = (commonDir: string, receiptId: string) => {
  if (!SAFE_ID.test(receiptId)) throw new Error(`unsafe receipt id ${JSON.stringify(receiptId)}`)
  return join(commonDir, "opencode", "landings", `${receiptId}.json`)
}

function readJson<T>(path: string, parse: (value: unknown) => T | undefined): Read<T> {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unreadable", reason: (error as Error).message }
  }
  if (raw.length > MAX_FILE_BYTES) return { kind: "unreadable", reason: "file too large" }
  try {
    const value = parse(JSON.parse(raw))
    return value === undefined ? { kind: "unreadable", reason: "unrecognised content" } : { kind: "present", value }
  } catch (error) {
    return { kind: "unreadable", reason: (error as Error).message }
  }
}

function writeAtomic(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true })
  const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(temp, `${JSON.stringify(value)}\n`)
  renameSync(temp, path)
}

const MAX_NOTICES = 50

export const noticeFile = (commonDir: string, directory: string) =>
  join(commonDir, "opencode", "lane-notices", `${claimKey(directory)}.json`)

function parseNotices(value: unknown): string[] | undefined {
  if (!isObject(value) || !Array.isArray(value.keys)) return undefined
  return value.keys.filter((key): key is string => typeof key === "string")
}

/** The keys of the notices already sent about the lane at `directory`; missing is an empty list. */
export function readNotices(commonDir: string, directory: string): Read<string[]> {
  const read = readJson(noticeFile(commonDir, directory), parseNotices)
  return read.kind === "missing" ? { kind: "present", value: [] } : read
}

/** Record `key` as sent. The caller holds the directory lock, so the read-modify-write cannot interleave. */
export function recordNotice(commonDir: string, directory: string, key: string) {
  const read = readNotices(commonDir, directory)
  const keys = read.kind === "present" ? read.value : []
  if (keys.includes(key)) return
  writeAtomic(noticeFile(commonDir, directory), { keys: [...keys, key].slice(-MAX_NOTICES) })
}

/**
 * Forget `key` (the send failed after it was recorded). The caller holds the directory lock. True once the
 * key is no longer recorded; false when the file cannot be read. A failed write throws.
 */
export function forgetNotice(commonDir: string, directory: string, key: string): boolean {
  const read = readNotices(commonDir, directory)
  if (read.kind !== "present") return false
  if (read.value.includes(key)) writeAtomic(noticeFile(commonDir, directory), { keys: read.value.filter((entry) => entry !== key) })
  return true
}

export const readClaim = (commonDir: string, directory: string): Read<LaneClaim> =>
  readJson(claimFile(commonDir, directory), parseClaim)

export function writeClaim(commonDir: string, claim: Omit<LaneClaim, "generation"> & { generation?: number }) {
  writeAtomic(claimFile(commonDir, claim.directory), { ...claim, generation: claim.generation ?? claim.createdAt })
}

/**
 * Record a resume: generation + 1 and `resumedAt`. The caller holds the directory lock. Returns the
 * new generation, or -1 when the claim is missing or unreadable.
 */
export function bumpClaim(commonDir: string, directory: string, now: number): number {
  const read = readClaim(commonDir, directory)
  if (read.kind !== "present") return -1
  const next = { ...read.value, generation: read.value.generation + 1, resumedAt: now }
  writeAtomic(claimFile(commonDir, directory), next)
  return next.generation
}

export function removeClaim(commonDir: string, directory: string) {
  rmSync(claimFile(commonDir, directory), { force: true })
  rmSync(noticeFile(commonDir, directory), { force: true })
}

export const readLanding = (commonDir: string, receiptId: string): Read<LandingRecord> =>
  readJson(landingFile(commonDir, receiptId), parseLanding)

export function writeLanding(commonDir: string, record: LandingRecord) {
  writeAtomic(landingFile(commonDir, record.receiptId), record)
}

export function removeLanding(commonDir: string, receiptId: string) {
  rmSync(landingFile(commonDir, receiptId), { force: true })
}

/** Keyed by the resolved path, which the receipt gives the same before and after the directory goes. */
export const removalFile = (commonDir: string, worktree: string) =>
  join(commonDir, "opencode", "removals", `${createHash("sha1").update(resolve(worktree)).digest("hex")}.json`)

/** The removal recorded for `worktree`; a record naming another path (a key collision) is unreadable. */
export function readRemoval(commonDir: string, worktree: string): Read<RemovalRecord> {
  const read = readJson(removalFile(commonDir, worktree), parseRemoval)
  if (read.kind === "present" && read.value.worktree !== resolve(worktree)) return { kind: "unreadable", reason: `it names ${read.value.worktree}` }
  return read
}

/** The caller holds the removal's lock (`lockedRemoval` in `worktree-locks.ts`). */
export function writeRemoval(commonDir: string, record: RemovalRecord) {
  writeAtomic(removalFile(commonDir, record.worktree), { ...record, worktree: resolve(record.worktree) })
}

/** The caller holds the removal's lock (`lockedRemoval` in `worktree-locks.ts`). */
export function removeRemoval(commonDir: string, worktree: string) {
  rmSync(removalFile(commonDir, worktree), { force: true })
}

/**
 * Every landing record. `unreadable` is set when the directory or any record could not be read,
 * so a caller that needs "no denial" can refuse to conclude it.
 */
export function listLandings(commonDir: string): { records: LandingRecord[]; unreadable: boolean } {
  const directory = join(commonDir, "opencode", "landings")
  try {
    statSync(directory)
  } catch (error) {
    // Only absence is "no records". A directory a parent's permissions hide, or an ancestor that is not
    // a directory (ENOTDIR, never written by delivery), may stand where records are expected.
    return { records: [], unreadable: (error as NodeJS.ErrnoException).code !== "ENOENT" }
  }
  let names: string[]
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".json"))
  } catch {
    return { records: [], unreadable: true }
  }
  if (names.length > MAX_LANDINGS) return { records: [], unreadable: true }
  const records: LandingRecord[] = []
  let unreadable = false
  for (const name of names) {
    const read = readJson(join(directory, name), parseLanding)
    if (read.kind === "present") records.push(read.value)
    else if (read.kind === "unreadable") unreadable = true
  }
  return { records, unreadable }
}

/** The landing records that name `directory`. Pure. */
export function landingsFor(records: readonly LandingRecord[], directory: string): LandingRecord[] {
  const want = canonicalDirectory(directory)
  return records.filter((record) => canonicalDirectory(record.worktree) === want)
}

export type Ownership = { owner: "none" } | { owner: "lane"; claim: LaneClaim } | { owner: "unknown"; reason: string }

/** Who may remove `directory`: a lane's claim means subagent-worktree only; an unreadable claim means nobody. Pure. */
export function ownershipOf(read: Read<LaneClaim>): Ownership {
  if (read.kind === "present") return { owner: "lane", claim: read.value }
  if (read.kind === "unreadable") return { owner: "unknown", reason: read.reason }
  return { owner: "none" }
}
