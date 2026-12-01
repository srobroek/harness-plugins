/**
 * What each session last said is running, one raw report per session.
 *
 * The idle hook hands delivery the session's `background` list. Delivery keeps it as it came, in one
 * file per session under `<receipts root>/.running/`, and decides nothing at write time: whether a
 * report touches a worktree is judged when a removal asks (`reportBlock`), with the worktree in hand.
 * So a report needs no repository, no clone listing and no session lookup to be recorded.
 *
 * Threat model: the receipts root belongs to one machine, and any OpenCode server on that machine may
 * write it. Reports from another host hold until they expire, measured on the reader's clock against
 * the file's mtime; clocks across hosts are not trusted, so `at` only orders the writes of one session.
 *
 * Only the session that wrote a report clears it (an empty list deletes the file), or its deletion.
 * A write never replaces a report of the same session that has a newer `at`. The compare and the
 * rename are one step only while the caller holds the store's lease (`pending-cleanup.ts` takes it for
 * every write and for a removal's last read through the removal); nothing here takes it.
 *
 * Pure functions over the directory, tested directly in `running-reports.test.ts`.
 */

import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { basename, join, resolve, sep } from "node:path"
import { readBoundedBytes } from "@srobroek/opencode-lib/bounded-read"
import { type HeldLease, holdLease, type LeaseOptions, withLease } from "@srobroek/opencode-lib/lease-lock"
import { processAlive } from "@srobroek/opencode-lib/subprocess"
import { HOLD_EXPIRY_MS } from "@srobroek/opencode-lib/worktree-locks"

/** A report is a few hundred bytes per job; anything bigger than this is not read, and not written. */
export const MAX_REPORT_BYTES = 1024 * 1024

/**
 * One entry of the idle hook's `background` list. The host's list gives a shell its `command` and the
 * session that owns it, and nothing about where it runs; `cwd` is the shell's start directory, which delivery records from
 * the `shell` call that started it, when it saw that call. `endedAt` is set by the
 * writer on a job that has left the session's job list but may still be running: the host marks a job cancelled before its
 * shell exits, so the job stays in the report, ended, for a grace window. `placeUnknown` marks a shell whose start was seen but whose
 * directory is not joined yet: it holds every worktree until a later report records its `cwd`. It is written without
 * `sessionID` and `childSessionID` (see {@link wireJob}), so a released reader, which holds a job that names no owning
 * session, holds it too; `placedFor` keeps the owner's id apart for the join.
 */
export type ReportJob = { kind: string; sessionID?: string; childSessionID?: string; shellID?: string; command?: string; cwd?: string; placeUnknown?: true; placedFor?: string; endedAt?: number }

/**
 * A session's last report from one server instance: its jobs, when it was written (`at`, for display and
 * versioning only), by which server (host, pid and instance), and the instance's local generation of the
 * report (`gen`), which orders that instance's own writes. Each instance writes only its own file for a
 * session, so no ordering between instances is needed. A file written before `gen` existed reads as 0.
 */
export type RunningReport = { sessionID: string; jobs: ReportJob[]; at: number; pid: number; host: string; instance: string; gen: number }

/** What a writer hands over: `gen` defaults to 0. */
export type NewReport = Omit<RunningReport, "gen"> & { gen?: number }

/** A report as read: with the file's mtime, which is what expiry is measured against. */
export type StoredReport = RunningReport & { mtimeMs: number }

/** What a job's session lookup found: where it works, that the host does not have it, or that nothing could be learned. */
export type JobLookup = { state: "at"; directory: string | undefined } | { state: "missing" } | { state: "unknown" }

/** The receipts root, where every plugin of a machine keeps `.running/` and its lease: `DELIVERY_RECEIPTS_DIR`, else `~/.omp/receipts`. */
export function receiptsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DELIVERY_RECEIPTS_DIR?.trim() ?? ""
  const home = env.HOME?.trim() ?? ""
  return configured === "" ? join(home === "" ? homedir() : home, ".omp", "receipts") : resolve(configured)
}

