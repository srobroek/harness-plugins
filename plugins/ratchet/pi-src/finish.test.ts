import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { type CmdRunner, detectForge, execRunner, openPullRequest, prBody } from "./finish.ts"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-finish-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const REPORT = ["# Ratchet report: r1", "", "Goal: g", "", "## Status table", "", "| Round | Variant |", "| --- | --- |", "| 1 | v1 |", "", "## Recommended result", "", "The best variant is v1.", ""].join("\n")

describe("prBody", () => {
  test("drops the per-round table and links the full report", () => {
    const body = prBody(REPORT, "/work/r1/.ratchet/r1/report.md")
    expect(body).not.toContain("| Round |")
    expect(body).not.toContain("## Status table")
    expect(body).toContain("## Recommended result")
    expect(body).toContain("/work/r1/.ratchet/r1/report.md")
  })
})

describe("detectForge", () => {
  test("picks the CLI from the remote host", () => {
    expect(detectForge("git@github.com:o/r.git")).toBe("gh")
    expect(detectForge("https://github.com/o/r")).toBe("gh")
    expect(detectForge("https://gitlab.com/o/r.git")).toBe("glab")
    expect(detectForge("git@gitlab.example.org:o/r.git")).toBe("glab")
    expect(detectForge("/tmp/some/bare.git")).toBeUndefined()
  })
})

describe("openPullRequest with an injected runner", () => {
  const fake = () => {
    const calls: { cmd: string; args: string[] }[] = []
    const runner: CmdRunner = (cmd, args) => {
      calls.push({ cmd, args })
      if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "git@github.com:o/r.git\n", stderr: "" }
      if (cmd === "gh") return { code: 0, stdout: "https://github.com/o/r/pull/7\n", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }
    return { calls, runner }
  }
  const base = { repo: "/r", branch: "ratchet/r1", base: "main", title: "ratchet: g", report: REPORT, reportLink: "/x/report.md" }

  test("opens a ready PR by default: no draft flag, pushes the branch first", () => {
    const { calls, runner } = fake()
    const out = openPullRequest({ ...base, mode: "ready", runner })
    expect(out).toMatchObject({ status: "opened", url: "https://github.com/o/r/pull/7" })
    const push = calls.findIndex((c) => c.cmd === "git" && c.args[0] === "push")
    const create = calls.findIndex((c) => c.cmd === "gh")
    expect(push).toBeGreaterThanOrEqual(0)
    expect(create).toBeGreaterThan(push)
    const args = calls[create]?.args ?? []
    expect(args.slice(0, 2)).toEqual(["pr", "create"])
    expect(args).not.toContain("--draft")
    expect(args[args.indexOf("--head") + 1]).toBe("ratchet/r1")
    expect(args[args.indexOf("--base") + 1]).toBe("main")
    expect(args[args.indexOf("--body") + 1]).not.toContain("| Round |")
  })

  test("draft adds --draft", () => {
    const { calls, runner } = fake()
    expect(openPullRequest({ ...base, mode: "draft", runner }).status).toBe("opened")
    expect(calls.find((c) => c.cmd === "gh")?.args).toContain("--draft")
  })

  test("off runs nothing", () => {
    const { calls, runner } = fake()
    expect(openPullRequest({ ...base, mode: "off", runner }).status).toBe("off")
    expect(calls).toEqual([])
  })

  test("a failing CLI is reported, not thrown", () => {
    const runner: CmdRunner = (cmd, args) => (cmd === "gh" ? { code: 1, stdout: "", stderr: "not logged in" } : args[0] === "remote" ? { code: 0, stdout: "https://github.com/o/r\n", stderr: "" } : { code: 0, stdout: "", stderr: "" })
    const out = openPullRequest({ ...base, mode: "ready", runner })
    expect(out.status).toBe("failed")
    expect(out.detail).toContain("not logged in")
  })

  test("a remote without a known forge is skipped", () => {
    const runner: CmdRunner = () => ({ code: 0, stdout: "/tmp/bare.git\n", stderr: "" })
    expect(openPullRequest({ ...base, mode: "ready", runner }).status).toBe("skipped")
  })

  test("glab uses mr create with the same ready or draft choice", () => {
    const calls: string[][] = []
    const runner: CmdRunner = (cmd, args) => {
      if (cmd === "glab") calls.push(args)
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "https://gitlab.com/o/r.git\n" : "https://gitlab.com/o/r/-/merge_requests/3\n", stderr: "" }
    }
    expect(openPullRequest({ ...base, mode: "ready", runner }).url).toContain("merge_requests/3")
    expect(calls[0]?.slice(0, 2)).toEqual(["mr", "create"])
    expect(calls[0]).not.toContain("--draft")
  })
})

describe("openPullRequest with a fake forge CLI on PATH", () => {
  test("the real runner calls gh with the body and pushes to the remote", () => {
    const bare = join(root, "origin.git")
    const work = join(root, "work")
    mkdirSync(work, { recursive: true })
    git(root, "init", "-q", "--bare", "-b", "main", bare)
    git(work, "init", "-q", "-b", "main")
    git(work, "config", "user.email", "t@t")
    git(work, "config", "user.name", "t")
    writeFileSync(join(work, "a"), "1")
    git(work, "add", "-A")
    git(work, "commit", "-q", "-m", "i")
    git(work, "remote", "add", "origin", bare)
    git(work, "checkout", "-q", "-b", "ratchet/r1")
    const bin = join(root, "bin")
    mkdirSync(bin)
    const log = join(root, "gh.log")
    writeExecutable(join(bin, "gh"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${log}; done\necho https://github.com/o/r/pull/9\n`)
    const old = process.env.PATH
    process.env.PATH = `${bin}:${old}`
    try {
      const out = openPullRequest({ repo: work, branch: "ratchet/r1", base: "main", title: "t", report: REPORT, reportLink: "/x", mode: "ready", runner: execRunner, forge: "gh" })
      expect(out).toMatchObject({ status: "opened", url: "https://github.com/o/r/pull/9" })
    } finally {
      process.env.PATH = old
    }
    expect(readFileSync(log, "utf8")).toContain("--head\nratchet/r1")
    expect(git(bare, "branch", "--list", "ratchet/r1")).toContain("ratchet/r1")
  })
})
