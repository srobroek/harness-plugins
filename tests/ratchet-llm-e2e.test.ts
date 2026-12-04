/**
 * End to end on an LLM-flow fixture: 20 cases, a deterministic fake model, a grader that reports pass,
 * cost_usd and latency_s, a split, a latency guard, a cost guard and max_usd. A scripted analyzer edits
 * the prompt. The analyzer's view must hold no test case, spend must be accounted and the report must
 * give deltas on the test split.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnLauncher } from "../plugins/ratchet/pi-src/jobs.ts"
import { runDir } from "../plugins/ratchet/pi-src/paths.ts"
import { createRatchet } from "../plugins/ratchet/pi-src/ratchet.ts"

setDefaultTimeout(180_000)

type Result = { content: { text: string }[]; isError?: boolean; details?: { worktree?: string } }
type Tool = { execute: (id: string, p: Record<string, unknown>, s: undefined, u: undefined, ctx: unknown) => Promise<Result> }

const root = resolve(import.meta.dir, "..")
let tmp: string
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "ratchet-llm-e2e-"))
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

describe("LLM-flow fixture run", () => {
  test("splits the cases, guards latency and cost, accounts spend and reports test-split deltas", async () => {
    const repo = join(tmp, "repo")
    cpSync(join(root, "examples", "ratchet-llm-flow"), repo, { recursive: true })
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "t@t")
    git(repo, "config", "user.name", "t")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "flow")

    const tools = new Map<string, Tool>()
    const commands = new Map<string, { handler: (a: string, c: unknown) => Promise<void> }>()
    const messages: string[] = []
    // A wake stays saved until the session history holds it, so the fixture records what the plugin sends.
    const entries: unknown[] = []
    const pi = {
      registerTool: (t: Tool & { name: string }) => void tools.set(t.name, t),
      registerCommand: (n: string, o: { handler: (a: string, c: unknown) => Promise<void> }) => void commands.set(n, o),
      on: () => () => {},
      sendMessage: (m: { content: string; customType?: string; details?: unknown }) => {
        messages.push(m.content)
        entries.push({ type: "custom_message", customType: m.customType, content: m.content, details: m.details })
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
      sessionManager: { getEntries: () => entries },
    }
    const prCalls: string[] = []
    createRatchet(pi as never, {
      launch: spawnLauncher(["bun", join(root, "plugins/ratchet/pi-src/measure.ts")]),
      useWt: false,
      worktreeRoot: join(tmp, "wts"),
      pollMs: 100,
      inbox: undefined,
      runCmd: (cmd, args, cwd) => {
        prCalls.push(`${cmd} ${args[0]}`)
        if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${git(cwd, ...args)}\n`, stderr: "" }
        return { code: 0, stdout: cmd === "git" && args[0] === "remote" ? "git@github.com:o/r.git\n" : "https://github.com/o/r/pull/1\n", stderr: "" }
      },
    })
    await commands.get("ratchet")?.handler("raise pass", ctx)
    const call = async (name: string, params: Record<string, unknown> = {}) => {
      const r = await tools.get(name)?.execute("id", params, undefined, undefined, ctx)
      if (!r) throw new Error(`${name} is not registered`)
      return r
    }
    const waitForMessage = async (count: number) => {
      const until = Date.now() + 120_000
      while (messages.length < count && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      expect(messages.length).toBeGreaterThanOrEqual(count)
      return messages[count - 1] as string
    }

    const ids = Array.from({ length: 20 }, (_, i) => `c${String(i + 1).padStart(2, "0")}`)
    const strata = Object.fromEntries(ids.map((id, i) => [id, `cat${i % 4}`]))
    const init = await call("ratchet_init", {
      run: "llm",
      goal: "raise pass without raising cost or latency",
      command: "node flow.mjs",
      cases: ids,
      strata,
      change_paths: ["src/**"],
      frozen_paths: ["flow.mjs", "cases.mjs", "grader.mjs", "model.mjs"],
      metrics: [
        { name: "pass", role: "target", direction: "higher" },
        { name: "cost_usd", role: "guard", direction: "lower", budget: "60%" },
        { name: "latency_s", role: "guard", direction: "lower", budget: "60%" },
        { name: "schema_valid", role: "gate" },
      ],
      rigor: "full",
      overrides: { reps: 2, interleave: false },
      concurrency: 4,
      stop: { plateau: 2, max_rounds: 6, max_usd: 5 },
      pr: "ready",
    })
    expect(init.content[0]?.text).not.toContain("Invalid")
    expect(init.isError).toBeUndefined()
    const worktree = init.details?.worktree as string
    const promptFile = join(worktree, "src", "prompt.txt")

    expect((await call("ratchet_pilot")).isError).toBeUndefined()
    expect((await call("ratchet_approve")).isError).toBeUndefined()
    expect(await waitForMessage(1)).toContain("Baseline measured")

    const state = JSON.parse(readFileSync(join(runDir(worktree, "llm"), "state.json"), "utf8")) as { split: { train: string[]; test: string[] }; spend: { usd: number } }
    expect(state.split.test.length).toBeGreaterThanOrEqual(6)
    expect(state.split.train.length + state.split.test.length).toBe(20)

    // The analyzer's view holds no test case.
    const view = await call("ratchet_train_view")
    expect(view.isError).toBeUndefined()
    for (const id of state.split.test) expect(view.content[0]?.text).not.toContain(`"${id}"`)
    for (const id of state.split.test) expect(view.content[0]?.text).not.toMatch(new RegExp(`\\b${id}\\b`))
    expect(state.split.train.some((id) => new RegExp(`\\b${id}\\b`).test(view.content[0]?.text ?? ""))).toBe(true)

    const attempt = async (n: number, edit: (s: string) => string, summary: string) => {
      writeFileSync(promptFile, edit(readFileSync(promptFile, "utf8")))
      const r = await call("ratchet_attempt", { summary, reason: "scripted analyzer" })
      expect(r.isError).toBeUndefined()
      return await waitForMessage(n + 1)
    }
    // This candidate names every category, so it improves the target on its own. The padding blows the cost and
    // latency guards: only a guard can revert it.
    const padded = await attempt(1, (s) => `${s.replace("handle: cat0", "handle: cat0, cat1, cat2, cat3")}${"padding word ".repeat(400)}\n`, "name every category, padded")
    expect(padded).toContain("REVERT")
    expect(padded).toContain("guard over budget")
    expect(padded).toMatch(/cost_usd|latency_s/)
    // The same candidate without the padding is kept.
    expect(await attempt(2, (s) => s.replace("handle: cat0", "handle: cat0, cat1, cat2, cat3"), "name every category")).toContain("KEEP")
    expect(await attempt(3, (s) => `${s}# note\n`, "a comment")).toContain("REVERT")
    const last = await attempt(4, (s) => `${s}# another note\n`, "another comment")
    expect(last).toContain("REVERT")
    expect(last).toContain("plateau")

    const finish = await call("ratchet_finish")
    expect(finish.isError).toBeUndefined()
    expect(finish.content[0]?.text).toContain("Pull request: opened https://github.com/o/r/pull/1")
    expect(prCalls).toContain("gh pr")

    const after = JSON.parse(readFileSync(join(runDir(worktree, "llm"), "state.json"), "utf8")) as { spend: { usd: number } }
    expect(after.spend.usd).toBeGreaterThan(0)
    expect(after.spend.usd).toBeLessThan(5)
    const report = readFileSync(join(runDir(worktree, "llm"), "report.md"), "utf8")
    expect(report).toContain("the test split")
    expect(report).toMatch(/pass \+0\.[0-9]+/)
    expect(report).toContain("Total spend")
    expect(report).toContain("refs/ratchet/llm/attempts/v2")
    expect(readFileSync(promptFile, "utf8")).toContain("cat3")
  }, 600_000)
})
