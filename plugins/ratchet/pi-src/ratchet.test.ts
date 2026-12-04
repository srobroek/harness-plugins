import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRatchet, type RatchetDeps } from "./ratchet.ts"
import { configPath, newState, readState, statePath, writeState } from "./state.ts"
import { hashFrozenPaths } from "./workspace.ts"

setDefaultTimeout(30_000)

type Tool = { name: string; execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean; details?: unknown }> }
type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown

function fakePi() {
  const tools = new Map<string, Tool>()
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
  const handlers = new Map<string, Handler[]>()
  const sentMessages: unknown[] = []
  const userMessages: string[] = []
  const entries: unknown[] = []
  let active: string[] = []
  const pi = {
    registerTool: (t: Tool) => void tools.set(t.name, t),
    registerCommand: (name: string, o: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, o),
    on: (event: string, h: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h])
      return () => {}
    },
    sendMessage: (m: unknown) => void sentMessages.push(m),
    sendUserMessage: (m: string) => void userMessages.push(m),
    appendEntry: (type: string, data: unknown) => void entries.push({ type: "custom", customType: type, data }),
    setActiveTools: (names: string[]) => {
      active = names
    },
    getActiveTools: () => active,
  }
  return { pi, tools, commands, handlers, sentMessages, userMessages, entries }
}

const fakeCtx = (cwd: string, entries: unknown[] = []) => ({
  cwd,
  mode: "rpc",
  hasUI: true,
  isIdle: () => true,
  ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => "Approve", input: async () => "", custom: async () => undefined },
  sessionManager: { getEntries: () => entries },
  modelRegistry: {},
})

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-adapter-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

function repo(name: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, "src"), { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "t@t")
  git(dir, "config", "user.name", "t")
  writeFileSync(join(dir, "src", "a.txt"), "1\n")
  writeFileSync(join(dir, "bench.sh"), 'echo "METRIC score=10"\n')
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

const launched: unknown[] = []
const deps: RatchetDeps = { inbox: undefined, launch: (job) => {
    launched.push(job)
    return {}
  }, useWt: false }

const initParams = (run: string) => ({
  run,
  command: "sh bench.sh",
  change_paths: ["src/**"],
  frozen_paths: ["bench.sh"],
  metrics: [{ name: "score", role: "target", direction: "higher" }],
  rigor: "medium",
})

async function activate(dir: string, run: string) {
  const f = fakePi()
  createRatchet(f.pi as never, { ...deps, worktreeRoot: join(root, `${run}-wt`) })
  const ctx = fakeCtx(dir, f.entries)
  await f.commands.get("ratchet")?.handler("make score higher", ctx)
  const init = await f.tools.get("ratchet_init")?.execute("1", initParams(run), undefined, undefined, ctx)
  if (!init) throw new Error("ratchet_init is not registered")
  const worktree = (init.details as { worktree: string }).worktree
  return { f, ctx, worktree, init }
}

describe("tool registration", () => {
  test("no ratchet tool exists until a run is active, then all seven appear", async () => {
    const dir = repo("reg")
    const f = fakePi()
    createRatchet(f.pi as never, deps)
    expect(f.tools.size).toBe(0)
    expect(f.commands.has("ratchet")).toBe(true)
    await f.commands.get("ratchet")?.handler("goal", fakeCtx(dir, f.entries))
    expect([...f.tools.keys()].sort()).toEqual([
      "ratchet_approve",
      "ratchet_attempt",
      "ratchet_finish",
      "ratchet_init",
      "ratchet_pilot",
      "ratchet_status",
      "ratchet_train_view",
    ])
    expect(f.userMessages.join(" ")).toContain("ratchet")
  })
  test("a session that starts with an active run registers the tools", async () => {
    const a = await activate(repo("resume"), "resume1")
    const f = fakePi()
    createRatchet(f.pi as never, deps)
    const entries = [{ type: "custom", customType: "ratchet-run", data: { run: "resume1", worktree: a.worktree } }]
    for (const h of f.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "resume" }, fakeCtx(a.worktree, entries))
    expect(f.tools.has("ratchet_status")).toBe(true)
  })
})

describe("write guard", () => {
  test("refuses a write or edit of state.json and config.json, allows other files", async () => {
    const { f, worktree } = await activate(repo("guard"), "guard1")
    const guard = f.handlers.get("tool_call")?.[0] as Handler
    const call = (toolName: string, path: string) => guard({ type: "tool_call", toolName, toolCallId: "x", input: { path } }, fakeCtx(worktree))
    expect(await call("write", statePath(worktree, "guard1"))).toMatchObject({ block: true })
    expect(await call("edit", configPath(worktree, "guard1"))).toMatchObject({ block: true })
    expect(await call("write", join(worktree, ".ratchet", "guard1", "../guard1/state.json"))).toMatchObject({ block: true })
    expect(await call("write", join(worktree, "src", "a.txt"))).toBeUndefined()
    expect(await call("read", statePath(worktree, "guard1"))).toBeUndefined()
  })
})

