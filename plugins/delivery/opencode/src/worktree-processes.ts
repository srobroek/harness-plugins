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
 *   skipped (only that user's processes, which this user could not stop anyway); an unreadable process of
 *   this user makes the answer "unknown". No `/proc` is "unknown".
 * - macOS runs `lsof` twice: every process's cwd, and `+D <worktree>` for open files. `lsof` shows only
 *   processes the user may inspect, so another user's processes are invisible. A missing or timed-out
 *   `lsof` is "unknown".
 * - Any other platform is "unknown".
 * - A process that has no file open and a cwd elsewhere (it will open one later, or holds only a path in memory)
 *   cannot be seen. The check is a snapshot, not a lock.
 */

import { execFile } from "node:child_process"
import { readdirSync, readlinkSync, statSync } from "node:fs"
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
    const link = (path: string): string | "gone" | "denied" => {
      try {
        return fs.readlink(path).replace(DELETED, "")
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "ESRCH") return "gone"
        return "denied"
      }
    }
    const cwd = link(`${base}/cwd`)
    if (cwd === "gone") continue
    if (cwd === "denied") {
      let mine = false
      try {
        mine = myUid !== undefined && fs.uid(base) === myUid
      } catch {
        continue // exited between listing and stat
      }
      if (mine) return { state: "unknown", reason: `${base}/cwd of pid ${pid} is unreadable` }
      continue // another user's process
    }
    if (insideAny(cwd, roots)) {
      found("cwd", cwd)
      continue
    }
    let fds: string[]
    try {
      fds = fs.readdir(`${base}/fd`)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "ESRCH") continue
      return { state: "unknown", reason: `${base}/fd of pid ${pid} is unreadable (${code ?? "error"})` }
    }
    for (const fd of fds) {
      const target = link(`${base}/fd/${fd}`)
      if (target !== "gone" && target !== "denied" && insideAny(target, roots)) {
        found(`fd ${fd}`, target)
        break
      }
    }
  }
  return users.length === 0 ? { state: "clear" } : { state: "busy", users }
}

const LSOF_MS = 20_000

function lsof(args: string[]): Promise<{ ok: true; out: string } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    execFile("lsof", args, { timeout: LSOF_MS, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
      if (error === null) return resolve({ ok: true, out: stdout })
      // lsof exits 1 when nothing matched (and for some unreadable names) but still prints what it found.
      const code = (error as { code?: unknown }).code
      if (code === 1) return resolve({ ok: true, out: stdout })
      resolve({ ok: false, reason: `lsof ${args.join(" ")} failed (${error.message.split("\n")[0]})` })
    })
  })
}

async function scanLsof(roots: readonly string[], self: number): Promise<ProbeResult> {
  const users: WorktreeUser[] = []
  const cwds = await lsof(["-w", "-n", "-a", "-d", "cwd", "-F", "pfn"])
  if (!cwds.ok) return { state: "unknown", reason: cwds.reason }
  users.push(...parseLsof(cwds.out, roots, self))
  // Open files under the worktree. `+D` walks the tree, so it is the slow call; a timeout is "unknown".
  const files = await lsof(["-w", "-n", "-F", "pfn", ...roots.flatMap((root) => ["+D", root])])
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
