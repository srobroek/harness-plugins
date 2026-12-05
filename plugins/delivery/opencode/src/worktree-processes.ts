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
 * - Linux reads `/proc/<pid>/cwd` and `/proc/<pid>/fd/*`; when the cwd link is ENOENT (the main thread exited, worker
 *   threads may live on) it reads every `/proc/<pid>/task/<tid>` instead. An unreadable process is identified by the
 *   `Uid:` line of its `status` (never by the owner of `/proc/<pid>`, which is root for a non-dumpable process of
 *   this user): it is skipped only when that names another user, or when it is confirmed gone (ENOENT/ESRCH).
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
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { sep } from "node:path"

export type WorktreeUser = { pid: number; how: string; path: string }
export type ProbeResult =
  | { state: "clear" }
  | { state: "busy"; users: WorktreeUser[] }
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
  readlink: (path: string) => string
  /** The text of a file (`/proc/<pid>/status`). */
  readFile: (path: string) => string
}
const realFs: Fs = {
  readdir: (path) => readdirSync(path),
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
  | { kind: "nocwd" }

/**
 * One task (or the main thread) at `base`: its cwd, then its descriptors. `nocwd` means the cwd link is gone
 * (ENOENT), which Linux also returns after the main thread exited while other threads live on.
 */
function lookAt(base: string, pid: number, roots: readonly string[], myUid: number | undefined, fs: Fs, mainThread: boolean): Looked {
  // After an unexpected error: skip only when the process is confirmed gone or positively another user's.
  const unreadable = (what: string, error: unknown): Looked => {
    if (vanished(error)) return { kind: "skip" }
    const owner = ownerOf(base, pid, myUid, fs)
    if (owner === "other" || owner === "gone") return { kind: "skip" }
    if (owner === "mine") return { kind: "unknown", reason: `${what} of pid ${pid} is unreadable (${errorCode(error) ?? "error"})` }
    return { kind: "unknown", reason: owner.unknown }
  }
  let cwd: string
  try {
    cwd = fs.readlink(`${base}/cwd`).replace(DELETED, "")
  } catch (error) {
    if (mainThread && errorCode(error) === "ENOENT") return { kind: "nocwd" }
    return unreadable(`${base}/cwd`, error)
  }
  if (insideAny(cwd, roots)) return { kind: "found", how: "cwd", path: cwd }
  let fds: string[]
  try {
    fds = fs.readdir(`${base}/fd`)
  } catch (error) {
    return unreadable(`${base}/fd`, error)
  }
  for (const fd of fds) {
    let target: string
    try {
      target = fs.readlink(`${base}/fd/${fd}`).replace(DELETED, "")
    } catch (error) {
      if (vanished(error)) continue // that descriptor closed meanwhile
      return unreadable(`${base}/fd/${fd}`, error)
    }
    if (insideAny(target, roots)) return { kind: "found", how: `fd ${fd}`, path: target }
  }
  return { kind: "clear" }
}

/** Scans a procfs for users of `roots`. Synchronous and cheap. Exported with an injectable fs for tests. */
export function scanProc(roots: readonly string[], self: number, myUid: number | undefined, fs: Fs = realFs, procRoot = "/proc"): ProbeResult {
  let pids: string[]
  try {
    pids = fs.readdir(procRoot).filter((name) => /^\d+$/.test(name))
  } catch (error) {
    return { state: "unknown", reason: `${procRoot} is unreadable (${(error as Error).message})` }
  }
  const users: WorktreeUser[] = []
  for (const name of pids) {
    const pid = Number(name)
    if (pid === self) continue
    const base = `${procRoot}/${name}`
    let looked = lookAt(base, pid, roots, myUid, fs, true)
    if (looked.kind === "nocwd") {
      // The main thread may have exited while worker threads still hold the cwd or files: look at every task.
      let tasks: string[] = []
      looked = { kind: "clear" }
      try {
        tasks = fs.readdir(`${base}/task`)
      } catch (error) {
        if (vanished(error)) continue // the whole process is gone
        looked = { kind: "unknown", reason: `${base}/task of pid ${pid} is unreadable (${errorCode(error) ?? "error"})` }
      }
      for (const task of tasks) {
        const one = lookAt(`${base}/task/${task}`, pid, roots, myUid, fs, false)
        if (one.kind === "unknown" || one.kind === "found") {
          looked = one
          break
        }
      }
    }
    if (looked.kind === "unknown") return { state: "unknown", reason: looked.reason }
    if (looked.kind === "found") users.push({ pid, how: looked.how, path: looked.path })
  }
  return users.length === 0 ? { state: "clear" } : { state: "busy", users }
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