export const runningDirectory = (receiptsRoot: string) => join(receiptsRoot, ".running")

const sessionKey = (sessionID: string) => createHash("sha1").update(sessionID).digest("hex")

/** The file of `sessionID`'s report from `instance`: one per session and instance, so no two writers share one. */
export const reportFile = (receiptsRoot: string, sessionID: string, instance: string) =>
  join(runningDirectory(receiptsRoot), `${sessionKey(sessionID)}.${createHash("sha1").update(instance).digest("hex").slice(0, 16)}.json`)

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

const optionalString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

/**
 * A report from its file's text; undefined when it is not one. This, with the exported
 * {@link RunningReport} type, is the one schema of what delivery persists here: every read goes through
 * it and a type or shape that does not match makes the file unreadable. Pure.
 */
export function parseReport(text: string): RunningReport | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isObject(raw) || typeof raw.sessionID !== "string" || raw.sessionID === "") return undefined
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return undefined
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid < 1) return undefined
  if (typeof raw.host !== "string" || raw.host === "" || typeof raw.instance !== "string" || !Array.isArray(raw.jobs)) return undefined
  if (raw.gen !== undefined && (typeof raw.gen !== "number" || !Number.isInteger(raw.gen) || raw.gen < 0)) return undefined
  const jobs: ReportJob[] = []
  for (const job of raw.jobs) {
    if (!isObject(job) || typeof job.kind !== "string") return undefined
    // A field that is present must be text: a report that says something else is not one.
    const fields = [job.sessionID, job.childSessionID, job.shellID, job.command, job.cwd, job.placedFor]
    if (fields.some((field) => field !== undefined && typeof field !== "string")) return undefined
    if (job.endedAt !== undefined && (typeof job.endedAt !== "number" || !Number.isFinite(job.endedAt))) return undefined
    const [sessionID, childSessionID, shellID, command, cwd, placedFor] = fields.map(optionalString)
    jobs.push({
      kind: job.kind,
      ...(sessionID === undefined ? {} : { sessionID }),
      ...(childSessionID === undefined ? {} : { childSessionID }),
      ...(shellID === undefined ? {} : { shellID }),
      ...(command === undefined ? {} : { command }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(job.placeUnknown === true ? { placeUnknown: true as const } : {}),
      ...(placedFor === undefined ? {} : { placedFor }),
      ...(typeof job.endedAt === "number" ? { endedAt: job.endedAt } : {}),
    })
  }
  return { sessionID: raw.sessionID, jobs, at: raw.at, pid: raw.pid, host: raw.host, instance: raw.instance, gen: raw.gen ?? 0 }
}

type Stored = { kind: "report"; report: StoredReport } | { kind: "absent" } | { kind: "unreadable" }

/** The file at `path`: a report, nothing, or something that is not a small regular file holding one. Never blocks on a FIFO. */
export function readStored(path: string): Stored {
  const read = readBoundedBytes(path, MAX_REPORT_BYTES)
  if (read.kind === "absent") return { kind: "absent" }
  if (read.kind === "unreadable") return { kind: "unreadable" }
  const parsed = parseReport(read.bytes.toString("utf8"))
  if (parsed === undefined) return { kind: "unreadable" }
  try {
    return { kind: "report", report: { ...parsed, mtimeMs: statSync(path).mtimeMs } }
  } catch {
    return { kind: "unreadable" }
  }
}

/**
 * A job as it is written. A job whose start directory is not known (`placeUnknown`, no `cwd`) loses its owning session ids:
 * a reader that predates `placeUnknown` judges a job with no owner as one whose working directory is unknown, and holds it,
 * where it would otherwise place it where its owner works. The owner is kept as `placedFor`.
 */
export function wireJob(job: ReportJob): ReportJob {
  if (job.placeUnknown !== true || job.cwd !== undefined) return job
  const { sessionID, childSessionID: _child, ...rest } = job
  return { ...rest, ...(sessionID === undefined ? {} : { placedFor: sessionID }) }
}

