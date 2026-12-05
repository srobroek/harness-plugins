import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { insideAny, parseLsof, probeRefusal, runLsof, scanLsof, scanProc } from "./worktree-processes.ts"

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
    uid: (path: string) => procs[path.split("/")[2] as string]?.uid ?? 0,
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
    expect(scanProc(["/w/a"], 99, 1000, { ...base, uid: () => { throw eio() } }).state).toBe("unknown")
    expect(scanProc(["/w/a"], 99, 1000, { ...base, uid: () => { throw enoent() } })).toEqual({ state: "clear" })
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
    const bad = async (args: string[]) => (args.includes("+D") ? { ok: false as const, reason: "diag" } : { ok: true as const, out: "" })
    expect(await scanLsof(["/w/a"], 99, bad)).toEqual({ state: "unknown", reason: "diag" })
  })
})
