import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { insideAny, parseLsof, probeRefusal, runLsof, scanLsof, scanProc, statusUids } from "./worktree-processes.ts"

const enoent = () => Object.assign(new Error("gone"), { code: "ENOENT" })
const eacces = () => Object.assign(new Error("denied"), { code: "EACCES" })

function fakeFs(procs: Record<string, { cwd?: string | Error; fds?: Record<string, string>; uid?: number }>) {
  return {
    readdir: (path: string) => {
      if (path === "/proc") return Object.keys(procs)
      const match = /^\/proc\/(\d+)\/fd$/.exec(path)
      if (match && procs[match[1] as string]?.fds) return Object.keys(procs[match[1] as string]?.fds ?? {})
      throw enoent()
    },
    readlink: (path: string) => {
      const match = /^\/proc\/(\d+)\/(cwd|fd\/(\d+))$/.exec(path)
      const proc = match ? procs[match[1] as string] : undefined
      if (!match || proc === undefined) throw enoent()
      const value = match[2] === "cwd" ? proc.cwd : proc.fds?.[match[3] as string]
      if (value === undefined) throw enoent()
      if (value instanceof Error) throw value
      return value
    },
    readFile: (path: string) => {
      const proc = procs[path.split("/")[2] as string]
      if (!path.endsWith("/status") || proc === undefined) throw enoent()
      return `Name:\tx\nUid:\t${proc.uid ?? 0}\t${proc.uid ?? 0}\t${proc.uid ?? 0}\t${proc.uid ?? 0}\n`
    },
  }
}

