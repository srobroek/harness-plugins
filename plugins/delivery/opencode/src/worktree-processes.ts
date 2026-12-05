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
 * - Linux reads `/proc/<pid>/cwd` and `/proc/<pid>/fd/*`. A process of another user is unreadable and
 *   skipped (only that user's processes, which this user could not stop anyway), as is one confirmed gone
 *   (ENOENT/ESRCH); any other error on a process of this user, or on one that cannot be identified, makes
 *   the answer "unknown". No `/proc` is "unknown".
 * - macOS runs `lsof` twice: every process's cwd, and `+D <worktree>` for open files. `lsof` shows only
 *   processes the user may inspect, so another user's processes are invisible. A missing or timed-out
 *   `lsof`, or any stderr diagnostic (an unreadable directory, whatever the exit status), is "unknown".
 * - Any other platform is "unknown".
 * - A process that has no file open and a cwd elsewhere (it will open one later, or holds only a path in memory)
 *   cannot be seen. The check is a snapshot, not a lock.
 */

import { execFile } from "node:child_process"
import { readdirSync, readlinkSync, realpathSync, statSync } from "node:fs"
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
  uid: (path: string) => number
}
const realFs: Fs = {
  readdir: (path) => readdirSync(path),
  readlink: (path) => readlinkSync(path),
  uid: (path) => statSync(path).uid,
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
    const found = (how: string, path: string) => users.push({ pid, how, path })
    const code = (error: unknown) => (error as NodeJS.ErrnoException).code
    const vanished = (error: unknown) => code(error) === "ENOENT" || code(error) === "ESRCH"
    // After an unexpected error on this process: skip it only when it is confirmed gone or positively another user's.
    const unreadable = (what: string, error: unknown): "skip" | ProbeResult => {
      if (vanished(error)) return "skip"
      try {
        if (myUid !== undefined && fs.uid(base) !== myUid) return "skip" // another user's process
      } catch (statError) {
        if (vanished(statError)) return "skip" // exited between listing and stat
        return { state: "unknown", reason: `${base} of pid ${pid} cannot be identified (${code(statError) ?? "error"})` }
      }
      return { state: "unknown", reason: `${what} of pid ${pid} is unreadable (${code(error) ?? "error"})` }
    }
    let cwd: string
    try {
      cwd = fs.readlink(`${base}/cwd`).replace(DELETED, "")
    } catch (error) {
      const verdict = unreadable(`${base}/cwd`, error)
      if (verdict === "skip") continue
      return verdict
    }
    if (insideAny(cwd, roots)) {
      found("cwd", cwd)
      continue
    }
    let fds: string[]
    try {
      fds = fs.readdir(`${base}/fd`)
    } catch (error) {
      const verdict = unreadable(`${base}/fd`, error)
      if (verdict === "skip") continue
      return verdict
    }
    for (const fd of fds) {
      let target: string
      try {
        target = fs.readlink(`${base}/fd/${fd}`).replace(DELETED, "")
      } catch (error) {
        if (vanished(error)) continue // that descriptor closed meanwhile
        const verdict = unreadable(`${base}/fd/${fd}`, error)
        if (verdict === "skip") break // another user's process: nothing more to read
        return verdict
      }
      if (insideAny(target, roots)) {
        found(`fd ${fd}`, target)
        break
      }
    }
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
  // Open files under the worktree. `+D` walks the tree, so it is the slow call: walk each physical root once
  // (the spellings /var and /private/var are one directory) and match the output against every spelling.
  const walked = [...new Set(roots.map(physical))]
  const files = await lsof(["-n", "-F", "pfn", ...walked.flatMap((root) => ["+D", root])])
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
