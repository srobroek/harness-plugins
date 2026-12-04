/**
 * End to end: a toy benchmark whose work follows a constant in one file, driven through the real
 * adapter, controller, runner, workspace and a detached worker, with a scripted analyzer. The run must
 * keep the improvement, revert the regression and the no-op changes, and stop on plateau.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnLauncher } from "../plugins/ratchet/pi-src/jobs.ts"
import { runDir } from "../plugins/ratchet/pi-src/paths.ts"
import { createRatchet } from "../plugins/ratchet/pi-src/ratchet.ts"

// The whole run takes a few seconds: short node processes per measurement. 120 s is a ceiling.
setDefaultTimeout(120_000)

type Result = { content: { text: string }[]; isError?: boolean; details?: { worktree?: string } }
type Tool = { execute: (id: string, p: Record<string, unknown>, s: undefined, u: undefined, ctx: unknown) => Promise<Result> }

const root = resolve(import.meta.dir, "..")
let tmp: string

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "ratchet-e2e-"))
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

describe("toy benchmark run", () => {
  test("keeps the improvement, reverts the regression and no-ops, stops on plateau", async () => {
    const repo = join(tmp, "repo")
    cpSync(join(root, "examples", "ratchet-toy"), repo, { recursive: true })
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "t@t")
    git(repo, "config", "user.name", "t")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "toy")

    const tools = new Map<string, Tool>()
    const commands = new Map<string, { handler: (a: string, c: unknown) => Promise<void> }>()
    const messages: string[] = []
    // Like pi, the session holds a message once it is delivered: the driver acknowledges a wake only then.
    const entries: { type: string; customType?: string; details?: unknown }[] = []
    const pi = {
      registerTool: (t: Tool & { name: string }) => void tools.set(t.name, t),
      registerCommand: (n: string, o: { handler: (a: string, c: unknown) => Promise<void> }) => void commands.set(n, o),
      on: () => () => {},
      sendMessage: (m: { content: string; customType?: string; details?: unknown }) => {
        messages.push(m.content)
        entries.push({ type: "custom_message", customType: m.customType, details: m.details })
      },
      sendUserMessage: () => {},
      appendEntry: () => {},
      setActiveTools: () => {},
      getActiveTools: () => [] as string[],
    }
    const ctx = {
      cwd: repo,
      mode: "rpc",
      hasUI: true,
      isIdle: () => true,
      ui: { notify() {}, setWidget() {}, select: async () => "Approve", input: async () => "", custom: async () => undefined },
      sessionManager: { getEntries: () => entries, getBranch: () => entries },
    }
    createRatchet(pi as never, {
      launch: spawnLauncher(["bun", join(root, "plugins/ratchet/pi-src/measure.ts")]),
      useWt: false,
      worktreeRoot: join(tmp, "wts"),
      pollMs: 100,
      inbox: undefined, // no real Plannotator Inbox in a test: the pi dialog answers
    })
    await commands.get("ratchet")?.handler("lower the work", ctx)
    const call = async (name: string, params: Record<string, unknown> = {}) => {
      const r = await tools.get(name)?.execute("id", params, undefined, undefined, ctx)
      if (!r) throw new Error(`${name} is not registered`)
      return r
    }
    const waitForMessage = async (count: number) => {
      const until = Date.now() + 60_000
      while (messages.length < count && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      expect(messages.length).toBeGreaterThanOrEqual(count)
      return messages[count - 1] as string
    }

    const init = await call("ratchet_init", {
      run: "toy",
      goal: "lower work_units",
      command: "node bench.mjs",
      change_paths: ["src/**"],
      frozen_paths: ["bench.mjs"],
      metrics: [
        { name: "work_units", role: "target", direction: "lower" },
        { name: "wall_s", role: "guard", budget: 5 },
      ],
      rigor: "medium",
      stop: { plateau: 3, max_rounds: 10 },
    })
    expect(init.isError).toBeUndefined()
    const worktree = init.details?.worktree as string
    const constant = join(worktree, "src", "constant.mjs")

    expect((await call("ratchet_pilot")).isError).toBeUndefined()
    expect((await call("ratchet_approve")).isError).toBeUndefined()
    expect(await waitForMessage(1)).toContain("Baseline measured")

    const attempt = async (n: number, edit: (src: string) => string, summary: string) => {
      writeFileSync(constant, edit(readFileSync(constant, "utf8")))
      const r = await call("ratchet_attempt", { summary, reason: "scripted analyzer" })
      expect(r.isError).toBeUndefined()
      return await waitForMessage(n + 1)
    }

    expect(await attempt(1, (s) => s.replace("3_000_000", "500_000"), "shrink the loop")).toContain("KEEP")
    expect(await attempt(2, (s) => s.replace("500_000", "9_000_000"), "grow the loop")).toContain("REVERT")
    expect(await attempt(3, (s) => `${s}// a comment\n`, "comment")).toContain("REVERT")
    const last = await attempt(4, (s) => `${s}// another comment\n`, "another comment")
    expect(last).toContain("REVERT")
    expect(last).toContain("plateau")

    const stopped = await call("ratchet_attempt", { summary: "x", reason: "y" })
    expect(stopped.isError).toBe(true)

    const finish = await call("ratchet_finish")
    expect(finish.isError).toBeUndefined()
    const report = readFileSync(join(runDir(worktree, "toy"), "report.md"), "utf8")
    expect(report.match(/\| keep/g)?.length).toBe(1)
    expect(report).toContain("refs/ratchet/toy/attempts/v2")
    expect(report).toContain("refs/ratchet/toy/attempts/v3")
    expect(report).toContain("plateau")
    expect(git(worktree, "rev-parse", "HEAD")).toBe(git(worktree, "rev-parse", "refs/ratchet/toy/attempts/v1"))
    expect(readFileSync(constant, "utf8")).toContain("500_000")
  })
})