/**
 * Record `report` as its instance's one report of the session: a temp file and a rename. The caller holds
 * the store's lease and decides, by its own generation, that this write is the session's current one.
 * Throws when it cannot write.
 */
export function writeReport(receiptsRoot: string, report: NewReport): void {
  const full: RunningReport = { ...report, jobs: report.jobs.map(wireJob), gen: report.gen ?? 0 }
  const text = JSON.stringify(full)
  if (Buffer.byteLength(text) > MAX_REPORT_BYTES) throw new Error(`the report of ${report.sessionID} is larger than ${MAX_REPORT_BYTES} bytes`)
  mkdirSync(runningDirectory(receiptsRoot), { recursive: true })
  const file = reportFile(receiptsRoot, report.sessionID, report.instance)
  const temp = `${file}.${randomUUID()}.tmp`
  writeFileSync(temp, text)
  renameSync(temp, file)
}

/** The instance's clear of its own report: its file is deleted, and no other instance's is touched. Throws when it cannot. */
export function clearReport(receiptsRoot: string, sessionID: string, instance: string): void {
  rmSync(reportFile(receiptsRoot, sessionID, instance), { force: true })
}

/**
 * The instance's removal of its report for a deleted session, unless the file on disk carries a generation
 * above `maxGen` (a newer incarnation of the session wrote it). A file that cannot be read is the
 * instance's own and goes. Throws when it cannot delete.
 */
export function removeReport(receiptsRoot: string, sessionID: string, instance: string, maxGen: number = Number.POSITIVE_INFINITY): "removed" | "kept" {
  const file = reportFile(receiptsRoot, sessionID, instance)
  const stored = readStored(file)
  if (stored.kind === "report" && stored.report.gen > maxGen) return "kept"
  rmSync(file, { force: true })
  return "removed"
}

/** Every instance's report of every session (and legacy files). `unreadable` when the directory (other than absent) or any entry could not be read safely. */
export function readReports(receiptsRoot: string): { reports: StoredReport[]; unreadable: boolean } {
  const directory = runningDirectory(receiptsRoot)
  let names: string[]
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".json"))
  } catch (error) {
    return { reports: [], unreadable: (error as NodeJS.ErrnoException).code !== "ENOENT" }
  }
  const reports: StoredReport[] = []
  let unreadable = false
  for (const name of names) {
    const stored = readStored(join(directory, name))
    if (stored.kind === "report") reports.push(stored.report)
    else if (stored.kind === "unreadable") unreadable = true
  }
  return { reports, unreadable }
}

/** Whether a report can be written right now: a real probe write in the directory reports go to. Any error is unsafe. */
export function reportsWritable(receiptsRoot: string): boolean {
  const directory = runningDirectory(receiptsRoot)
  try {
    mkdirSync(directory, { recursive: true })
    const probe = join(directory, `.probe.${randomUUID()}`)
    writeFileSync(probe, "")
    rmSync(probe, { force: true })
    return true
  } catch {
    return false
  }
}

/** What a report's version is: it changes when the session writes it again. */
export const reportVersion = (report: RunningReport): string => `${report.sessionID}:${report.at}:${report.instance}:${report.gen}:${JSON.stringify(report.jobs)}`

/**
 * What decides whether a report still counts: the reader's clock (against the file's mtime), who the
 * reader is (host and server instance) and whether a process is alive.
 */
export type ReportClock = { now: number; host: string; instance: string; alive: (pid: number) => boolean; expiryMs?: number }

/**
 * Whether a report still counts. On this host the reporter's process decides, and its age does not: a
 * report of this server counts (its process is this one), and one of another server on this host counts
 * while its pid is alive, however old its file is. A report from another host cannot be judged by pid, so
 * it counts until its file is older than the expiry on the reader's clock. Pure.
 */
