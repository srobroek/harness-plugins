/**
 * Which processes still use a worktree, asked right before it is removed.
 *
 * OpenCode stops a shell by signalling its process group, so a descendant that detaches (setsid,
 * nohup, a daemon) outlives the job, and the running reports forget the job after a grace window.
 * This is the independent check: a process whose working directory is inside the worktree, or that
 * holds a file open there, blocks the removal. It fails closed: a probe that cannot answer is
 * "unknown", and the caller defers.
 *
 * Limits (also in the plugin's docs):
 * - Linux reads `/proc/<pid>/cwd` and `/proc/<pid>/fd/*`; it probes every task `/proc/<pid>/task/<tid>` (a worker
 *   thread can unshare its cwd or fd table, or outlive the leader), asynchronously, within 200k entries and 20 s (past that: "unknown"). An unreadable process is identified by the
 *   `Uid:` line of its `status` (never by the owner of `/proc/<pid>`, which is root for a non-dumpable process of
 *   this user): it is skipped only when that names another user, or when it is confirmed gone (ENOENT/ESRCH).
 *   A process of this user whose `status` is readable but whose cwd or fd entries return EACCES (a denied `task` listing is "unknown") is non-dumpable
 *   (ssh-agent and gpg-agent set PR_SET_DUMPABLE 0): it cannot be inspected, is skipped, and is listed in `uninspected`
 *   (cleanup notes it). So a non-dumpable process that uses the worktree cannot be seen.
 *   Any other error on a process of this user, or on one that cannot be identified, makes the answer "unknown".
 *   No `/proc` is "unknown".
 * - macOS runs `lsof` twice: every process's cwd, and `+D <worktree>` with `-x f` (so nested mounts are walked) for open files. `lsof` shows only
 *   processes the user may inspect, so another user's processes are invisible. A missing or timed-out
 *   `lsof`, or any stderr diagnostic (an unreadable directory, whatever the exit status), is "unknown".
 * - Any other platform is "unknown".
 * - A process that has no file open and a cwd elsewhere (it will open one later, or holds only a path in memory)
 *   cannot be seen. The check is a snapshot, not a lock.
 */

import { execFile } from "node:child_process"
import { opendirSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { sep } from "node:path"
import { performance } from "node:perf_hooks"

export type WorktreeUser = { pid: number; how: string; path: string }
export type ProbeResult =
  /** `uninspected`: pids of this user's processes that exist but cannot be inspected (non-dumpable, EACCES). */
  | { state: "clear"; uninspected?: number[] }
  | { state: "busy"; users: WorktreeUser[]; uninspected?: number[] }
  | { state: "unknown"; reason: string }
export type ProcessProbe = (roots: readonly string[]) => Promise<ProbeResult>

/** Whether `path` is `root` or inside it. Pure. */
export function insideAny(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))
}

/** Parses `lsof -F pfn` output (p<pid>, f<fd>, n<name> lines) into the users inside `roots`. Pure. */
export function parseLsof(output: string, roots: readonly string[], self: number): WorktreeUser[] {
  const users: WorktreeUser[] = []
  let pid = 0
  let fd = ""
  for (const line of output.split("\n")) {
    const tag = line[0]
    const value = line.slice(1)
    if (tag === "p") pid = Number(value)
    else if (tag === "f") fd = value
    else if (tag === "n" && pid !== self && pid > 0 && insideAny(value, roots)) users.push({ pid, how: fd === "cwd" ? "cwd" : `fd ${fd}`, path: value })
  }
  return users
}

const DELETED = / \(deleted\)$/

type Fs = {
  readdir: (path: string) => string[]
  /** Entry names of a directory, read lazily (so a huge `/proc/<pid>/fd` is not listed in full). Defaults to `readdir`. */
  entries?: (path: string) => Iterator<string>
  readlink: (path: string) => string
  /** The text of a file (`/proc/<pid>/status`). */
  readFile: (path: string) => string
}
const realFs: Fs = {
  readdir: (path) => readdirSync(path),
  entries: function* (path) {
    const dir = opendirSync(path)
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) yield entry.name
    } finally {
      dir.closeSync()
    }
  },
  readlink: (path) => readlinkSync(path),
  readFile: (path) => readFileSync(path, "utf8"),
}

