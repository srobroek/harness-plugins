import { describe, expect, test } from "bun:test"
import { insideAny, parseLsof, probeRefusal, scanProc } from "./worktree-processes.ts"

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
})