export function reportLive(report: StoredReport, clock: ReportClock): boolean {
  if (report.instance === clock.instance) return true
  if (report.host === clock.host) return clock.alive(report.pid)
  return clock.now - report.mtimeMs < (clock.expiryMs ?? HOLD_EXPIRY_MS)
}

const sameServer = (report: RunningReport, clock: ReportClock): boolean => report.instance === clock.instance

const namesWorktree = (command: string | undefined, forms: readonly string[]): boolean =>
  command !== undefined && forms.some((form) => command.includes(form))

/** The sessions whose location says where a job runs, when the job itself does not say. */
const jobSessions = (job: ReportJob): string[] => [job.sessionID, job.childSessionID].filter((id): id is string => typeof id === "string")

/** Whether `directory` is the worktree or inside it. */
const within = (directory: string, forms: readonly string[]): boolean =>
  forms.some((form) => directory === form || directory.startsWith(form.endsWith(sep) ? form : `${form}${sep}`))

/** Whether `directory` holds the worktree, so a walk or a relative path from it may reach in. */
const above = (directory: string, forms: readonly string[]): boolean => forms.some((form) => form.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`))

/** Words that change what a later relative path means, or hide a path from the text: a command with one reaches somewhere unknown. */
const UNCERTAIN_REACH = /(^|[\s;&|(){}])(cd|pushd|popd|chdir|eval|source|exec|\.)(?=[\s;&|(){}]|$)|[$`~*?[\\{"']/

/**
 * Whether a job started in `cwd`, which is outside the worktree, may still reach it: its cwd holds the worktree, its command
 * changes directory, expands a variable, a substitution or `~`, or has a word that, taken as a path from `cwd`, lands in the
 * worktree once symlinks are resolved. A command that is not known (missing, empty or blank) cannot be shown to stay out,
 * so it holds: the host lists a shell with its command, so an absent one is a payload this reader does not understand.
 * Words are split on blanks and shell punctuation, with `=` and `:` too, so `--directory=../linked` is read. Conservative:
 * it is a text check, and a command it cannot read as paths holds.
 */
function mayReach(command: string | undefined, cwd: string, forms: readonly string[], canonical: (path: string) => string): boolean {
  if (above(cwd, forms)) return true
  if (command === undefined || command.trim() === "") return true
  if (UNCERTAIN_REACH.test(command)) return true
  return command
    .split(/[\s;&|(){}<>=:,]+/)
    .some((word) => word !== "" && !word.startsWith("-") && within(canonical(resolve(cwd, word)), forms))
}

/**
 * The session ids whose location a removal has to look up before {@link reportBlock} can decide: each
 * live report's own session (only this server's reports: another server's sessions say nothing about
 * them), and the sessions of its jobs that a command or a recorded cwd does not already settle. Pure.
 */
export function neededLookups(reports: readonly StoredReport[], forms: readonly string[], clock: ReportClock): string[] {
  const ids = new Set<string>()
  for (const report of reports) {
    if (!reportLive(report, clock) || report.jobs.length === 0) continue
    if (sameServer(report, clock)) ids.add(report.sessionID)
    for (const job of report.jobs) {
      if (namesWorktree(job.command, forms) || job.cwd !== undefined || job.placeUnknown === true) continue
      for (const id of jobSessions(job)) ids.add(id)
    }
  }
  return [...ids]
}

/**
 * Why a live report keeps the worktree whose path is `forms` (the raw and the canonical path), or
 * undefined. A job holds when its command names the worktree, or its recorded cwd is inside it. A job
 * with no recorded cwd runs where its owning sessions work: it holds when one of them works inside the
 * worktree, cannot be located (the lookup failed or timed out, or the host gave no directory), or was
 * not looked up at all (a report that came in after the lookups); a job with no owning session has no
 * cwd to establish, so it holds. A session the host does not have is skipped, and so is a report whose
 * own session it does not have, but only for a report of this server: another server's reports are
 * judged by its pid, never by what this host's sessions say. `canonical` maps a path to its canonical
 * form. Pure.
 */
export function reportBlock(
  reports: readonly StoredReport[],
  forms: readonly string[],
  lookup: (sessionID: string) => JobLookup | undefined,
  clock: ReportClock,
  canonical: (path: string) => string,
): string | undefined {
  for (const report of reports) {
    if (!reportLive(report, clock) || report.jobs.length === 0) continue
    const ours = sameServer(report, clock)
    // A report of this server whose own session the host no longer has holds nothing, except for its ended jobs: the host
    // marks a job cancelled before its shell exits, so an ended job may still be stopping whatever became of its session.
    const sessionGone = ours && lookup(report.sessionID)?.state === "missing"
    for (const job of report.jobs) {
      if (sessionGone && job.endedAt === undefined) continue
      if (namesWorktree(job.command, forms)) return `session ${report.sessionID} has a ${job.kind} running that names the worktree`
      if (job.cwd === undefined && job.placeUnknown === true) return `session ${report.sessionID} has a ${job.kind} whose start directory is not known yet`
      if (job.cwd !== undefined) {
        if (within(canonical(job.cwd), forms)) return `session ${report.sessionID} has a ${job.kind} running in the worktree`
        if (mayReach(job.command, canonical(job.cwd), forms, canonical)) return `session ${report.sessionID} has a ${job.kind} that may reach the worktree from its directory`
        continue
      }
      const owners = jobSessions(job)
      if (owners.length === 0) return `session ${report.sessionID} has a ${job.kind} whose working directory is unknown`
      for (const id of owners) {
        const found = lookup(id)
        if (found === undefined) return `session ${report.sessionID} reported work in session ${id}, which has not been looked up`
        if (found.state === "unknown") return `session ${report.sessionID} reported work in session ${id}, whose location could not be read`
        if (found.state === "missing") {
          if (ours && job.endedAt !== undefined) return `session ${report.sessionID} has a ${job.kind} that ended and may still be stopping, in session ${id}, which the host no longer has`
          if (ours) continue
          return `session ${report.sessionID} (another server) reported work in session ${id}, which this server cannot place`
        }
        if (found.directory === undefined) return `session ${report.sessionID} reported work in session ${id}, which has no working directory`
        if (within(canonical(found.directory), forms)) return `session ${report.sessionID} has work in session ${id}, which runs in the worktree`
      }
    }
  }
  return undefined
}

/** The store's lease file: every writer of a report, and every remover from its last read to its end, holds it. */
export const runningLeaseFile = (receiptsRoot: string) => join(receiptsRoot, ".running.lock")

/**
 * Why the reports hold a removal of `forms` for a remover with no session lookup (pi, OMP): nothing
 * about where a job's session works can be learned, so a job that records no cwd and does not name the
 * worktree in its command holds. A store that cannot be read or written holds too. Liveness is by pid
 * on this host and by expiry otherwise. Read under the store's lease. Pure apart from reading the store.
 */
export function blockWithoutSessionLookup(
  receiptsRoot: string,
  forms: readonly string[],
  clock: Pick<ReportClock, "now" | "host" | "alive">,
  canonical: (path: string) => string,
): string | undefined {
  if (!reportsWritable(receiptsRoot)) return "the running-work store is not writable, so running work cannot be ruled out"
  const read = readReports(receiptsRoot)
  if (read.unreadable) return "the running-work reports cannot be read, so running work cannot be ruled out"
  // No instance of a server matches this one, so no report is judged dead by what a session lookup says.
  return reportBlock(read.reports, forms, () => ({ state: "unknown" }), { ...clock, instance: "" }, canonical)
}


// --- discovery of the roots reports may be written under ----------------------------------------
//
// Delivery's `receiptsDirectory` option moves its receipts root, and with it `.running/`, away from the
// root the environment names. Another plugin (the lane remover) cannot read that option, so a Delivery
// with an overridden root registers it under a fixed anchor: the root the environment names
// (`DELIVERY_RECEIPTS_DIR`, else `~/.omp/receipts`), which every plugin of one server resolves alike. A remover judges the
// anchor's own reports and those of every live registered root. Registration happens before Delivery
// writes a report to its root, under the registry's lease; a remover holds that lease, then each root's
// lease in path order, from its last read to the end of its removal, so a root registered meanwhile
// waits and is seen by the next removal. A writer takes one root's lease and never the registry's while
// holding it, so no lease is taken against this order. A registration that cannot be written or read
// is never ignored: the registrant falls back to the anchor, and a remover holds.

/** Registrations read at most; more than this is not a registry a removal can judge, so it holds. */
export const MAX_REGISTERED_ROOTS = 64
const MAX_ROOT_ENTRY_BYTES = 4096

/** Where a server says its reports go, and who says so. */
export type RootEntry = { root: string; pid: number; host: string; instance: string }

export const rootsDirectory = (anchor: string) => join(anchor, ".roots")
/** The registry's lease: held to register a root, and by a remover from its last read to its end. */
export const rootsLeaseFile = (anchor: string) => join(anchor, ".roots.lock")

/** A registration from its file's text; undefined when it is not one (a relative or empty root included). Pure. */
export function parseRootEntry(text: string): RootEntry | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isObject(raw) || typeof raw.root !== "string" || raw.root === "" || resolve(raw.root) !== raw.root) return undefined
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid < 1) return undefined
  if (typeof raw.host !== "string" || raw.host === "" || typeof raw.instance !== "string") return undefined
  return { root: raw.root, pid: raw.pid, host: raw.host, instance: raw.instance }
}