describe("worktree process probe", () => {
  test("insideAny matches the root and its children, not a sibling prefix", () => {
    expect(insideAny("/w/a", ["/w/a"])).toBe(true)
    expect(insideAny("/w/a/b", ["/w/a"])).toBe(true)
    expect(insideAny("/w/ab", ["/w/a"])).toBe(false)
  })

  test("scanProc finds a cwd, an open file, and ignores self and other cwds", () => {
    const fs = fakeFs({
      "1": { cwd: "/w/a/sub" },
      "2": { cwd: "/elsewhere", fds: { "3": "/w/a/file.log" } },
      "3": { cwd: "/elsewhere", fds: { "0": "/dev/null" } },
      "4": { cwd: "/w/a" },
    })
    const result = scanProc(["/w/a"], 4, 1000, fs)
    expect(result).toEqual({
      state: "busy",
      users: [
        { pid: 1, how: "cwd", path: "/w/a/sub" },
        { pid: 2, how: "fd 3", path: "/w/a/file.log" },
      ],
    })
  })

  test("scanProc is clear when nothing uses the roots, and skips exited processes", () => {
    expect(scanProc(["/w/a"], 99, 1000, fakeFs({ "1": { cwd: "/x" }, "2": {} }))).toEqual({ state: "clear" })
  })

  test("scanProc is unknown for an unreadable process of this user, and skips another user's", () => {
    const procs = { "1": { cwd: eacces(), uid: 1000 } }
    expect(scanProc(["/w/a"], 99, 1000, fakeFs(procs)).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, fakeFs({ "1": { cwd: eacces(), uid: 0 } }))).toEqual({ state: "clear" })
  })

  test("scanProc cwd: unknown on an unexpected readlink or stat error, skips a confirmed exit", () => {
    const eio = () => Object.assign(new Error("io"), { code: "EIO" })
    const base = fakeFs({ "1": { cwd: eacces() } })
    expect(scanProc(["/w/a"], 99, 1000, { ...base, readFile: () => { throw eio() } }).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, { ...base, readFile: () => { throw enoent() } })).toEqual({ state: "clear" })
    expect(scanProc(["/w/a"], 99, 1000, fakeFs({ "1": { cwd: eio(), uid: 1000 } })).state).toBe("unknown")
  })

  test("scanProc fd: unknown on EACCES or another error for this user's process, skips ENOENT and another user's", () => {
    const eio = () => Object.assign(new Error("io"), { code: "EIO" })
    const mk = (err: Error, uid: number) => {
      const fs = fakeFs({ "1": { cwd: "/elsewhere", fds: { "3": "/x" }, uid } })
      return {
        ...fs,
        readlink: (path: string) => {
          if (path.endsWith("/fd/3")) throw err
          return fs.readlink(path)
        },
      }
    }
    expect(scanProc(["/w/a"], 99, 1000, mk(eacces(), 1000)).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, mk(eio(), 1000)).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, mk(enoent(), 1000))).toEqual({ state: "clear" })
    expect(scanProc(["/w/a"], 99, 1000, mk(eacces(), 0))).toEqual({ state: "clear" })
  })

  test("statusUids reads the real and effective uid, and nothing else", () => {
    expect(statusUids("Name:\tx\nUid:\t1000\t0\t0\t0\n")).toEqual({ real: 1000, effective: 0 })
    expect(statusUids("Name:\tx\n")).toBeUndefined()
  })

  test("scanProc identifies a process by the Uid line of status, not the owner of /proc/<pid>", () => {
    // A non-dumpable process of this user: its cwd is EACCES and /proc/<pid> is root-owned (invisible to scanProc).
    const mk = (status: string | Error) => ({
      ...fakeFs({ "1": { cwd: eacces() } }),
      readFile: () => {
        if (status instanceof Error) throw status
        return status
      },
    })
    const eio = () => Object.assign(new Error("io"), { code: "EIO" })
    expect(scanProc(["/w/a"], 99, 1000, mk("Uid:\t1000\t1000\t1000\t1000\n")).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, mk("Uid:\t1000\t0\t0\t0\n")).state).toBe("unknown") // real uid is ours
    expect(scanProc(["/w/a"], 99, 1000, mk("Uid:\t0\t1000\t0\t0\n")).state).toBe("unknown") // effective uid is ours
    expect(scanProc(["/w/a"], 99, 1000, mk("Uid:\t0\t0\t0\t0\n"))).toEqual({ state: "clear" }) // positively another user
    expect(scanProc(["/w/a"], 99, 1000, mk("Name:\tx\n")).state).toBe("unknown") // no Uid line
    expect(scanProc(["/w/a"], 99, 1000, mk(eio())).state).toBe("unknown") // status unreadable
    expect(scanProc(["/w/a"], 99, 1000, mk(enoent()))).toEqual({ state: "clear" }) // exited meanwhile
    expect(scanProc(["/w/a"], 99, undefined, mk("Uid:\t0\t0\t0\t0\n")).state).toBe("unknown") // our own uid unknown
  })

  test("scanProc looks at every task when the main thread's cwd is ENOENT", () => {
    const eio = () => Object.assign(new Error("io"), { code: "EIO" })
    type Task = { cwd?: string | Error; fds?: Record<string, string> }
    const mk = (tasks: Record<string, Task> | Error) => {
      const fs = fakeFs({ "1": { cwd: enoent(), uid: 1000 } })
      const taskPath = (path: string) => /^\/proc\/1\/task\/(\d+)\/(cwd|fd(?:\/(\d+))?)$/.exec(path)
      return {
        ...fs,
        readdir: (path: string) => {
          if (path === "/proc/1/task") {
            if (tasks instanceof Error) throw tasks
            return Object.keys(tasks)
          }
          const match = taskPath(path)
          if (match && match[2] === "fd" && !(tasks instanceof Error)) return Object.keys(tasks[match[1] as string]?.fds ?? {})
          return fs.readdir(path)
        },
        readlink: (path: string) => {
          const match = taskPath(path)
          if (!match || tasks instanceof Error) return fs.readlink(path)
          const task = tasks[match[1] as string]
          const value = match[2] === "cwd" ? task?.cwd : task?.fds?.[match[3] as string]
          if (value === undefined) throw enoent()
          if (value instanceof Error) throw value
          return value
        },
      }
    }
    // A worker thread still holds the cwd, or a file, in the worktree.
    expect(scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: "/w/a/x" } }))).toEqual({ state: "busy", users: [{ pid: 1, how: "cwd", path: "/w/a/x" }] })
    expect(scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: "/e", fds: { "4": "/w/a/f" } } }))).toEqual({ state: "busy", users: [{ pid: 1, how: "fd 4", path: "/w/a/f" }] })
    expect(scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: "/e", fds: { "4": "/x" } } }))).toEqual({ state: "clear" })
    // A task that exited meanwhile is skipped; an unreadable task or task listing is unknown.
    expect(scanProc(["/w/a"], 99, 1000, mk({ "7": {}, "8": { cwd: "/w/a" } })).state).toBe("busy")
    expect(scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: eacces() } })).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, mk(eacces())).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, mk(eio())).state).toBe("unknown")
    // The task listing is gone as well: the process exited.
    expect(scanProc(["/w/a"], 99, 1000, mk(enoent()))).toEqual({ state: "clear" })
  })

  test("scanProc is unknown without a procfs", () => {
    const fs = { ...fakeFs({}), readdir: () => { throw enoent() } }
    expect(scanProc(["/w/a"], 99, 1000, fs).state).toBe("unknown")
  })

  test("parseLsof reads cwd and open-file records inside the roots", () => {
    const out = ["p10", "fcwd", "n/w/a/x", "p11", "fcwd", "n/other", "f5", "n/w/a/log", "p99", "fcwd", "n/w/a"].join("\n")
    expect(parseLsof(out, ["/w/a"], 99)).toEqual([
      { pid: 10, how: "cwd", path: "/w/a/x" },
      { pid: 11, how: "fd 5", path: "/w/a/log" },
    ])
  })

  test("probeRefusal: clear passes, busy and unknown refuse", () => {
    expect(probeRefusal({ state: "clear" })).toBeUndefined()
    expect(probeRefusal({ state: "busy", users: [{ pid: 7, how: "cwd", path: "/w/a" }] })?.observed).toContain("pid 7")
    expect(probeRefusal({ state: "unknown", reason: "x" })?.observed).toContain("unavailable")
  })

  const exec = (code: number | null, stdout: string, stderr: string) =>
    ((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, o: string, s: string) => void) =>
      cb(code === null ? null : Object.assign(new Error("exit"), { code }), stdout, stderr)) as never

  test("runLsof: exit 1 with empty stderr is a clean no-match; stderr diagnostics are unknown, even with empty stdout", async () => {
    expect(await runLsof([], exec(1, "", ""))).toEqual({ ok: true, out: "" })
    expect(await runLsof([], exec(null, "p1\n", ""))).toEqual({ ok: true, out: "p1\n" })
    expect((await runLsof(["+D", "/w"], exec(1, "", "lsof: WARNING: can't stat() dir /w/x\n"))).ok).toBe(false)
    expect((await runLsof([], exec(null, "", "lsof: WARNING: x"))).ok).toBe(false)
    expect((await runLsof([], exec(2, "", ""))).ok).toBe(false)
  })

  test("scanLsof walks each physical root once, without -w, and is unknown when a call reports diagnostics", async () => {
    const calls: string[][] = []
    const lsof = async (args: string[]) => {
      calls.push(args)
      return { ok: true as const, out: "" }
    }
    // /tmp and its realpath are one directory: one +D, though both spellings are matched.
    const real = realpathSync("/tmp")
    expect(await scanLsof(["/tmp", real], 99, lsof)).toEqual({ state: "clear" })
    expect(calls.every((args) => !args.includes("-w"))).toBe(true)
    expect(calls[1]?.filter((arg) => arg === "+D")).toHaveLength(1)
    // Apple lsof skips nested mounts under +D unless told to cross them.
    expect(calls[1]?.join(" ")).toContain("-x f +D")
    const bad = async (args: string[]) => (args.includes("+D") ? { ok: false as const, reason: "diag" } : { ok: true as const, out: "" })
    expect(await scanLsof(["/w/a"], 99, bad)).toEqual({ state: "unknown", reason: "diag" })
  })
})