/** The real and effective uid of a `/proc/<pid>/status` text, or undefined when it has no usable `Uid:` line. Pure. */
export function statusUids(status: string): { real: number; effective: number } | undefined {
  const match = /^Uid:\s+(\d+)\s+(\d+)/m.exec(status)
  return match ? { real: Number(match[1]), effective: Number(match[2]) } : undefined
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code
const vanished = (error: unknown) => errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH"

type Owner = "mine" | "other" | "gone" | { unknown: string }

/**
 * Whose process `/proc/<pid>` is. The directory's owner is not evidence: a non-dumpable process of this user
 * has a root-owned `/proc/<pid>` (proc_pid(5)). Only the `Uid:` line of `status` counts, and only a line that
 * names another user for both the real and the effective uid is "other".
 */
function ownerOf(base: string, pid: number, myUid: number | undefined, fs: Fs): Owner {
  if (myUid === undefined) return { unknown: `pid ${pid} cannot be identified (no uid for this process)` }
  let text: string
  try {
    text = fs.readFile(`${base}/status`)
  } catch (error) {
    if (vanished(error)) return "gone"
    return { unknown: `${base}/status of pid ${pid} cannot be read (${errorCode(error) ?? "error"})` }
  }
  const uids = statusUids(text)
  if (uids === undefined) return { unknown: `${base}/status of pid ${pid} names no uid` }
  return uids.real !== myUid && uids.effective !== myUid ? "other" : "mine"
}

type Looked =
  | { kind: "skip" }
  | { kind: "clear" }
  | { kind: "found"; how: string; path: string }
  | { kind: "unknown"; reason: string }
  | { kind: "uninspectable" }

class BudgetError extends Error {}

/** Counts every entry the scan reads and throws BudgetError past the entry or wall-time budget. */
class Meter {
  entries = 0
  sinceYield = 0
  private readonly started: number
  constructor(private readonly limits: { maxEntries: number; maxMs: number; now: () => number; yieldNow: () => Promise<void>; yieldEvery: number }) {
    this.started = limits.now()
  }
  /** Throws BudgetError once the wall-time deadline has passed. Called after every I/O step. */
  check(): void {
    if (this.limits.now() - this.started > this.limits.maxMs) throw new BudgetError(`more than ${this.limits.maxMs} ms spent`)
  }
  /** Lets the host event loop run once `yieldEvery` entries were read since the last yield. */
  async pace(): Promise<void> {
    if (this.sinceYield < this.limits.yieldEvery) return
    this.sinceYield = 0
    await this.limits.yieldNow()
    this.check()
  }
  count(n: number): void {
    const used = Math.max(1, n)
    this.entries += used
    this.sinceYield += used
    if (this.entries > this.limits.maxEntries) throw new BudgetError(`more than ${this.limits.maxEntries} /proc entries read`)
    this.check()
  }
}

/**
 * One task at `base` (`/proc/<pid>/task/<tid>`): its cwd, then its descriptors. The leader is just one task, and a
 * thread may have unshared its cwd or fd table.
 */
async function lookAt(base: string, pid: number, roots: readonly string[], myUid: number | undefined, fs: Fs, meter: Meter): Promise<Looked> {
  // After an unexpected error: skip only when the process is confirmed gone or positively another user's.
  const unreadable = (what: string, error: unknown): Looked => {
    if (vanished(error)) return { kind: "skip" }
    meter.count(1)
    const owner = ownerOf(base, pid, myUid, fs)
    if (owner === "other" || owner === "gone") return { kind: "skip" }
    // A process of this user whose status is readable but whose cwd or fds are denied is non-dumpable (ssh-agent,
    // gpg-agent): it exists and cannot be inspected, which a user-level probe cannot change. Reported, not blocking.
    if (owner === "mine" && errorCode(error) === "EACCES") return { kind: "uninspectable" }
    if (owner === "mine") return { kind: "unknown", reason: `${what} of pid ${pid} is unreadable (${errorCode(error) ?? "error"})` }
    return { kind: "unknown", reason: owner.unknown }
  }
  let cwd: string
  meter.count(1)
  try {
    cwd = fs.readlink(`${base}/cwd`).replace(DELETED, "")
  } catch (error) {
    return unreadable(`${base}/cwd`, error)
  }
  meter.check()
  if (insideAny(cwd, roots)) return { kind: "found", how: "cwd", path: cwd }
  let fds: Iterator<string>
  try {
    fds = fs.entries ? fs.entries(`${base}/fd`) : fs.readdir(`${base}/fd`)[Symbol.iterator]()
  } catch (error) {
    return unreadable(`${base}/fd`, error)
  }
  meter.check()
  // Charged and paced per entry: the listing is read lazily, so a huge table stops at the cap and yields mid-way.
  // Every exit (a match, an error, a budget stop) closes the listing: `return()` runs the generator's `finally`.
  try {
    for (;;) {
      let next: IteratorResult<string>
      try {
        next = fds.next()
      } catch (error) {
        return unreadable(`${base}/fd`, error)
      }
      if (next.done) break
      const fd = next.value
      meter.count(1)
      await meter.pace()
      let target: string
      try {
        target = fs.readlink(`${base}/fd/${fd}`).replace(DELETED, "")
      } catch (error) {
        if (vanished(error)) continue // that descriptor closed meanwhile
        return unreadable(`${base}/fd/${fd}`, error)
      }
      meter.check()
      if (insideAny(target, roots)) return { kind: "found", how: `fd ${fd}`, path: target }
    }
  } finally {
    fds.return?.()
  }
  return { kind: "clear" }
}

export type ScanBudget = {
  maxEntries?: number
  maxMs?: number
  /** A monotonic clock in ms (default `performance.now`). */
  now?: () => number
  /** Lets the host event loop run; called regularly during the scan, also inside one process's fd loop. */
  yieldNow?: () => Promise<void>
  /** Entries read between two yields. */
  yieldEvery?: number
}

const SCAN_MAX_ENTRIES = 200_000
const SCAN_MAX_MS = 20_000
const YIELD_EVERY = 500
const yieldToHost = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * Scans a procfs for users of `roots`. Every task of every process is probed (cwd and fd), the leader being one task:
 * a worker thread can unshare its cwd or fd table, so the leader alone does not speak for the process. Tasks that share
 * a table are rescanned (procfs does not say which do); the budget bounds that. The scan yields to the event loop
 * regularly and answers "unknown" past its entry or wall-time budget. Exported with an injectable fs for tests.
 */
export async function scanProc(roots: readonly string[], self: number, myUid: number | undefined, fs: Fs = realFs, procRoot = "/proc", budget: ScanBudget = {}): Promise<ProbeResult> {
  const meter = new Meter({
    maxEntries: budget.maxEntries ?? SCAN_MAX_ENTRIES,
    maxMs: budget.maxMs ?? SCAN_MAX_MS,
    now: budget.now ?? (() => performance.now()),
    yieldNow: budget.yieldNow ?? yieldToHost,
    yieldEvery: budget.yieldEvery ?? YIELD_EVERY,
  })
  const users: WorktreeUser[] = []
  const uninspected: number[] = []
  try {
    let pids: string[]
    try {
      pids = fs.readdir(procRoot).filter((name) => /^\d+$/.test(name))
    } catch (error) {
      return { state: "unknown", reason: `${procRoot} is unreadable (${(error as Error).message})` }
    }
    meter.count(pids.length)
    for (const name of pids) {
      const pid = Number(name)
      if (pid === self) continue
      const base = `${procRoot}/${name}`
      let tasks: string[]
      try {
        tasks = fs.readdir(`${base}/task`)
      } catch (error) {
        if (vanished(error)) continue // the whole process is gone
        meter.count(1)
        const owner = ownerOf(base, pid, myUid, fs)
        if (owner === "other" || owner === "gone") continue
        // A denied task listing means no thread was inspected: unknown, unlike a denied cwd or fd (non-dumpable).
        return { state: "unknown", reason: owner === "mine" ? `${base}/task of pid ${pid} is unreadable (${errorCode(error) ?? "error"})` : owner.unknown }
      }
      meter.count(tasks.length)
      let hidden = false
      let found = false
      for (const task of tasks) {
        await meter.pace()
        const looked = await lookAt(`${base}/task/${task}`, pid, roots, myUid, fs, meter)
        if (looked.kind === "unknown") return { state: "unknown", reason: looked.reason }
        if (looked.kind === "uninspectable") {
          hidden = true
          continue
        }
        if (looked.kind === "found") {
          users.push({ pid, how: looked.how, path: looked.path })
          found = true
          break
        }
      }
      if (hidden && !found) uninspected.push(pid)
    }
  } catch (error) {
    if (error instanceof BudgetError) return { state: "unknown", reason: `the ${procRoot} scan exceeded its budget (${error.message}) and may be incomplete` }
    throw error
  }
  try {
    meter.check() // the last step may have crossed the deadline
  } catch (error) {
    if (error instanceof BudgetError) return { state: "unknown", reason: `the ${procRoot} scan exceeded its budget (${error.message}) and may be incomplete` }
    throw error
  }
  const hiddenPids = uninspected.length === 0 ? {} : { uninspected }
  return users.length === 0 ? { state: "clear", ...hiddenPids } : { state: "busy", users, ...hiddenPids }
}

const LSOF_MS = 20_000

export type LsofRun = (args: string[]) => Promise<{ ok: true; out: string } | { ok: false; reason: string }>

/** Runs lsof and judges its exit status and stderr. Exported for tests. */
export function runLsof(args: string[], exec: typeof execFile = execFile): ReturnType<LsofRun> {
  return new Promise((resolve) => {
    exec("lsof", args, { timeout: LSOF_MS, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      const diagnostics = String(stderr ?? "").trim()
      // Warnings are kept (no `-w`): Apple lsof exits 1 when a `+D` directory is unreadable, and says so on stderr.
      // Exit 1 with nothing on stderr is a genuine "no match".
      if (diagnostics !== "") return resolve({ ok: false, reason: `lsof ${args.join(" ")} gave diagnostics, so its scan may be incomplete (${diagnostics.split("\n")[0]?.slice(0, 200)})` })
      if (error === null) return resolve({ ok: true, out: stdout })
      if ((error as { code?: unknown }).code === 1) return resolve({ ok: true, out: stdout })
      resolve({ ok: false, reason: `lsof ${args.join(" ")} failed (${error.message.split("\n")[0]})` })
    })
  })
}

function physical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export async function scanLsof(roots: readonly string[], self: number, lsof: LsofRun = runLsof): Promise<ProbeResult> {
  const users: WorktreeUser[] = []
  const cwds = await lsof(["-n", "-a", "-d", "cwd", "-F", "pfn"])
  if (!cwds.ok) return { state: "unknown", reason: cwds.reason }
  users.push(...parseLsof(cwds.out, roots, self))
  // Open files under the worktree. Apple lsof's `+D` silently skips nested file system mounts unless it gets
  // `-x f` (verified on macOS 26 with a disk image mounted inside the walked directory). `+D` walks the tree, so it is the slow call: walk each physical root once
  // (the spellings /var and /private/var are one directory) and match the output against every spelling.
  const walked = [...new Set(roots.map(physical))]
  const files = await lsof(["-n", "-F", "pfn", "-x", "f", ...walked.flatMap((root) => ["+D", root])])
  if (!files.ok) return { state: "unknown", reason: files.reason }
  users.push(...parseLsof(files.out, roots, self))
  return users.length === 0 ? { state: "clear" } : { state: "busy", users }
}

/** The real probe. */
export const probeWorktreeProcesses: ProcessProbe = async (roots) => {
  const self = process.pid
  if (process.platform === "linux") return scanProc(roots, self, process.getuid?.())
  if (process.platform === "darwin") return scanLsof(roots, self)
  return { state: "unknown", reason: `no process probe for ${process.platform}` }
}

/** The note for a cleanup that went ahead although some processes could not be inspected, or undefined. Pure. */
export function uninspectedNoteOf(result: ProbeResult): string | undefined {
  if (result.state === "unknown" || result.uninspected === undefined || result.uninspected.length === 0) return undefined
  const shown = result.uninspected.slice(0, 10).join(", ")
  const more = result.uninspected.length > 10 ? `, and ${result.uninspected.length - 10} more` : ""
  return `${result.uninspected.length} process(es) of this user could not be inspected (non-dumpable, such as ssh-agent or gpg-agent; pid ${shown}${more}), so one of them may still use the worktree`
}

/** The refusal text for a probe result, or undefined when the removal may go on. Pure. */
export function probeRefusal(result: ProbeResult): { observed: string; expected: string } | undefined {
  if (result.state === "clear") return undefined
  if (result.state === "unknown")
    return { observed: `process probe unavailable: ${result.reason}`, expected: "no process using the worktree, which could not be checked; deferred, nothing was removed" }
  const shown = result.users.slice(0, 5).map((user) => `pid ${user.pid} (${user.how}: ${user.path})`)
  const more = result.users.length > 5 ? `, and ${result.users.length - 5} more` : ""
  return {
    observed: `a process still uses the worktree: ${shown.join(", ")}${more}`,
    expected: "no process with its cwd in, or a file open in, the worktree (a detached descendant may have outlived its job); nothing was removed",
  }
}