/**
 * The physical form of a root: symlinks of its deepest existing part resolved, the rest appended. Two spellings of
 * one directory are one root, so each is registered, leased and read once. A path that cannot be resolved is returned as is.
 */
export function physicalRoot(path: string): string {
  const absolute = resolve(path)
  let existing = absolute
  const rest: string[] = []
  for (;;) {
    try {
      return join(realpathSync(existing), ...rest)
    } catch {
      const parent = resolve(existing, "..")
      if (parent === existing) return absolute
      rest.unshift(basename(existing))
      existing = parent
    }
  }
}

/** Names read from the registry at most; a directory with more is not one a removal or a registration can judge. */
const MAX_REGISTRY_SCAN = 1024

/**
 * Register `entry.root` (in its physical form) under `anchor`, holding the registry's lease. Under the lease it first
 * reclaims the registrations that are provably dead (their registrant is on this host and gone), so restarts do not
 * fill the cap; an entry that cannot be read is left, and a registry that is still at the cap refuses. Throws when it
 * cannot: the caller must then not write reports to that root. Returns the physical root.
 */
export async function registerRoot(anchor: string, entry: RootEntry, lease: Omit<LeaseOptions, "owner"> = {}, alive: (pid: number) => boolean = processAlive): Promise<string> {
  const root = physicalRoot(entry.root)
  const home = physicalRoot(anchor)
  mkdirSync(home, { recursive: true })
  const result = await withLease(rootsLeaseFile(home), { owner: "delivery root registration", ...lease }, () => {
    const directory = rootsDirectory(home)
    mkdirSync(directory, { recursive: true })
    const names = readdirSync(directory).filter((name) => name.endsWith(".json"))
    if (names.length > MAX_REGISTRY_SCAN) throw new Error(`the registry of receipts roots holds more than ${MAX_REGISTRY_SCAN} entries`)
    const file = join(directory, `${createHash("sha1").update(root).digest("hex")}.${createHash("sha1").update(entry.instance).digest("hex").slice(0, 16)}.json`)
    let live = 0
    for (const name of names) {
      if (join(directory, name) === file) continue
      const read = readBoundedBytes(join(directory, name), MAX_ROOT_ENTRY_BYTES)
      if (read.kind === "absent") continue
      const found = read.kind === "unreadable" ? undefined : parseRootEntry(read.bytes.toString("utf8"))
      if (found !== undefined && found.host === entry.host && !alive(found.pid)) rmSync(join(directory, name), { force: true })
      else live++
    }
    if (live >= MAX_REGISTERED_ROOTS) throw new Error(`the registry of receipts roots is full (${MAX_REGISTERED_ROOTS} live entries)`)
    const temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify({ ...entry, root }))
    renameSync(temp, file)
  })
  if (result.kind === "failed") throw new Error(result.reason, { cause: result.cause })
  return root
}

