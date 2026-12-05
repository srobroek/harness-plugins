import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { insideAny, parseLsof, probeRefusal, runLsof, scanLsof, scanProc, statusUids, uninspectedNoteOf } from "./worktree-processes.ts"

const enoent = () => Object.assign(new Error("gone"), { code: "ENOENT" })
const eacces = () => Object.assign(new Error("denied"), { code: "EACCES" })

type Procs = Record<string, { cwd?: string | Error; fds?: Record<string, string>; uid?: number }>

function fakeFs(procs: Procs) {
  const base = fakeFsBase(procs)
  // The leader is the only task: /proc/<pid>/task/<pid>/x is /proc/<pid>/x.
  const flat = (path: string) => path.replace(/^(\/proc\/\d+)\/task\/\d+\//, "$1/")
  return {
    readdir: (path: string) => {
      const match = /^\/proc\/(\d+)\/task$/.exec(path)
      if (match) {
        if (procs[match[1] as string] === undefined) throw enoent()
        return [match[1] as string]
      }
      return base.readdir(flat(path))
    },
    readlink: (path: string) => base.readlink(flat(path)),
    readFile: (path: string) => base.readFile(flat(path)),
  }
}

function fakeFsBase(procs: Procs) {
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

  test("scanProc finds a cwd, an open file, and ignores self and other cwds", async () => {
    const fs = fakeFs({
      "1": { cwd: "/w/a/sub" },
      "2": { cwd: "/elsewhere", fds: { "3": "/w/a/file.log" } },
      "3": { cwd: "/elsewhere", fds: { "0": "/dev/null" } },
      "4": { cwd: "/w/a" },
    })
    const result = await scanProc(["/w/a"], 4, 1000, fs)
    expect(result).toEqual({
      state: "busy",
      users: [
        { pid: 1, how: "cwd", path: "/w/a/sub" },
        { pid: 2, how: "fd 3", path: "/w/a/file.log" },
      ],
    })
  })

  test("scanProc is clear when nothing uses the roots, and skips exited processes", async () => {
    expect(await scanProc(["/w/a"], 99, 1000, fakeFs({ "1": { cwd: "/x" }, "2": {} }))).toEqual({ state: "clear" })
  })

  test("scanProc lists an EACCES process of this user (status readable) as uninspected, and skips another user's", async () => {
    const procs = { "1": { cwd: eacces(), uid: 1000 } }
    expect(await scanProc(["/w/a"], 99, 1000, fakeFs(procs))).toEqual({ state: "clear", uninspected: [1] })
    expect(await scanProc(["/w/a"], 99, 1000, fakeFs({ "1": { cwd: eacces(), uid: 0 } }))).toEqual({ state: "clear" })
  })

  test("scanProc cwd: unknown on an unexpected readlink or stat error, skips a confirmed exit", async () => {
    const eio = () => Object.assign(new Error("io"), { code: "EIO" })
    const base = fakeFs({ "1": { cwd: eacces() } })
    expect((await scanProc(["/w/a"], 99, 1000, { ...base, readFile: () => { throw eio() } })).state).toBe("unknown")
    expect(await scanProc(["/w/a"], 99, 1000, { ...base, readFile: () => { throw enoent() } })).toEqual({ state: "clear" })
    expect((await scanProc(["/w/a"], 99, 1000, fakeFs({ "1": { cwd: eio(), uid: 1000 } }))).state).toBe("unknown")
  })

  test("scanProc fd: EACCES is uninspected, another error for this user's process is unknown, ENOENT and another user's are skipped", async () => {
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
    expect(await scanProc(["/w/a"], 99, 1000, mk(eacces(), 1000))).toEqual({ state: "clear", uninspected: [1] })
    expect((await scanProc(["/w/a"], 99, 1000, mk(eio(), 1000))).state).toBe("unknown")
    expect(await scanProc(["/w/a"], 99, 1000, mk(enoent(), 1000))).toEqual({ state: "clear" })
    expect(await scanProc(["/w/a"], 99, 1000, mk(eacces(), 0))).toEqual({ state: "clear" })
  })

  test("uninspected processes do not hide a busy worktree, and are noted for a clear one", async () => {
    const fs = fakeFs({ "1": { cwd: eacces(), uid: 1000 }, "2": { cwd: "/w/a", uid: 1000 } })
    expect(await scanProc(["/w/a"], 99, 1000, fs)).toEqual({ state: "busy", users: [{ pid: 2, how: "cwd", path: "/w/a" }], uninspected: [1] })
    expect(uninspectedNoteOf({ state: "clear", uninspected: [1, 5] })).toContain("2 process(es)")
    expect(uninspectedNoteOf({ state: "clear" })).toBeUndefined()
    expect(uninspectedNoteOf({ state: "unknown", reason: "x" })).toBeUndefined()
  })

  test("statusUids reads the real and effective uid, and nothing else", () => {
    expect(statusUids("Name:\tx\nUid:\t1000\t0\t0\t0\n")).toEqual({ real: 1000, effective: 0 })
    expect(statusUids("Name:\tx\n")).toBeUndefined()
  })

  test("scanProc identifies a process by the Uid line of status, not the owner of /proc/<pid>", async () => {
    // A non-dumpable process of this user: its cwd is EACCES and /proc/<pid> is root-owned (invisible to scanProc).
    const mk = (status: string | Error) => ({
      ...fakeFs({ "1": { cwd: eacces() } }),
      readFile: () => {
        if (status instanceof Error) throw status
        return status
      },
    })
    const eio = () => Object.assign(new Error("io"), { code: "EIO" })
    expect(await scanProc(["/w/a"], 99, 1000, mk("Uid:\t1000\t1000\t1000\t1000\n"))).toEqual({ state: "clear", uninspected: [1] })
    expect(await scanProc(["/w/a"], 99, 1000, mk("Uid:\t1000\t0\t0\t0\n"))).toEqual({ state: "clear", uninspected: [1] }) // real uid is ours
    expect(await scanProc(["/w/a"], 99, 1000, mk("Uid:\t0\t1000\t0\t0\n"))).toEqual({ state: "clear", uninspected: [1] }) // effective uid is ours
    expect(await scanProc(["/w/a"], 99, 1000, mk("Uid:\t0\t0\t0\t0\n"))).toEqual({ state: "clear" }) // positively another user
    expect((await scanProc(["/w/a"], 99, 1000, mk("Name:\tx\n"))).state).toBe("unknown") // no Uid line
    expect((await scanProc(["/w/a"], 99, 1000, mk(eio()))).state).toBe("unknown") // status unreadable
    expect(await scanProc(["/w/a"], 99, 1000, mk(enoent()))).toEqual({ state: "clear" }) // exited meanwhile
    expect((await scanProc(["/w/a"], 99, undefined, mk("Uid:\t0\t0\t0\t0\n"))).state).toBe("unknown") // our own uid unknown
  })

  test("scanProc looks at every task when the main thread's cwd is ENOENT", async () => {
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
    expect(await scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: "/w/a/x" } }))).toEqual({ state: "busy", users: [{ pid: 1, how: "cwd", path: "/w/a/x" }] })
    expect(await scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: "/e", fds: { "4": "/w/a/f" } } }))).toEqual({ state: "busy", users: [{ pid: 1, how: "fd 4", path: "/w/a/f" }] })
    expect(await scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: "/e", fds: { "4": "/x" } } }))).toEqual({ state: "clear" })
    // A task that exited meanwhile is skipped; an unreadable task or task listing is unknown.
    expect((await scanProc(["/w/a"], 99, 1000, mk({ "7": {}, "8": { cwd: "/w/a" } }))).state).toBe("busy")
    expect(await scanProc(["/w/a"], 99, 1000, mk({ "7": { cwd: eacces() } }))).toEqual({ state: "clear", uninspected: [1] })
    expect((await scanProc(["/w/a"], 99, 1000, mk(eacces()))).state).toBe("unknown") // no thread could be inspected
    expect((await scanProc(["/w/a"], 99, 1000, mk(eio()))).state).toBe("unknown")
    // The task listing is gone as well: the process exited.
    expect(await scanProc(["/w/a"], 99, 1000, mk(enoent()))).toEqual({ state: "clear" })
  })

  test("scanProc blocks on a worker thread whose cwd is in the worktree while the leader looks clear", async () => {
    const fs = fakeFs({ "1": { cwd: "/elsewhere", fds: { "0": "/dev/null" }, uid: 1000 } })
    const withWorker = {
      ...fs,
      readdir: (path: string) => (path === "/proc/1/task" ? ["1", "2"] : path === "/proc/1/task/2/fd" ? ["0"] : fs.readdir(path)),
      readlink: (path: string) => (path === "/proc/1/task/2/cwd" ? "/w/a/x" : fs.readlink(path)),
    }
    expect(await scanProc(["/w/a"], 99, 1000, withWorker)).toEqual({ state: "busy", users: [{ pid: 1, how: "cwd", path: "/w/a/x" }] })
    const fdWorker = { ...withWorker, readlink: (path: string) => (path === "/proc/1/task/2/cwd" ? "/e" : path === "/proc/1/task/2/fd/0" ? "/w/a/f" : fs.readlink(path)) }
    expect(await scanProc(["/w/a"], 99, 1000, fdWorker)).toEqual({ state: "busy", users: [{ pid: 1, how: "fd 0", path: "/w/a/f" }] })
  })

  test("scanProc yields to the event loop while scanning", async () => {
    const procs: Record<string, { cwd: string }> = {}
    for (let i = 1; i <= 20; i++) procs[String(i)] = { cwd: "/e" }
    let yields = 0
    const result = await scanProc(["/w/a"], 99, 1000, fakeFs(procs), "/proc", { yieldEvery: 5, yieldNow: async () => void yields++ })
    expect(result).toEqual({ state: "clear" })
    expect(yields).toBeGreaterThan(0)
  })

  test("scanProc is unknown past its entry budget", async () => {
    const procs: Record<string, { cwd: string }> = {}
    for (let i = 1; i <= 50; i++) procs[String(i)] = { cwd: "/e" }
    const result = await scanProc(["/w/a"], 99, 1000, fakeFs(procs), "/proc", { maxEntries: 40 })
    expect(result.state).toBe("unknown")
    expect(await scanProc(["/w/a"], 99, 1000, fakeFs(procs), "/proc", { maxEntries: 10_000 })).toEqual({ state: "clear" })
  })

  test("scanProc is unknown past its wall-time budget", async () => {
    const procs: Record<string, { cwd: string }> = {}
    for (let i = 1; i <= 10; i++) procs[String(i)] = { cwd: "/e" }
    let clock = 0
    const now = () => (clock += 1000)
    const result = await scanProc(["/w/a"], 99, 1000, fakeFs(procs), "/proc", { maxMs: 5000, now })
    expect(result.state).toBe("unknown")
    expect(result.state === "unknown" && result.reason).toContain("budget")
  })

  test("scanProc is unknown when the last lookup crosses the deadline", async () => {
    let clock = 0
    const fs = fakeFs({ "1": { cwd: "/e", fds: { "0": "/x" }, uid: 1000 } })
    const slow = { ...fs, readlink: (path: string) => { const v = fs.readlink(path); if (path.endsWith("/fd/0")) clock = 100; return v } }
    const result = await scanProc(["/w/a"], 99, 1000, slow, "/proc", { maxMs: 50, now: () => clock })
    expect(result.state).toBe("unknown")
    expect(await scanProc(["/w/a"], 99, 1000, fs, "/proc", { maxMs: 50, now: () => clock })).toEqual({ state: "clear" })
  })

  test("scanProc charges and yields per fd entry within one task, and respects the entry cap", async () => {
    const fds = Array.from({ length: 1000 }, (_, i) => String(i))
    let read = 0
    const base = fakeFs({ "1": { cwd: "/e", uid: 1000 } })
    const fs = {
      ...base,
      entries: (path: string) => {
        if (!path.endsWith("/fd")) throw enoent()
        const it = fds[Symbol.iterator]()
        return { next: () => { read++; return it.next() } }
      },
      readlink: (path: string) => (path.includes("/fd/") ? "/x" : base.readlink(path)),
    }
    const at: number[] = []
    const ok = await scanProc(["/w/a"], 99, 1000, fs, "/proc", { yieldNow: async () => void at.push(read) })
    expect(ok).toEqual({ state: "clear" })
    expect(at.length).toBeGreaterThanOrEqual(2) // yielded inside the fd loop, not only between tasks
    expect(at[0]).toBeLessThan(1000)
    read = 0
    const capped = await scanProc(["/w/a"], 99, 1000, fs, "/proc", { maxEntries: 300 })
    expect(capped.state).toBe("unknown")
    expect(read).toBeLessThanOrEqual(302) // the listing was not read beyond the cap
  })

  test("scanProc closes the fd listing on every exit: a match, a budget stop and the end", async () => {
    const fds = Array.from({ length: 10 }, (_, i) => String(i))
    const base = fakeFs({ "1": { cwd: "/e", uid: 1000 } })
    let closed = 0
    const withTargets = (target: (fd: string) => string) => ({
      ...base,
      entries: (path: string) => {
        if (!path.endsWith("/fd")) throw enoent()
        const it = fds[Symbol.iterator]()
        return { next: () => it.next(), return: () => (closed++, { done: true as const, value: undefined }) }
      },
      readlink: (path: string) => (path.includes("/fd/") ? target(path.split("/").pop() as string) : base.readlink(path)),
    })
    const match = await scanProc(["/w/a"], 99, 1000, withTargets((fd) => (fd === "2" ? "/w/a/f" : "/x")), "/proc")
    expect(match.state).toBe("busy")
    expect(closed).toBe(1)
    const capped = await scanProc(["/w/a"], 99, 1000, withTargets(() => "/x"), "/proc", { maxEntries: 5 })
    expect(capped.state).toBe("unknown")
    expect(closed).toBe(2)
    expect(await scanProc(["/w/a"], 99, 1000, withTargets(() => "/x"), "/proc")).toEqual({ state: "clear" })
    expect(closed).toBe(3)
  })

  test("scanProc is unknown without a procfs", async () => {
    const fs = { ...fakeFs({}), readdir: () => { throw enoent() } }
    expect((await scanProc(["/w/a"], 99, 1000, fs)).state).toBe("unknown")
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