describe("ratchet_attempt", () => {
  function approved(worktree: string, run: string) {
    const file = statePath(worktree, run)
    const s = readState(file) ?? newState({ run, repo: "", worktree, branch: `ratchet/${run}`, baselineSha: git(worktree, "rev-parse", "HEAD"), nowMs: 0 })
    s.phase = "running"
    s.baseline.measured = true
    s.frozen = hashFrozenPaths(worktree, ["bench.sh", `.ratchet/${run}/config.json`])
    s.approval = { key: "k", atMs: 1 }
    writeState(file, s)
  }
  test("refuses a diff outside the change paths and starts no measurement", async () => {
    const { f, ctx, worktree } = await activate(repo("attempt"), "att1")
    approved(worktree, "att1")
    writeFileSync(join(worktree, "outside.txt"), "x\n")
    const before = launched.length
    const r = await f.tools.get("ratchet_attempt")?.execute("2", { summary: "s", reason: "r" }, undefined, undefined, ctx)
    expect(r?.isError).toBe(true)
    expect(r?.content[0]?.text).toContain("outside.txt")
    expect(launched.length).toBe(before)
  })
  test("commits an in-path change, saves the ref and starts one measurement", async () => {
    const { f, ctx, worktree } = await activate(repo("attempt2"), "att2")
    approved(worktree, "att2")
    writeFileSync(join(worktree, "src", "a.txt"), "2\n")
    const before = launched.length
    const r = await f.tools.get("ratchet_attempt")?.execute("2", { summary: "bump", reason: "r" }, undefined, undefined, ctx)
    expect(r?.isError).not.toBe(true)
    expect(launched.length).toBe(before + 1)
    expect(git(worktree, "rev-parse", "refs/ratchet/att2/attempts/v1")).toHaveLength(40)
    expect(readState(statePath(worktree, "att2"))?.pending?.variant).toBe("v1")
  })
  test("refuses when a frozen file changed after approval", async () => {
    const { f, ctx, worktree } = await activate(repo("attempt3"), "att3")
    approved(worktree, "att3")
    writeFileSync(join(worktree, "bench.sh"), 'echo "METRIC score=99"\n')
    const r = await f.tools.get("ratchet_attempt")?.execute("2", { summary: "s", reason: "r" }, undefined, undefined, ctx)
    expect(r?.isError).toBe(true)
    expect(r?.content[0]?.text).toContain("bench.sh")
  })
})

describe("ratchet_train_view", () => {
  test("returns train rows only and leaks no test case id or output", async () => {
    const dir = repo("view")
    const { f, ctx, worktree } = await activate(dir, "view1")
    const file = statePath(worktree, "view1")
    const s = readState(file)
    if (!s) throw new Error("no state")
    s.phase = "running"
    s.baseline.measured = true
    s.split = { train: ["tr1", "tr2"], test: ["SECRET-TEST-7"] }
    s.rounds = [
      {
        n: 1, variant: "v1", sha: "x", ref: "r", summary: "tried", reason: "", decision: "revert",
        reasons: ["improved on train only: score"], redacted: ["not kept"], targets: [], guards: [], spendUsd: 0, reruns: 0,
        diffFiles: [], linesAdded: 0, linesRemoved: 0, finishedAtMs: 1,
      },
    ]
    writeState(file, s)
    const base = join(worktree, ".ratchet", "view1", "baseline")
    mkdirSync(join(base, "out", "SECRET-TEST-7", "0"), { recursive: true })
    writeFileSync(join(base, "out", "SECRET-TEST-7", "0", "stdout.log"), "leak\n")
    const row = (c: string, v: number) => JSON.stringify({ case: c, rep: 0, metrics: { score: v }, gates: {}, status: "ok" })
    writeFileSync(join(base, "results.jsonl"), `${row("tr1", 1)}\n${row("tr2", 2)}\n${row("SECRET-TEST-7", 3)}\n`)
    const r = await f.tools.get("ratchet_train_view")?.execute("3", {}, undefined, undefined, ctx)
    const text = r?.content.map((c) => c.text).join("\n") ?? ""
    expect(text).toContain("tr1")
    expect(text).toContain("not kept")
    expect(text).not.toContain("SECRET-TEST-7")
    expect(text).not.toContain("improved on train only")
    expect(JSON.stringify(r?.details ?? {})).not.toContain("SECRET-TEST-7")
  })
})