/**
 * The registered roots other than `anchor` that may hold reports, physical and without duplicates: those of a registrant
 * that is alive on this host, or on another host (where liveness is not known, so it counts). `unreadable` when the
 * registry (other than absent), an entry, the scan bound or the live count cannot be judged. Bounded; it deletes nothing.
 */
export function readRoots(anchor: string, clock: Pick<ReportClock, "host" | "alive">): { roots: string[]; unreadable: boolean } {
  const home = physicalRoot(anchor)
  const directory = rootsDirectory(home)
  let names: string[]
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".json"))
  } catch (error) {
    return { roots: [], unreadable: (error as NodeJS.ErrnoException).code !== "ENOENT" }
  }
  if (names.length > MAX_REGISTRY_SCAN) return { roots: [], unreadable: true }
  const roots = new Set<string>()
  let live = 0
  for (const name of names) {
    const read = readBoundedBytes(join(directory, name), MAX_ROOT_ENTRY_BYTES)
    if (read.kind === "absent") continue
    const entry = read.kind === "unreadable" ? undefined : parseRootEntry(read.bytes.toString("utf8"))
    if (entry === undefined) return { roots: [], unreadable: true }
    if (entry.host === clock.host && !clock.alive(entry.pid)) continue
    if (++live > MAX_REGISTERED_ROOTS) return { roots: [], unreadable: true }
    const root = physicalRoot(entry.root)
    if (root !== home) roots.add(root)
  }
  return { roots: [...roots].sort(), unreadable: false }
}

