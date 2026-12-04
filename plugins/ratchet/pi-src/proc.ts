/**
 * Who uses a directory, from `/proc` (Linux). A harness runs in its own process group, and the runner kills
 * that group. A descendant can leave the group (`setsid`, `nohup setsid`, a daemonizing build helper) and keep
 * reading or writing the run worktree while the next arm is checked out. Before any checkout, reset or
 * restore, the run worktree must have no process of the same user with its working directory or an open file
 * under it. Where `/proc` is missing only the process group is tracked; that limit is documented in the README.
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { resolve, sep } from "node:path"

const PROC = "/proc"

/** Whether this host exposes process information the way Linux does. */
export const procAvailable = (proc: string = PROC): boolean => existsSync(`${proc}/self/stat`) && existsSync(`${proc}/self/cwd`)

export type Holder = { pid: number; via: "cwd" | "fd"; path: string; comm?: string }

const numeric = (proc: string): number[] => {
  try {
    return readdirSync(proc)
      .filter((n) => /^\d+$/.test(n))
      .map(Number)
  } catch {
    return []
  }
}

const mine = (proc: string, pid: number): boolean => {
  try {
    return statSync(`${proc}/${pid}`).uid === process.getuid?.()
  } catch {
    return false
  }
}

/** `/proc/<pid>/stat` fields after the command: state, then ppid. */
function statOf(proc: string, pid: number): { state: string; ppid: number } | undefined {
  try {
    const stat = readFileSync(`${proc}/${pid}/stat`, "utf8")
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    return { state: rest[0] as string, ppid: Number(rest[1]) }
  } catch {
    return undefined
  }
}

/** A process that has exited but is not yet reaped holds nothing and is not a process any more for our purposes. */
export function pidGone(pid: number, proc: string = PROC): boolean {
  const st = statOf(proc, pid)
  return st === undefined || st.state === "Z" || st.state === "X"
}

/** `/proc/<pid>/stat` fields after the command: state, then ppid, then the process group. */
function groupOf(proc: string, pid: number): { state: string; pgrp: number } | undefined {
  try {
    const stat = readFileSync(`${proc}/${pid}/stat`, "utf8")
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    return { state: rest[0] as string, pgrp: Number(rest[2]) }
  } catch {
    return undefined
  }
}

/**
 * Members of process group `pgid` that are alive. A defunct member (state `Z`, exited and not yet reaped) is
 * not counted: it holds nothing, and `kill(-pgid, 0)` still succeeds for it. Undefined without `/proc`,
 * where liveness cannot be told apart from a defunct member.
 */
export function groupLiveMembers(pgid: number, proc: string = PROC): number[] | undefined {
  if (!procAvailable(proc)) return undefined
  const out: number[] = []
  for (const pid of numeric(proc)) {
    const g = groupOf(proc, pid)
    if (g !== undefined && g.pgrp === pgid && g.state !== "Z" && g.state !== "X") out.push(pid)
  }
  return out
}

/** The pid itself and every ancestor: the runner, pi and the shell that started them may sit anywhere. */
function selfAndAncestors(proc: string, pid: number = process.pid): Set<number> {
  const out = new Set<number>()
  for (let p = pid; p > 1 && !out.has(p); p = statOf(proc, p)?.ppid ?? 0) out.add(p)
  return out
}

const comm = (proc: string, pid: number): string | undefined => {
  try {
    return readFileSync(`${proc}/${pid}/comm`, "utf8").trim()
  } catch {
    return undefined
  }
}

const clean = (link: string): string => link.replace(/ \(deleted\)$/, "")

const canonicalRoot = (root: string): string => {
  try {
    return realpathSync(root)
  } catch {
    return resolve(root)
  }
}

const under = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

/**
 * Processes of this user, other than this process and its ancestors, whose working directory or an open
 * file is under `root`. Empty when `/proc` is unavailable (see `procAvailable`).
 */
export function worktreeHolders(root: string, proc: string = PROC): Holder[] {
  if (!procAvailable(proc)) return []
  const base = canonicalRoot(root)
  const skip = selfAndAncestors(proc)
  const found: Holder[] = []
  for (const pid of numeric(proc)) {
    if (skip.has(pid) || !mine(proc, pid) || pidGone(pid, proc)) continue
    let hit: Holder | undefined
    try {
      const cwd = clean(readlinkSync(`${proc}/${pid}/cwd`))
      if (under(base, cwd)) hit = { pid, via: "cwd", path: cwd }
    } catch {
      // Not readable, or gone.
    }
    if (!hit) {
      try {
        for (const fd of readdirSync(`${proc}/${pid}/fd`)) {
          try {
            const target = clean(readlinkSync(`${proc}/${pid}/fd/${fd}`))
            if (target.startsWith("/") && under(base, target)) {
              hit = { pid, via: "fd", path: target }
              break
            }
          } catch {
            // The descriptor closed meanwhile.
          }
        }
      } catch {
        // Not readable, or gone.
      }
    }
    if (hit) found.push({ ...hit, comm: comm(proc, pid) })
  }
  return found
}

/** The refusal text for `holders`, or undefined when none remain. */
export function idleRefusal(root: string, holders: readonly Holder[]): string | undefined {
  if (holders.length === 0) return undefined
  const list = holders.map((h) => `${h.pid}${h.comm ? ` (${h.comm})` : ""} ${h.via === "cwd" ? "has its working directory in" : "has open"} ${h.path}`).join("; ")
  return `refusing to change the run worktree ${root}: ${holders.length} process${holders.length === 1 ? "" : "es"} still use it (${list}). Stop ${holders.length === 1 ? "it" : "them"}, then retry.`
}

/** Throw when a process still uses `root`. A no-op without `/proc`. */
export function assertWorktreeIdle(root: string, proc: string = PROC): void {
  const why = idleRefusal(root, worktreeHolders(root, proc))
  if (why) throw new Error(why)
}

/** Wait up to `ms` for the processes that use `root` to end by themselves, then refuse. A no-op without `/proc`. */
export async function waitWorktreeIdle(root: string, ms: number, proc: string = PROC): Promise<void> {
  for (let waited = 0; ; waited += 50) {
    const holders = worktreeHolders(root, proc)
    if (holders.length === 0) return
    if (waited >= ms) throw new Error(idleRefusal(root, holders))
    await new Promise((r) => setTimeout(r, 50))
  }
}

/**
 * Processes of this user whose environment holds `entry` (`NAME=value`). A harness and its descendants inherit
 * the environment the runner gave it, so `RATCHET_OUT=<attempt dir>` marks one execution, whatever group or
 * session its processes are in. Empty without `/proc`.
 */
export function pidsWithEnv(entry: string, proc: string = PROC): number[] {
  if (!procAvailable(proc)) return []
  const skip = selfAndAncestors(proc)
  const out: number[] = []
  for (const pid of numeric(proc)) {
    if (skip.has(pid) || !mine(proc, pid) || pidGone(pid, proc)) continue
    try {
      if (readFileSync(`${proc}/${pid}/environ`, "utf8").split("\0").includes(entry)) out.push(pid)
    } catch {
      // Not readable, or gone.
    }
  }
  return out
}
