import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { type CmdRunner, describeDestination, detectForge, execRunner, openPullRequest, parseRemote, prBody, publicUrl, resolveDestination } from "./finish.ts"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-finish-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const REPORT = ["# Ratchet report: r1", "", "Goal: g", "", "## Status table", "", "| Round | Variant |", "| --- | --- |", "| 1 | v1 |", "", "## Recommended result", "", "The best variant is v1.", ""].join("\n")

describe("prBody", () => {
  test("folds the per-round table into a section so the pull request holds the whole report", () => {
    const body = prBody(REPORT)
    expect(body).toContain("## Recommended result")
    expect(body).toContain("<details>")
    expect(body).toContain("| Round | Variant |")
    expect(body.indexOf("## Recommended result")).toBeLessThan(body.indexOf("<details>"))
    expect(body).not.toContain("/work/")
  })
  test("a table over the limit is cut, never the report", () => {
    const long = REPORT.replace("| 1 | v1 |\n", `${"| 9 | vx |\n".repeat(5000)}`)
    const body = prBody(long, 2000)
    expect(body.length).toBeLessThanOrEqual(2000)
    expect(body).toContain("The best variant is v1.")
    expect(body).toContain("the table is cut here")
  })
})

describe("parseRemote and publicUrl", () => {
  test("reads host and repository from the usual URL forms", () => {
    expect(parseRemote("git@github.com:o/r.git")).toEqual({ host: "github.com", path: "o/r", scheme: "ssh", port: undefined })
    expect(parseRemote("https://user:tok@GitHub.com/o/r/")).toEqual({ host: "github.com", path: "o/r", scheme: "https", port: undefined })
    expect(parseRemote("ssh://git@gitlab.example.org:2222/g/sub/r.git")).toEqual({ host: "gitlab.example.org", path: "g/sub/r", scheme: "ssh", port: "2222" })
    expect(parseRemote("/tmp/bare.git")).toBeUndefined()
  })
  test("credentials never reach the packet", () => {
    expect(publicUrl("https://user:tok@github.com/o/r.git\n")).toBe("https://github.com/o/r.git")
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
  const FETCH = "git@github.com:o/r.git"
  const fake = (over: { fetch?: string; push?: string; pushAll?: string[]; fetchAll?: string[] } = {}) => {
    const calls: { cmd: string; args: string[] }[] = []
    const runner: CmdRunner = (cmd, args) => {
      calls.push({ cmd, args })
      if (cmd === "git" && args[0] === "remote" && args.includes("--all")) {
        const list = args.includes("--push") ? (over.pushAll ?? over.fetchAll) : over.fetchAll
        if (list) return { code: 0, stdout: `${list.join("\n")}\n`, stderr: "" }
      }
      if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: `${args.includes("--push") ? (over.push ?? over.fetch ?? FETCH) : (over.fetch ?? FETCH)}\n`, stderr: "" }
      if (cmd === "gh") return { code: 0, stdout: "https://github.com/o/r/pull/7\n", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }
    return { calls, runner }
  }
  const approvedOf = (runner: CmdRunner): string => {
    const r = resolveDestination("/r", runner)
    if (!r.ok) throw new Error(r.reason)
    return describeDestination(r.destination)
  }
  const base = { repo: "/r", branch: "ratchet/r1", base: "main", title: "ratchet: g", report: REPORT }
  const open = (runner: CmdRunner, mode: "ready" | "draft" | "off" = "ready", approved?: string) => openPullRequest({ ...base, mode, runner, approvedDestination: approved ?? approvedOf(runner) })

  test("opens a ready PR by default: no draft flag, pushes the branch first, names the repository", () => {
    const { calls, runner } = fake()
    const out = open(runner)
    expect(out).toMatchObject({ status: "opened", url: "https://github.com/o/r/pull/7" })
    const push = calls.findIndex((c) => c.cmd === "git" && c.args[0] === "push")
    const create = calls.findIndex((c) => c.cmd === "gh")
    expect(push).toBeGreaterThanOrEqual(0)
    expect(create).toBeGreaterThan(push)
    const args = calls[create]?.args ?? []
    expect(args.slice(0, 2)).toEqual(["pr", "create"])
    expect(args).not.toContain("--draft")
    expect(args[args.indexOf("--repo") + 1]).toBe("github.com/o/r")
    expect(args[args.indexOf("--head") + 1]).toBe("ratchet/r1")
    expect(args[args.indexOf("--base") + 1]).toBe("main")
    expect(args[args.indexOf("--body") + 1]).toContain("<details>")
  })

  test("draft adds --draft", () => {
    const { calls, runner } = fake()
    expect(open(runner, "draft").status).toBe("opened")
    expect(calls.find((c) => c.cmd === "gh")?.args).toContain("--draft")
  })

  test("off runs nothing", () => {
    const { calls, runner } = fake()
    expect(open(runner, "off", "").status).toBe("off")
    expect(calls).toEqual([])
  })

  test("a failing CLI is reported, not thrown", () => {
    const runner: CmdRunner = (cmd, args) => (cmd === "gh" ? { code: 1, stdout: "", stderr: "not logged in" } : args[0] === "remote" ? { code: 0, stdout: "https://github.com/o/r\n", stderr: "" } : { code: 0, stdout: "", stderr: "" })
    const out = open(runner)
    expect(out.status).toBe("failed")
    expect(out.detail).toContain("not logged in")
  })

  test("a remote without a known forge is skipped", () => {
    const runner: CmdRunner = () => ({ code: 0, stdout: "/tmp/bare.git\n", stderr: "" })
    expect(openPullRequest({ ...base, mode: "ready", runner, approvedDestination: null }).status).toBe("skipped")
  })

  test("a push URL that names another repository than the fetch URL is refused and nothing is pushed", () => {
    const { calls, runner } = fake({ fetch: FETCH, push: "git@github.com:someone/fork.git" })
    const out = openPullRequest({ ...base, mode: "ready", runner, approvedDestination: "gh github.com/o/r, push git@github.com:o/r.git" })
    expect(out.status).toBe("skipped")
    expect(out.detail).toContain("different repositories")
    expect(calls.some((c) => c.args[0] === "push" || c.cmd === "gh")).toBe(false)
  })

  test("two push URLs are refused: nothing is pushed and no forge is called", () => {
    const { calls, runner } = fake({ pushAll: [FETCH, "git@github.com:o/mirror.git"] })
    const out = openPullRequest({ ...base, mode: "ready", runner, approvedDestination: "gh github.com/o/r, push git@github.com:o/r.git" })
    expect(out.status).toBe("skipped")
    expect(out.detail).toContain("2 push destinations")
    expect(calls.some((c) => c.args[0] === "push" || c.cmd === "gh")).toBe(false)
    expect(calls.some((c) => c.args.includes("--push") && c.args.includes("--all"))).toBe(true)
  })

  test("with no push URL set, several fetch URLs are the push destinations and are refused", () => {
    const { calls, runner } = fake({ fetchAll: [FETCH, "git@github.com:o/mirror.git"] })
    const out = openPullRequest({ ...base, mode: "ready", runner, approvedDestination: "gh github.com/o/r, push git@github.com:o/r.git" })
    expect(out.status).toBe("skipped")
    expect(calls.some((c) => c.args[0] === "push" || c.cmd === "gh")).toBe(false)
  })

  test("a destination other than the approved one is refused and nothing is pushed", () => {
    const { calls, runner } = fake({ fetch: "git@github.com:other/place.git" })
    const out = openPullRequest({ ...base, mode: "ready", runner, approvedDestination: "gh github.com/o/r, push git@github.com:o/r.git" })
    expect(out.status).toBe("skipped")
    expect(out.detail).toContain("not the one the user approved")
    expect(calls.some((c) => c.args[0] === "push" || c.cmd === "gh")).toBe(false)
  })

  test("glab uses mr create with -R, and the same ready or draft choice", () => {
    const calls: string[][] = []
    const runner: CmdRunner = (cmd, args) => {
      if (cmd === "glab") calls.push(args)
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "https://gitlab.com/o/r.git\n" : "https://gitlab.com/o/r/-/merge_requests/3\n", stderr: "" }
    }
    expect(open(runner).url).toContain("merge_requests/3")
    expect(calls[0]?.slice(0, 2)).toEqual(["mr", "create"])
    expect(calls[0]?.[calls[0].indexOf("-R") + 1]).toBe("gitlab.com/o/r")
    expect(calls[0]).not.toContain("--draft")
  })

  test("a self-hosted GitLab host is part of the repository given to glab", () => {
    const r = resolveDestination("/r", () => ({ code: 0, stdout: "git@gitlab.example.org:g/sub/r.git\n", stderr: "" }))
    expect(r.ok && r.destination.repo).toBe("gitlab.example.org/g/sub/r")
  })

  test("the forge host is bound in the environment, so an inherited GH_HOST cannot redirect gh", () => {
    const envs: (Record<string, string> | undefined)[] = []
    const runner: CmdRunner = (cmd, args, _cwd, env) => {
      if (cmd === "gh") envs.push(env)
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : "https://github.com/o/r/pull/1\n", stderr: "" }
    }
    expect(open(runner).status).toBe("opened")
    expect(envs).toEqual([{ GH_HOST: "github.com" }])
  })

  test("an explicit HTTPS port of a GitLab host is kept; an ssh port or plain http is refused", () => {
    const at = (url: string) => resolveDestination("/r", () => ({ code: 0, stdout: `${url}\n`, stderr: "" }))
    const kept = at("https://gitlab.example.org:8443/g/r.git")
    expect(kept.ok && kept.destination.repo).toBe("gitlab.example.org:8443/g/r")
    expect(kept.ok && kept.destination.host).toBe("gitlab.example.org:8443")
    expect(at("ssh://git@gitlab.example.org:2222/g/r.git").ok).toBe(false)
    expect(at("http://gitlab.example.org/g/r.git").ok).toBe(false)
    expect(at("ssh://git@github.com:22/o/r.git").ok).toBe(true)
  })

  test("726b.2#3: the github.com ssh exemption covers its own ports only", () => {
    const at = (url: string) => resolveDestination("/r", () => ({ code: 0, stdout: `${url}\n`, stderr: "" }))
    expect(at("ssh://git@github.com:2222/o/r.git").ok).toBe(false)
    const gl22 = at("ssh://git@gitlab.example.org:22/g/r.git")
    expect(gl22.ok && gl22.destination.host).toBe("gitlab.example.org")
  })

  test("the measured commit is pushed by explicit refspec, and a moved branch or worktree is refused", () => {
    const SHA = "a".repeat(40)
    const pushes: string[][] = []
    const make = (tip: string, head: string): CmdRunner => (cmd, args) => {
      if (cmd === "git" && args[0] === "push") pushes.push(args)
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${args[2] === "HEAD" ? head : tip}\n`, stderr: "" }
      return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? `${FETCH}\n` : "https://github.com/o/r/pull/1\n", stderr: "" }
    }
    const go = (runner: CmdRunner) => openPullRequest({ ...base, mode: "ready", runner, sha: SHA, approvedDestination: approvedOf(runner) })
    expect(go(make(SHA, SHA)).status).toBe("opened")
    expect(pushes).toEqual([["push", "origin", `${SHA}:refs/heads/ratchet/r1`]])
    pushes.length = 0
    expect(go(make("b".repeat(40), SHA)).status).toBe("skipped")
    expect(go(make(SHA, "b".repeat(40))).status).toBe("skipped")
    expect(pushes).toEqual([])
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
      const out = openPullRequest({ repo: work, branch: "ratchet/r1", base: "main", title: "t", report: REPORT, mode: "ready", runner: execRunner, forge: "gh", forgeRepo: "o/r", approvedDestination: `gh o/r, push ${bare}` })
      expect(out).toMatchObject({ status: "opened", url: "https://github.com/o/r/pull/9" })
    } finally {
      process.env.PATH = old
    }
    expect(readFileSync(log, "utf8")).toContain("--head\nratchet/r1")
    expect(git(bare, "branch", "--list", "ratchet/r1")).toContain("ratchet/r1")
  })
})