/** What {@link reportsBlockRemoval} needs. `lookup` is the caller's session lookup; it must answer `unknown` when it cannot tell. */
export type RemovalCheck = {
  /** The anchor: the root the environment names. Registered roots are read from under it. */
  root: string
  forms: readonly string[]
  lookup: (sessionID: string) => Promise<JobLookup>
  canonical: (path: string) => string
  now: () => number
  /** Take the leases and return them held: the check's last read and the caller's removal are then one step against report writers and registrations. */
  holdLease?: boolean
  lease?: Omit<LeaseOptions, "owner">
  host?: string
  alive?: (pid: number) => boolean
  /** Roots to judge besides the anchor and the registered ones (Delivery's own reports root and its configured receipts root, which may be undiscoverable). */
  extraRoots?: readonly string[]
  /** This reader's server instance: its own reports count as live and its sessions are looked up. Default none. */
  instance?: string
  /** Read synchronously right before the last read, after every await: a reason holds the removal. */
  settled?: () => string | undefined
}

type RootReports = { reports: Array<StoredReport & { root: string }>; refusal?: string }

const NOT_WRITABLE = "the running-work store is not writable, so running work cannot be ruled out"
const UNREADABLE = "the running-work reports cannot be read, so running work cannot be ruled out"
const NO_REGISTRY = "the registry of receipts roots cannot be read, so running work cannot be ruled out"

/** Every report of `roots`, each tagged with its root; a root that cannot be written or read refuses. */
function readEvery(roots: readonly string[]): RootReports {
  const reports: RootReports["reports"] = []
  for (const root of roots) {
    if (!reportsWritable(root)) return { reports, refusal: NOT_WRITABLE }
    const read = readReports(root)
    if (read.unreadable) return { reports, refusal: UNREADABLE }
    for (const report of read.reports) reports.push({ ...report, root })
  }
  return { reports }
}

/**
 * Whether the running reports keep a worktree, for a remover that is not delivery. No report of this
 * caller exists, so every live report is another server's: it is judged by its pid on this host and by
 * expiry on another, and a session the host does not have cannot be placed, so its job holds. The reports of the anchor and
 * of every registered root are read, the sessions they name looked up and, with `holdLease`, the registry's lease and then
 * each root's (in path order) taken before the last read, with the lookups made again for reports that changed or
 * appeared since, so nothing awaited sits between the last read and the decision. A `free` result carries the leases:
 * the caller releases them when its removal ends. Any store or registry that cannot be read, written or leased holds.
 */
export async function reportsBlockRemoval(check: RemovalCheck): Promise<{ kind: "free"; lease?: HeldLease } | { kind: "blocked"; reason: string }> {
  const blocked = (reason: string) => ({ kind: "blocked" as const, reason })
  const anchor = physicalRoot(check.root)
  const clock = (): ReportClock => ({ now: check.now(), host: check.host ?? hostname(), instance: check.instance ?? "", alive: check.alive ?? processAlive })
  /** The roots to judge now, in lease order. */
  const rootsNow = (): { roots: string[] } | { refusal: string } => {
    const registered = readRoots(anchor, clock())
    return registered.unreadable ? { refusal: NO_REGISTRY } : { roots: [...new Set([anchor, ...registered.roots, ...(check.extraRoots ?? []).map(physicalRoot)])].sort() }
  }
  const key = (report: StoredReport & { root: string }) => `${report.root}\0${report.sessionID}\0${report.instance}`
  const first = rootsNow()
  if ("refusal" in first) return blocked(first.refusal)
  const early = readEvery(first.roots)
  if (early.refusal !== undefined) return blocked(early.refusal)
  const seen = new Map(early.reports.map((report) => [key(report), reportVersion(report)]))
  const cache = new Map<string, JobLookup>()
  const lookUp = async (reports: readonly StoredReport[]) => {
    await Promise.all(neededLookups(reports, check.forms, clock()).map(async (id) => void cache.set(id, await check.lookup(id))))
  }
  await lookUp(early.reports)
  const held: HeldLease[] = []
  const releaseAll = async () => {
    for (const lease of held.splice(0).reverse()) await lease.release()
  }
  const take = async (path: string): Promise<string | undefined> => {
    try {
      mkdirSync(resolve(path, ".."), { recursive: true })
      const taken = await holdLease(path, { owner: "running-report check", ...check.lease })
      if (taken.kind !== "held") return `the running-work store lease could not be taken (${taken.reason}), so running work cannot be ruled out`
      held.push(taken)
      return undefined
    } catch (error) {
      return `the running-work store lease could not be taken (${error instanceof Error ? error.message : String(error)}), so running work cannot be ruled out`
    }
  }
  try {
    let roots = first.roots
    if (check.holdLease === true) {
      // The registry's lease first: no root is registered from here to the end of the removal. Then the roots it names, in path order.
      const why = await take(rootsLeaseFile(anchor))
      if (why !== undefined) return blocked(why)
      const locked = rootsNow()
      if ("refusal" in locked) {
        await releaseAll()
        return blocked(locked.refusal)
      }
      roots = locked.roots
      for (const root of roots) {
        const failed = await take(runningLeaseFile(root))
        if (failed !== undefined) {
          await releaseAll()
          return blocked(failed)
        }
      }
      const peek = readEvery(roots)
      if (peek.refusal === undefined) await lookUp(peek.reports.filter((report) => seen.get(key(report)) !== reportVersion(report)))
    }
    const unsettled = check.settled?.()
    const last = readEvery(roots)
    const reason = unsettled ?? last.refusal ?? reportBlock(last.reports, check.forms, (id) => cache.get(id), clock(), check.canonical)
    if (reason === undefined) return held.length === 0 ? { kind: "free" } : { kind: "free", lease: { kind: "held", release: releaseAll } }
    await releaseAll()
    return blocked(reason)
  } catch (error) {
    await releaseAll()
    throw error
  }
}
