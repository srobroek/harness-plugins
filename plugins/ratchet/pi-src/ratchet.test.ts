import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { ApprovalAuthority } from "./authority.ts"
import { addContender, seedFrontier } from "./frontier.ts"
import { runDir } from "./paths.ts"
import { createRatchet, extractCost, isCrewChildLaunch, type RatchetDeps } from "./ratchet.ts"
import { configPath, newState, readState, statePath, writeState } from "./state.ts"
import { hashFrozenInputs } from "./workspace.ts"

setDefaultTimeout(30_000)

type Tool = { name: string; execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean; details?: unknown }> }
type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown

function fakePi() {
  const tools = new Map<string, Tool>()
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
  const handlers = new Map<string, Handler[]>()
  const busHandlers = new Map<string, ((data: unknown) => void)[]>()
  const sentMessages: unknown[] = []
  const userMessages: string[] = []
  const entries: unknown[] = []
  let active: string[] = []
  const pi = {
    registerTool: (t: Tool) => void tools.set(t.name, t),
    registerCommand: (name: string, o: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, o),
    events: {
      on: (event: string, h: (data: unknown) => void) => {
        busHandlers.set(event, [...(busHandlers.get(event) ?? []), h])
        return () => {}
      },
    },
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
  return { pi, tools, commands, handlers, busHandlers, sentMessages, userMessages, entries }
}

const fakeCtx = (cwd: string, entries: unknown[] = [], branch: unknown[] = entries) => ({
  cwd,
  mode: "rpc",
  hasUI: true,
  isIdle: () => true,
  ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => "Approve", input: async () => "", custom: async () => undefined },
  sessionManager: { getEntries: () => entries, getBranch: () => branch },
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
const authority = new ApprovalAuthority()
const deps: RatchetDeps = { authority, inbox: undefined, launch: (job) => {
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

async function activate(dir: string, run: string, extra: Record<string, unknown> = {}) {
  const f = fakePi()
  createRatchet(f.pi as never, { ...deps, worktreeRoot: join(root, `${run}-wt`) })
  const ctx = fakeCtx(dir, f.entries)
  await f.commands.get("ratchet")?.handler("make score higher", ctx)
  const init = await f.tools.get("ratchet_init")?.execute("1", { ...initParams(run), ...extra }, undefined, undefined, ctx)
  if (!init) throw new Error("ratchet_init is not registered")
  const worktree = (init.details as { worktree: string }).worktree
  return { f, ctx, worktree, init }
}

function approved(worktree: string, run: string) {
  const file = statePath(worktree, run)
  const s = readState(file) ?? newState({ run, repo: "", worktree, identity: { root: worktree, gitDir: worktree, gitDirId: "0:0" }, branch: `ratchet/${run}`, baselineSha: git(worktree, "rev-parse", "HEAD"), nowMs: 0 })
  s.phase = "running"
  s.baseline.measured = true
  s.frozen = hashFrozenInputs(worktree, ["bench.sh"], runDir(worktree, run), ["config.json"])
  s.approval = { key: "k", atMs: 1 }
  writeState(file, s)
  // The user's approval lives in the authority, in memory; the state file only records it.
  authority.record(run, { scope: "run", config: JSON.parse(readFileSync(configPath(worktree, run), "utf8")), frozen: s.frozen, split: null, budgets: {}, baselineSha: s.baseline.sha, worktree: { path: s.worktree, identity: s.identity }, packetKey: "k" })
}
describe("tool registration", () => {
  test("no ratchet tool exists until a run is active, then all seven appear", async () => {
    const dir = repo("reg")
    const f = fakePi()
    createRatchet(f.pi as never, deps)
    expect([...f.tools.keys()]).toEqual(["ratchet_command"])
    expect(f.commands.has("ratchet")).toBe(true)
    await f.commands.get("ratchet")?.handler("goal", fakeCtx(dir, f.entries))
    expect([...f.tools.keys()].sort()).toEqual([
      "ratchet_approve",
      "ratchet_attempt",
      "ratchet_command",
      "ratchet_finish",
      "ratchet_init",
      "ratchet_pilot",
      "ratchet_status",
      "ratchet_train_view",
    ])
    expect(f.userMessages.join(" ")).toContain("ratchet")
  })
  test("ratchet_command refuses a start the user did not ask for, then starts one", async () => {
    const dir = repo("cmd")
    const f = fakePi()
    createRatchet(f.pi as never, deps)
    const run = (params: object) => (f.tools.get("ratchet_command") as any).execute("id", params, undefined, undefined, fakeCtx(dir, f.entries))
    const refused = await run({ args: "goal" })
    expect(refused.isError).toBe(true)
    expect(refused.content[0].text).toContain("user_asked")
    expect(f.tools.has("ratchet_init")).toBe(false)
    const started = await run({ args: "goal", user_asked: true })
    expect(started.isError).toBeUndefined()
    expect(f.tools.has("ratchet_init")).toBe(true)
    expect((await run({ args: "status" })).isError).toBe(true) // no active run, and a control word needs no user_asked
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
    expect(await call("write", join(runDir(worktree, "guard1"), "../guard1/state.json"))).toMatchObject({ block: true })
    expect(await call("write", join(runDir(worktree, "guard1"), "pilot", "new.txt"))).toMatchObject({ block: true })
    symlinkSync(runDir(worktree, "guard1"), join(worktree, "link"))
    expect(await call("write", join(worktree, "link", "state.json"))).toMatchObject({ block: true })
    const bash = (command: string) => guard({ type: "tool_call", toolName: "bash", toolCallId: "x", input: { command } }, fakeCtx(worktree))
    expect(await bash(`echo x > ${statePath(worktree, "guard1")}`)).toMatchObject({ block: true })
    expect(await bash("echo x > $(git rev-parse --git-common-dir)/ratchet/guard1/state.json; ls .git/ratchet")).toMatchObject({ block: true })
    expect(await bash("ls src")).toBeUndefined()
    expect(await call("write", join(worktree, "src", "a.txt"))).toBeUndefined()
    expect(await call("read", statePath(worktree, "guard1"))).toBeUndefined()
  })
})

describe("ratchet_attempt", () => {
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
    const base = join(runDir(worktree, "view1"), "baseline")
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

describe("approval after a reload", () => {
  test("a session that starts on an approved run without an approval in memory asks for one, and does not continue by itself", async () => {
    const a = await activate(repo("reload"), "reload1")
    approved(a.worktree, "reload1")
    const f = fakePi()
    createRatchet(f.pi as never, { ...deps, authority: new ApprovalAuthority() })
    const entries = [{ type: "custom", customType: "ratchet-run", data: { run: "reload1", worktree: a.worktree } }]
    for (const h of f.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, fakeCtx(a.worktree, entries))
    const sent = f.sentMessages as { content: string }[]
    expect(sent.some((m) => m.content.includes("approve again"))).toBe(true)
    const settle = f.handlers.get("agent_before_settle")?.[0] as Handler
    expect(await settle({ entries: [] }, fakeCtx(a.worktree))).toBeUndefined()
  })
})

describe("resume", () => {
  test("resuming an idle paused run starts one turn", async () => {
    const { f, ctx, worktree } = await activate(repo("resume2"), "resume2")
    approved(worktree, "resume2")
    const s = readState(statePath(worktree, "resume2"))
    if (!s) throw new Error("no state")
    s.pausedSinceMs = 5
    writeState(statePath(worktree, "resume2"), s)
    await f.commands.get("ratchet")?.handler("resume", ctx)
    const sent = f.sentMessages as { content: string }[]
    expect(sent.filter((m) => m.content.includes("resumed"))).toHaveLength(1)
    expect(readState(statePath(worktree, "resume2"))?.pausedSinceMs).toBeNull()
  })
  test("resuming a run that holds no approval asks for one instead of continuing", async () => {
    const { f, ctx, worktree } = await activate(repo("resume3"), "resume3")
    const s = readState(statePath(worktree, "resume3"))
    if (!s) throw new Error("no state")
    s.phase = "running"
    s.pausedSinceMs = 5
    writeState(statePath(worktree, "resume3"), s)
    await f.commands.get("ratchet")?.handler("resume", ctx)
    const sent = f.sentMessages as { content: string }[]
    expect(sent.some((m) => m.content.includes("approve again"))).toBe(true)
  })
})

describe("wake delivery", () => {
  const wakeState = (worktree: string, run: string) => {
    const s = readState(statePath(worktree, run))
    if (!s) throw new Error("no state")
    s.wake = { id: "w-1", message: "Round 1 KEEP", at: 1 }
    writeState(statePath(worktree, run), s)
  }
  test("an undelivered wake is sent with its id, once, and kept until the session holds it", async () => {
    const { f, worktree } = await activate(repo("wake2"), "wake2")
    approved(worktree, "wake2")
    wakeState(worktree, "wake2")
    const g = fakePi()
    createRatchet(g.pi as never, { ...deps, pollMs: 1_000_000 })
    const entries = [{ type: "custom", customType: "ratchet-run", data: { run: "wake2", worktree } }]
    for (const h of g.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, fakeCtx(worktree, entries))
    expect(g.sentMessages).toHaveLength(1)
    expect((g.sentMessages[0] as { details: { wakeId: string } }).details.wakeId).toBe("w-1")
    // Queued while the agent streams, the message may not be delivered yet: the wake stays saved.
    expect(readState(statePath(worktree, "wake2"))?.wake?.id).toBe("w-1")
    expect(f).toBeDefined()
  })
  test("the final wake of a finished run is still delivered after a restart", async () => {
    const { worktree } = await activate(repo("wake4"), "wake4")
    approved(worktree, "wake4")
    wakeState(worktree, "wake4")
    const s = readState(statePath(worktree, "wake4"))
    if (!s) throw new Error("no state")
    s.phase = "finished"
    writeState(statePath(worktree, "wake4"), s)
    const g = fakePi()
    createRatchet(g.pi as never, { ...deps, pollMs: 1_000_000 })
    const entries = [{ type: "custom", customType: "ratchet-run", data: { run: "wake4", worktree } }]
    for (const h of g.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, fakeCtx(worktree, entries))
    expect(g.sentMessages).toHaveLength(1)
    expect((g.sentMessages[0] as { details: { wakeId: string } }).details.wakeId).toBe("w-1")
  })
  test("a wake that the session history already holds is acknowledged, not sent again", async () => {
    const { worktree } = await activate(repo("wake3"), "wake3")
    approved(worktree, "wake3")
    wakeState(worktree, "wake3")
    const g = fakePi()
    createRatchet(g.pi as never, { ...deps, pollMs: 1_000_000 })
    const entries = [
      { type: "custom", customType: "ratchet-run", data: { run: "wake3", worktree } },
      { type: "custom_message", customType: "ratchet-gate", content: "Round 1 KEEP", details: { wakeId: "w-1" } },
    ]
    for (const h of g.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, fakeCtx(worktree, entries))
    expect(g.sentMessages).toHaveLength(0)
    expect(readState(statePath(worktree, "wake3"))?.wake).toBeNull()
  })
})

describe("tool schema", () => {
  test("ratchet_init offers the final holdout and the pull request setting", async () => {
    const f = fakePi()
    createRatchet(f.pi as never, deps)
    await f.commands.get("ratchet")?.handler("goal", fakeCtx(repo("schema"), f.entries))
    const init = f.tools.get("ratchet_init") as unknown as { parameters: { properties: Record<string, unknown> } }
    expect(Object.keys(init.parameters.properties)).toContain("final_cases")
    expect(JSON.stringify(init.parameters.properties.pr)).toContain("ready")
    expect(JSON.stringify(init.parameters.properties.pr)).toContain("draft")
  })
})

describe("the live Inbox is never reached from a test", () => {
  test("createRatchet without an injected Inbox runner never spawns plannotator: approval falls back to the dialog", async () => {
    const bin = mkdtempSync(join(tmpdir(), "ratchet-fakebin-"))
    const marker = join(bin, "spawned")
    // A stand-in `plannotator` that records that it was started. The guard must keep it from ever running.
    writeExecutable(join(bin, "plannotator"), `#!/bin/sh\ntouch ${marker}\necho "plannotator 0.29.17"\n`)
    const savedPath = process.env.PATH
    const savedGuard = process.env.RATCHET_NO_LIVE_INBOX
    try {
      const dir = repo("nolive")
      const { inbox: _none, ...noInbox } = deps
      const f = fakePi()
      createRatchet(f.pi as never, { ...noInbox, worktreeRoot: join(root, "nolive-wt") })
      const ctx = fakeCtx(dir, f.entries)
      await f.commands.get("ratchet")?.handler("make score higher", ctx)
      const init = await f.tools.get("ratchet_init")?.execute("1", initParams("nolive"), undefined, undefined, ctx)
      if (!init) throw new Error("ratchet_init is not registered")
      const worktree = (init.details as { worktree: string }).worktree
      const file = statePath(worktree, "nolive")
      const s = readState(file)
      if (!s) throw new Error("no state")
      s.pilot = { baselineMeans: { score: 10 }, table: [], at: 0 }
      s.phase = "piloted"
      writeState(file, s)
      process.env.PATH = `${bin}:${savedPath ?? ""}`
      process.env.RATCHET_NO_LIVE_INBOX = "1"
      const out = await f.tools.get("ratchet_approve")?.execute("2", {}, undefined, undefined, ctx)
      expect(out).toBeDefined()
      expect(existsSync(marker)).toBe(false)
    } finally {
      process.env.PATH = savedPath
      if (savedGuard === undefined) delete process.env.RATCHET_NO_LIVE_INBOX
      else process.env.RATCHET_NO_LIVE_INBOX = savedGuard
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

describe("S24: the pi dialog is the default approval channel", () => {
  test("createRatchet without an injected Inbox runner never starts plannotator, even where the live Inbox is allowed", async () => {
    const bin = mkdtempSync(join(tmpdir(), "ratchet-fakebin-"))
    const marker = join(bin, "spawned")
    // A stand-in `plannotator` that records that it was started, then fails so nothing waits on it.
    writeExecutable(join(bin, "plannotator"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`)
    const savedPath = process.env.PATH
    const savedGuard = process.env.RATCHET_NO_LIVE_INBOX
    const savedNodeEnv = process.env.NODE_ENV
    try {
      const dir = repo("dialogdefault")
      const { inbox: _none, ...noInbox } = deps
      const f = fakePi()
      createRatchet(f.pi as never, { ...noInbox, worktreeRoot: join(root, "dialogdefault-wt") })
      const ctx = fakeCtx(dir, f.entries)
      await f.commands.get("ratchet")?.handler("make score higher", ctx)
      const init = await f.tools.get("ratchet_init")?.execute("1", initParams("dialogdefault"), undefined, undefined, ctx)
      if (!init) throw new Error("ratchet_init is not registered")
      const worktree = (init.details as { worktree: string }).worktree
      const file = statePath(worktree, "dialogdefault")
      const s = readState(file)
      if (!s) throw new Error("no state")
      s.pilot = { baselineMeans: { score: 10 }, table: [], at: 0 }
      s.phase = "piloted"
      writeState(file, s)
      // Lift both test guards: only the default wiring may keep plannotator from running.
      process.env.PATH = `${bin}:${savedPath ?? ""}`
      delete process.env.RATCHET_NO_LIVE_INBOX
      process.env.NODE_ENV = "production"
      const out = await f.tools.get("ratchet_approve")?.execute("2", {}, undefined, undefined, ctx)
      expect(out).toBeDefined()
      expect(existsSync(marker)).toBe(false)
    } finally {
      process.env.PATH = savedPath
      if (savedGuard === undefined) delete process.env.RATCHET_NO_LIVE_INBOX
      else process.env.RATCHET_NO_LIVE_INBOX = savedGuard
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = savedNodeEnv
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

describe("726b.2#8: /ratchet finish cancels an open approval question", () => {
  test("an Inbox setup question left open is cancelled by /ratchet finish, so ratchet_approve returns", async () => {
    const dir = repo("openq")
    const reads: number[] = []
    // A fake Inbox whose question is never answered.
    const inbox: RatchetDeps["inbox"] = async (args) => {
      if (args[0] === "--version") return { code: 0, stdout: "plannotator 0.29.17\n", stderr: "" }
      const payload = JSON.parse(args[3] as string) as { body?: string }
      const prompt = /:::question\n(.*)\n/.exec(payload.body ?? "")?.[1] ?? ""
      if (args[2] === "send_message") return { code: 0, stdout: JSON.stringify({ message_id: "m1", thread_id: "t1", replayed: false, cursor: "c0", questions: [{ key: "q-1", kind: "choice", prompt }] }), stderr: "" }
      reads.push(1)
      return { code: 0, stdout: JSON.stringify({ thread: { messages: [{ id: "m1", questions: [{ key: "q-1", kind: "choice", prompt: "", state: "open", message_id: "m1" }] }] }, cursor: "c1" }), stderr: "" }
    }
    const f = fakePi()
    createRatchet(f.pi as never, { ...deps, inbox, worktreeRoot: join(root, "openq-wt") })
    // A pi dialog fallback must not be asked.
    const ctx = { ...fakeCtx(dir, f.entries), ui: { ...fakeCtx(dir, f.entries).ui, select: async () => { throw new Error("no dialog") } } }
    await f.commands.get("ratchet")?.handler("make score higher", ctx)
    const init = await f.tools.get("ratchet_init")?.execute("1", initParams("openq"), undefined, undefined, ctx)
    if (!init) throw new Error("ratchet_init is not registered")
    const worktree = (init.details as { worktree: string }).worktree
    const file = statePath(worktree, "openq")
    const s = readState(file)
    if (!s) throw new Error("no state")
    s.pilot = { baselineMeans: { score: 10 }, table: [], at: 0 }
    s.phase = "piloted"
    writeState(file, s)
    let settled = false
    const approving = f.tools.get("ratchet_approve")?.execute("2", {}, undefined, undefined, ctx).finally(() => {
      settled = true
    })
    for (let i = 0; i < 100 && reads.length === 0; i++) await new Promise((r) => setTimeout(r, 10))
    expect(reads.length).toBeGreaterThan(0)
    expect(settled).toBe(false)
    await f.commands.get("ratchet")?.handler("finish", ctx)
    const out = await Promise.race([approving, new Promise<"hung">((r) => setTimeout(() => r("hung"), 5_000))])
    expect(out).not.toBe("hung")
    expect(launched.some((j) => JSON.stringify(j).includes("openq"))).toBe(false)
    expect(readState(file)?.approval).toBeFalsy()
  })
})

describe("review fixes: analyzer spend", () => {
  // Same shape and arithmetic as pi-subagents' sumResultsCost (src/shared/utils.js), without nested children.
  const sumResultsCost = (results: { usage: { input: number; output: number; cost: number } }[]) => {
    const total = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
    for (const r of results) {
      total.inputTokens += r.usage.input
      total.outputTokens += r.usage.output
      total.costUsd += r.usage.cost
    }
    return total
  }
  test("every assistant message is recorded in the spend ledger, and other messages are not", async () => {
    const dir = repo("usage1")
    const { f, ctx, worktree } = await activate(dir, "usage1")
    approved(worktree, "usage1")
    const turn = (message: Record<string, unknown>) => Promise.all((f.handlers.get("message_end") ?? []).map((h) => h({ type: "message_end", message }, ctx)))
    await turn({ role: "assistant", provider: "p", model: "m", usage: { input: 5, output: 7, cost: { total: 0.25 } } })
    await turn({ role: "toolResult" })
    const ledger = join(runDir(worktree, "usage1"), "spend.jsonl")
    const lines = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].cost_usd).toBe(0.25)
    expect(lines[0].model).toBe("p/m")
  })
  test("a subagent completion result is charged once by run id", async () => {
    const dir = repo("usage2")
    const { f, ctx, worktree } = await activate(dir, "usage2")
    approved(worktree, "usage2")
    const result = (details: Record<string, unknown>) => Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "t", input: { agent: "x", task: "t" }, details }, ctx)))
    await result({ runId: "r1", totalCost: 0.4 })
    await result({ runId: "r1", totalCost: 0.4 })
    await result({ runId: "r2", totalCost: 0.1 })
    const ledger = join(runDir(worktree, "usage2"), "spend.jsonl")
    const lines = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(lines.map((l) => l.cost_usd)).toEqual([0.4, 0.1])
  })
  test("a companion-shaped subagent result (sumResultsCost) is charged and blocks the next attempt", async () => {
    const { f, ctx, worktree } = await activate(repo("usage3"), "usage3", { stop: { max_usd: 1 } })
    approved(worktree, "usage3")
    const totalCost = sumResultsCost([{ usage: { input: 10, output: 20, cost: 0.7 } }, { usage: { input: 1, output: 2, cost: 0.6 } }])
    await Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "t", input: { agent: "x", task: "t" }, details: { runId: "r9", totalCost } }, ctx)))
    const lines = readFileSync(join(runDir(worktree, "usage3"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(lines).toHaveLength(1)
    expect(lines[0].cost_usd).toBeCloseTo(1.3, 9)
    writeFileSync(join(worktree, "src", "a.txt"), "2\n")
    const before = launched.length
    const r = await f.tools.get("ratchet_attempt")?.execute("2", { summary: "s", reason: "r" }, undefined, undefined, ctx)
    expect(r?.isError).toBe(true)
    expect(r?.content[0]?.text).toContain("max_usd")
    expect(launched.length).toBe(before)
  })
  test("an assistant message that crosses the cap blocks its own ratchet_attempt", async () => {
    const { f, ctx, worktree } = await activate(repo("usage4"), "usage4", { stop: { max_usd: 1 } })
    approved(worktree, "usage4")
    await Promise.all((f.handlers.get("message_end") ?? []).map((h) => h({ type: "message_end", message: { role: "assistant", provider: "p", model: "m", usage: { input: 1, output: 1, cost: { total: 1.5 } } } }, ctx)))
    writeFileSync(join(worktree, "src", "a.txt"), "2\n")
    const before = launched.length
    const r = await f.tools.get("ratchet_attempt")?.execute("2", { summary: "s", reason: "r" }, undefined, undefined, ctx)
    expect(r?.isError).toBe(true)
    expect(r?.content[0]?.text).toContain("max_usd")
    expect(launched.length).toBe(before)
  })
  test("a capped deferred finish keeps blocking subagents and charging turns until publication settles", async () => {
    const { f, ctx, worktree } = await activate(repo("pubcap"), "pubcap", { stop: { max_usd: 5 } })
    approved(worktree, "pubcap")
    const file = statePath(worktree, "pubcap")
    // The deferred finish wrote the report and marked the run finished; the holdout and the pull request are still to run.
    const s = readState(file)
    if (!s) throw new Error("no state")
    s.phase = "finished"
    s.publishRequested = true
    writeState(file, s)
    const launch = () => Promise.all((f.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName: "subagent", toolCallId: "tc", input: { agent: "a", task: "t" } }, ctx)))
    const turn = () => Promise.all((f.handlers.get("message_end") ?? []).map((h) => h({ type: "message_end", message: { role: "assistant", provider: "p", model: "m", usage: { input: 1, output: 1, cost: { total: 0.5 } } } }, ctx)))
    const isBlocked = (rs: unknown[]) => rs.some((r) => (r as { block?: boolean } | undefined)?.block === true)
    const ledger = () => {
      try {
        return readFileSync(join(runDir(worktree, "pubcap"), "spend.jsonl"), "utf8").trim().split("\n").filter(Boolean).length
      } catch {
        return 0
      }
    }
    expect(isBlocked(await launch())).toBe(true)
    await turn()
    expect(ledger()).toBe(1)
    // Publication settles: `published` is written and the marker cleared.
    const done = readState(file)
    if (!done) throw new Error("no state")
    done.published = { finalNote: "n", pr: { status: "off", detail: "d" } }
    done.publishRequested = false
    writeState(file, done)
    expect(isBlocked(await launch())).toBe(false)
    await turn()
    expect(ledger()).toBe(1)
  })
  test("a turn that started while publication was pending is charged although publication settled mid-turn", async () => {
    const { f, ctx, worktree } = await activate(repo("pubturn"), "pubturn", { stop: { max_usd: 5 } })
    approved(worktree, "pubturn")
    const file = statePath(worktree, "pubturn")
    const s = readState(file)
    if (!s) throw new Error("no state")
    s.phase = "finished"
    s.publishRequested = true
    writeState(file, s)
    const fire = (name: string, ev: Record<string, unknown>) => Promise.all((f.handlers.get(name) ?? []).map((h) => h(ev, ctx)))
    await fire("turn_start", { type: "turn_start" })
    const done = readState(file)
    if (!done) throw new Error("no state")
    done.published = { finalNote: "n", pr: { status: "off", detail: "d" } }
    done.publishRequested = false
    writeState(file, done)
    await fire("message_end", { type: "message_end", message: { role: "assistant", provider: "p", model: "m", usage: { input: 1, output: 1, cost: { total: 0.5 } } } })
    expect(readFileSync(join(runDir(worktree, "pubturn"), "spend.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
    // The next turn starts after settlement: it is not charged.
    await fire("turn_end", { type: "turn_end" })
    await fire("turn_start", { type: "turn_start" })
    await fire("message_end", { type: "message_end", message: { role: "assistant", provider: "p", model: "m", usage: { input: 1, output: 1, cost: { total: 0.5 } } } })
    expect(readFileSync(join(runDir(worktree, "pubturn"), "spend.jsonl"), "utf8").trim().split("\n")).toHaveLength(1)
  })
  test("a pending analyzer receipt survives a reload and is recorded as unknown spend at finish", async () => {
    const { f, ctx, worktree } = await activate(repo("pendrl"), "pendrl")
    approved(worktree, "pendrl")
    await Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "t", input: { agent: "x", task: "t" }, details: { mode: "single", runId: "bg-r", asyncId: "bg-r", results: [] } }, ctx)))
    expect(readState(statePath(worktree, "pendrl"))?.pendingAnalyzers).toEqual(["bg-r"])
    const g = fakePi()
    createRatchet(g.pi as never, { ...deps, pollMs: 1_000_000 })
    const c2 = fakeCtx(worktree, [{ type: "custom", customType: "ratchet-run", data: { run: "pendrl", worktree } }])
    for (const h of g.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, c2)
    const fin = await g.tools.get("ratchet_finish")?.execute("3", {}, undefined, undefined, c2)
    expect(readFileSync((fin?.details as { report: string } | undefined)?.report ?? "", "utf8")).toContain("WARNING: the cost of analyzer run bg-r")
    expect(readState(statePath(worktree, "pendrl"))?.unknownSpend).toEqual(["bg-r"])
    // Its completion settles the persisted id.
    for (const h of g.busHandlers.get("subagent:async-complete") ?? []) h({ runId: "bg-r", totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 0.4 } })
    expect(readState(statePath(worktree, "pendrl"))?.pendingAnalyzers ?? []).toEqual([])
    expect(readFileSync(join(runDir(worktree, "pendrl"), "spend.jsonl"), "utf8")).toContain("0.4")
  })
  test("a finished run accepts no new analyzer receipt and no unowned completion", async () => {
    const { f, ctx, worktree } = await activate(repo("pendfn"), "pendfn")
    approved(worktree, "pendfn")
    const file = statePath(worktree, "pendfn")
    const s = readState(file)
    if (!s) throw new Error("no state")
    s.phase = "finished"
    s.published = { finalNote: "n", pr: { status: "off", detail: "d" } }
    writeState(file, s)
    const tr = (details: Record<string, unknown>) => Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "t", input: { agent: "x", task: "t" }, details }, ctx)))
    await tr({ mode: "single", runId: "bg-x", asyncId: "bg-x", results: [] })
    await tr({ runId: "fg-x", totalCost: 0.4 })
    for (const h of f.busHandlers.get("subagent:async-complete") ?? []) h({ runId: "bg-y", totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 0.4 } })
    expect(readState(file)?.pendingAnalyzers ?? []).toEqual([])
    expect(existsSync(join(runDir(worktree, "pendfn"), "spend.jsonl"))).toBe(false)
  })
  test("a background analyzer pending at finish is recorded as unknown spend, and its late cost still reaches the ledger", async () => {
    const { f, ctx, worktree } = await activate(repo("pendfin"), "pendfin")
    approved(worktree, "pendfin")
    await Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "t", input: { agent: "x", task: "t" }, details: { mode: "single", runId: "bg-f", asyncId: "bg-f", results: [] } }, ctx)))
    const fin = await f.tools.get("ratchet_finish")?.execute("3", {}, undefined, undefined, ctx)
    const report = readFileSync((fin?.details as { report: string } | undefined)?.report ?? "", "utf8")
    expect(report).toContain("WARNING: the cost of analyzer run bg-f")
    for (const h of f.busHandlers.get("subagent:async-complete") ?? []) h({ runId: "bg-f", totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 0.4 } })
    const lines = readFileSync(join(runDir(worktree, "pendfin"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(lines.map((l) => l.cost_usd)).toEqual([0.4])
    expect(readState(statePath(worktree, "pendfin"))?.unknownSpend).toEqual(["bg-f"])
  })
  describe("background analyzer", () => {
    const receipt = (f: ReturnType<typeof fakePi>, ctx: unknown, id: string) =>
      Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "t", input: { agent: "x", task: "t" }, details: { mode: "single", runId: id, asyncId: id, results: [] } }, ctx)))
    const complete = (f: ReturnType<typeof fakePi>, data: Record<string, unknown>) => {
      for (const h of f.busHandlers.get("subagent:async-complete") ?? []) h(data)
    }
    const attempt = (f: ReturnType<typeof fakePi>, ctx: unknown) => f.tools.get("ratchet_attempt")?.execute("2", { summary: "s", reason: "r" }, undefined, undefined, ctx)
    test("a launch receipt blocks attempts until the completion event, which charges once", async () => {
      const { f, ctx, worktree } = await activate(repo("bg1"), "bg1", { stop: { max_usd: 5 } })
      approved(worktree, "bg1")
      await receipt(f, ctx, "bg-1")
      writeFileSync(join(worktree, "src", "a.txt"), "2\n")
      const before = launched.length
      const refused = await attempt(f, ctx)
      expect(refused?.isError).toBe(true)
      expect(refused?.content[0]?.text).toContain("async: false")
      expect(launched.length).toBe(before)
      complete(f, { runId: "bg-1", totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 0.4 } })
      complete(f, { runId: "bg-1", totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 0.4 } })
      const lines = readFileSync(join(runDir(worktree, "bg1"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines.map((l) => l.cost_usd)).toEqual([0.4])
      const ok = await attempt(f, ctx)
      expect(ok?.content[0]?.text).not.toContain("background analyzer")
    })
    test("a completion that crosses the cap blocks the next attempt", async () => {
      const { f, ctx, worktree } = await activate(repo("bg2"), "bg2", { stop: { max_usd: 1 } })
      approved(worktree, "bg2")
      await receipt(f, ctx, "bg-2")
      complete(f, { runId: "bg-2", totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 1.3 } })
      writeFileSync(join(worktree, "src", "a.txt"), "2\n")
      const before = launched.length
      const r = await attempt(f, ctx)
      expect(r?.isError).toBe(true)
      expect(r?.content[0]?.text).toContain("max_usd")
      expect(launched.length).toBe(before)
    })
    test("a failed run releases the block and still charges what it reports", async () => {
      const { f, ctx, worktree } = await activate(repo("bg3"), "bg3", { stop: { max_usd: 1 } })
      approved(worktree, "bg3")
      await receipt(f, ctx, "bg-3")
      complete(f, { runId: "bg-3", success: false, totalCost: 2 })
      writeFileSync(join(worktree, "src", "a.txt"), "2\n")
      const r = await attempt(f, ctx)
      expect(r?.content[0]?.text).toContain("max_usd")
      expect(r?.content[0]?.text).not.toContain("background analyzer")
    })
    test("a workflow completion with only results[].usage.cost is charged", async () => {
      const { f, ctx, worktree } = await activate(repo("bg4"), "bg4", { stop: { max_usd: 1 } })
      approved(worktree, "bg4")
      await receipt(f, ctx, "bg-4")
      const usage = (cost: number) => ({ input: 1, output: 1, cost })
      complete(f, { runId: "bg-4", success: true, results: [{ agent: "a", usage: usage(0.5), children: [{ usage: usage(0.3) }] }, { agent: "b", usage: usage(0.5) }] })
      const lines = readFileSync(join(runDir(worktree, "bg4"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines).toHaveLength(1)
      expect(lines[0].cost_usd).toBeCloseTo(1.3, 9)
      expect(readState(statePath(worktree, "bg4"))?.unknownSpend ?? []).toEqual([])
      writeFileSync(join(worktree, "src", "a.txt"), "2\n")
      const r = await attempt(f, ctx)
      expect(r?.isError).toBe(true)
      expect(r?.content[0]?.text).toContain("max_usd")
    })
    test("a stale-reconciler failure with no cost fields makes a capped run refuse the next launch", async () => {
      const { f, ctx, worktree } = await activate(repo("bg5"), "bg5", { stop: { max_usd: 1 } })
      approved(worktree, "bg5")
      await receipt(f, ctx, "bg-5")
      complete(f, { runId: "bg-5", success: false, state: "failed", summary: "runner died before writing its result" })
      expect(readState(statePath(worktree, "bg5"))?.unknownSpend).toEqual(["bg-5"])
      writeFileSync(join(worktree, "src", "a.txt"), "2\n")
      const before = launched.length
      const r = await attempt(f, ctx)
      expect(r?.isError).toBe(true)
      expect(r?.content[0]?.text).toContain("bg-5")
      expect(r?.content[0]?.text).toContain("max_usd")
      expect(launched.length).toBe(before)
    })
    test("unknown spend without a cap does not block, and the report warns", async () => {
      const { f, ctx, worktree } = await activate(repo("bg6"), "bg6")
      approved(worktree, "bg6")
      await receipt(f, ctx, "bg-6")
      complete(f, { runId: "bg-6", success: false })
      const fin = await f.tools.get("ratchet_finish")?.execute("3", {}, undefined, undefined, ctx)
      const report = readFileSync((fin?.details as { report: string } | undefined)?.report ?? "", "utf8")
      expect(report).toContain("WARNING")
      expect(report).toContain("bg-6")
    })
    test("a late completion after a run switch charges the run that saw the receipt", async () => {
      const { f, ctx, worktree } = await activate(repo("bg7"), "bg7", { stop: { max_usd: 5 } })
      approved(worktree, "bg7")
      await receipt(f, ctx, "bg-7")
      const second = await f.tools.get("ratchet_init")?.execute("9", { ...initParams("bg7b"), stop: { max_usd: 5 } }, undefined, undefined, ctx)
      expect(second?.isError).toBeUndefined()
      const other = (second?.details as { worktree: string } | undefined)?.worktree ?? ""
      complete(f, { runId: "bg-7", totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 0.9 } })
      const lines = readFileSync(join(runDir(worktree, "bg7"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines.map((l) => l.cost_usd)).toEqual([0.9])
      expect(() => readFileSync(join(runDir(other, "bg7b"), "spend.jsonl"), "utf8")).toThrow()
    })
  })
  describe("subagent calls under a cap", () => {
    const call = (f: ReturnType<typeof fakePi>, ctx: unknown, input: unknown) =>
      Promise.all((f.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName: "subagent", toolCallId: "tc", input }, ctx)))
    const blocked = (rs: unknown[]) => rs.some((r) => (r as { block?: boolean } | undefined)?.block === true)
    const launches: [string, unknown][] = [
      ["agent and task", { agent: "a", task: "t" }],
      ["tasks", { tasks: [{ agent: "a", task: "t" }] }],
      ["chain", { chain: [{ agent: "a", task: "t" }] }],
      ["workflow", { workflow: "w" }],
      ["options.script", { options: { script: "export default 1" } }],
      ["options.script with action status", { action: "status", options: { script: "export default 1" } }],
      ["null action with an agent", { action: "null", agent: "a", task: "t" }],
      ["resume", { action: "resume", id: "r" }],
      ["steer", { action: "steer", id: "r", message: "m" }],
      ["an unknown agent name", { agent: "no-such-agent", task: "t" }],
    ]
    test.each(launches)("a capped run blocks %s and marks no unknown spend", async (_n, input) => {
      const id = `cb-${launches.findIndex(([n]) => n === _n)}`
      const { f, ctx, worktree } = await activate(repo(id), id, { stop: { max_usd: 5 } })
      approved(worktree, id)
      const rs = await call(f, ctx, input)
      expect(blocked(rs)).toBe(true)
      expect((rs[0] as { reason: string }).reason).toContain("max_usd")
      expect(readState(statePath(worktree, id))?.unknownSpend ?? []).toEqual([])
    })
    test("options.action is rejected by pi-subagents, so a capped run does not allow it", async () => {
      const { f, ctx, worktree } = await activate(repo("cn1"), "cn1", { stop: { max_usd: 5 } })
      approved(worktree, "cn1")
      expect(blocked(await call(f, ctx, { agent: "reviewer", options: { action: "status" } }))).toBe(true)
      expect(blocked(await call(f, ctx, { options: { action: "list" } }))).toBe(true)
    })
    test("an error result marks no unknown spend, and a successful launch without a cost does", async () => {
      const { f, ctx, worktree } = await activate(repo("cn2"), "cn2", { stop: { max_usd: 5 } })
      approved(worktree, "cn2")
      const res = (extra: Record<string, unknown>) => Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "tc", input: { agent: "a", task: "t" }, details: {}, ...extra }, ctx)))
      await res({ isError: true })
      expect(readState(statePath(worktree, "cn2"))?.unknownSpend ?? []).toEqual([])
      await res({ isError: false })
      expect(readState(statePath(worktree, "cn2"))?.unknownSpend ?? []).toEqual(["tc"])
    })
    test("an uncapped options.script workflow is charged its aggregate, else marked for the WARNING", async () => {
      const { f, ctx, worktree } = await activate(repo("cn3"), "cn3")
      approved(worktree, "cn3")
      const res = (toolCallId: string, details: Record<string, unknown>) => Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId, input: { options: { script: "export default 1" } }, details }, ctx)))
      await res("s1", { mode: "workflow", runId: "wf-s1", totalCost: { costUsd: 0.3 } })
      await res("s2", { mode: "workflow", runId: "wf-s2" })
      const lines = readFileSync(join(runDir(worktree, "cn3"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines.map((l) => l.cost_usd)).toEqual([0.3])
      expect(readState(statePath(worktree, "cn3"))?.unknownSpend).toEqual(["wf-s2"])
    })
    test("a launch preflighted beside a capped ratchet_init is blocked, in either order, until init executes", async () => {
      const dir = repo("cn4")
      const f = fakePi()
      createRatchet(f.pi as never, { ...deps, worktreeRoot: join(root, "cn4-wt") })
      const ctx = fakeCtx(dir, f.entries)
      await f.commands.get("ratchet")?.handler("goal", ctx)
      const preflight = (toolName: string, input: unknown) => Promise.all((f.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName, toolCallId: toolName, input }, ctx)))
      const init = { ...initParams("cn4"), stop: { max_usd: 5 } }
      // Order 1: init preflight, subagent preflight, init execute.
      expect(blocked(await preflight("ratchet_init", init))).toBe(false)
      expect(blocked(await preflight("subagent", { agent: "a", task: "t" }))).toBe(true)
      expect(blocked(await preflight("subagent", { action: "status" }))).toBe(false)
      await f.tools.get("ratchet_init")?.execute("1", init, undefined, undefined, ctx)
      // Order 2: the assistant message lists the launch first, so only message_end sees the init.
      const g = fakePi()
      createRatchet(g.pi as never, { ...deps, worktreeRoot: join(root, "cn4b-wt") })
      const ctx2 = fakeCtx(repo("cn4b"), g.entries)
      await g.commands.get("ratchet")?.handler("goal", ctx2)
      for (const h of g.handlers.get("message_end") ?? []) await h({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "subagent", arguments: {} }, { type: "toolCall", name: "ratchet_init", arguments: { ...initParams("cn4b"), stop: { max_usd: 5 } } }] } }, ctx2)
      const rs = await Promise.all((g.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName: "subagent", toolCallId: "x", input: { agent: "a", task: "t" } }, ctx2)))
      expect(blocked(rs)).toBe(true)
      // The next turn ends: nothing stays blocked when init never ran.
      for (const h of g.handlers.get("turn_end") ?? []) await h({ type: "turn_end" }, ctx2)
      const rs2 = await Promise.all((g.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName: "subagent", toolCallId: "x", input: { agent: "a", task: "t" } }, ctx2)))
      expect(blocked(rs2)).toBe(false)
    })
    test("an uncapped ratchet_init beside a launch does not block it", async () => {
      const f = fakePi()
      createRatchet(f.pi as never, { ...deps, worktreeRoot: join(root, "cn5-wt") })
      const ctx = fakeCtx(repo("cn5"), f.entries)
      await f.commands.get("ratchet")?.handler("goal", ctx)
      const preflight = (toolName: string, input: unknown) => Promise.all((f.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName, toolCallId: toolName, input }, ctx)))
      await preflight("ratchet_init", initParams("cn5"))
      expect(blocked(await preflight("subagent", { agent: "a", task: "t" }))).toBe(false)
    })
    test("a reload does not reattach a superseded capped run once the latest run finished", async () => {
      const a = await activate(repo("cr1"), "cr1", { stop: { max_usd: 5 } })
      approved(a.worktree, "cr1")
      const b = await activate(repo("cr2"), "cr2")
      const s = readState(statePath(b.worktree, "cr2"))
      if (!s) throw new Error("no state")
      s.phase = "finished"
      writeState(statePath(b.worktree, "cr2"), s)
      const entries = [
        { type: "custom", customType: "ratchet-run", data: { run: "cr1", worktree: a.worktree } },
        { type: "custom", customType: "ratchet-run", data: { run: "cr2", worktree: b.worktree } },
      ]
      const g = fakePi()
      createRatchet(g.pi as never, { ...deps, pollMs: 1_000_000 })
      const c = fakeCtx(a.worktree, entries)
      for (const h of g.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, c)
      const rs = await Promise.all((g.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName: "subagent", toolCallId: "x", input: { agent: "a", task: "t" } }, c)))
      expect(blocked(rs)).toBe(false)
    })
    test("a reload recovers the capped run on the current branch, not the latest run of an abandoned branch", async () => {
      const a = await activate(repo("cr3"), "cr3", { stop: { max_usd: 5 } })
      approved(a.worktree, "cr3")
      const b = await activate(repo("cr4"), "cr4")
      const s = readState(statePath(b.worktree, "cr4"))
      if (!s) throw new Error("no state")
      s.phase = "finished"
      writeState(statePath(b.worktree, "cr4"), s)
      const entA = { type: "custom", customType: "ratchet-run", data: { run: "cr3", worktree: a.worktree } }
      const entB = { type: "custom", customType: "ratchet-run", data: { run: "cr4", worktree: b.worktree } }
      const g = fakePi()
      createRatchet(g.pi as never, { ...deps, pollMs: 1_000_000 })
      const c = fakeCtx(a.worktree, [entA, entB], [entA])
      for (const h of g.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, c)
      const rs = await Promise.all((g.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName: "subagent", toolCallId: "x", input: { agent: "a", task: "t" } }, c)))
      expect(blocked(rs)).toBe(true)
    })
    test("a successful validate (top-level action with options.script) is not charged", async () => {
      const { f, ctx, worktree } = await activate(repo("cv1"), "cv1")
      approved(worktree, "cv1")
      await Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "v1", input: { action: "validate", options: { script: "export default 1" } }, details: {} }, ctx)))
      expect(readState(statePath(worktree, "cv1"))?.unknownSpend ?? []).toEqual([])
    })
    test.each([{ action: "status" }, { action: "list" }, { action: "guide" }, { action: "doctor" }, { action: "status", options: { view: "x" } }])("a capped run allows %p", async (input) => {
      const id = `ca-${Math.random().toString(36).slice(2, 8)}`
      const { f, ctx, worktree } = await activate(repo(id), id, { stop: { max_usd: 5 } })
      approved(worktree, id)
      expect(blocked(await call(f, ctx, input))).toBe(false)
    })
    test.each(["mcp__kirocrew_core__spawn_run", "mcp__kirocrew_core__spawn_sub_agents", "mcp__kirocrew_core__workflow_run", "mcp__kirocrew_core__task_run"])("a capped run blocks the Crew child launch %s", async (toolName) => {
      const id = `cc-${toolName.split("__")[2]}`
      const { f, ctx, worktree } = await activate(repo(id), id, { stop: { max_usd: 5 } })
      approved(worktree, id)
      const rs = await Promise.all((f.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName, toolCallId: "tc", input: { task: "t" } }, ctx)))
      expect(blocked(rs)).toBe(true)
      expect((rs.find((r) => (r as { block?: boolean } | undefined)?.block) as { reason: string }).reason).toContain("Kiro Crew child")
    })
    test("Crew status tools stay allowed under a cap, and an uncapped run allows a Crew launch", async () => {
      const capped = await activate(repo("cc-s"), "cc-s", { stop: { max_usd: 5 } })
      approved(capped.worktree, "cc-s")
      const crew = (f: ReturnType<typeof fakePi>, ctx: unknown, toolName: string) => Promise.all((f.handlers.get("tool_call") ?? []).map((h) => h({ type: "tool_call", toolName, toolCallId: "tc", input: {} }, ctx)))
      expect(blocked(await crew(capped.f, capped.ctx, "mcp__kirocrew_core__spawn_status"))).toBe(false)
      expect(blocked(await crew(capped.f, capped.ctx, "mcp__kirocrew_core__workflow_status"))).toBe(false)
      const open = await activate(repo("cc-u"), "cc-u")
      approved(open.worktree, "cc-u")
      expect(blocked(await crew(open.f, open.ctx, "mcp__kirocrew_core__spawn_run"))).toBe(false)
    })
    test("isCrewChildLaunch matches Crew child launches only", () => {
      expect(isCrewChildLaunch("mcp__kirocrew_core__spawn_run")).toBe(true)
      expect(isCrewChildLaunch("mcp__kirocrew_core__workflow_rerun_subtree")).toBe(true)
      expect(isCrewChildLaunch("mcp__kirocrew_core__spawn_list")).toBe(false)
      expect(isCrewChildLaunch("mcp__other__spawn_run")).toBe(false)
      expect(isCrewChildLaunch("spawn_run")).toBe(false)
    })
    // Invariant: every Kiro Crew tool that starts or wakes a model turn outside this session is a launch. From the
    // Crew tool docs: spawn_steer and session_send hand a live child or peer more work, workflow_author runs an
    // author model, and cron_add, cron_trigger and cron_resume start scheduled agent turns.
    test.each([
      "mcp__kirocrew_core__spawn_steer",
      "mcp__kirocrew_core__workflow_author",
      "mcp__kirocrew_sessions__session_send",
      "mcp__kirocrew_cron__cron_add",
      "mcp__kirocrew_cron__cron_trigger",
      "mcp__kirocrew_cron__cron_resume",
    ])("isCrewChildLaunch counts %s as a launch", (toolName) => {
      expect(isCrewChildLaunch(toolName)).toBe(true)
    })
    test.each(["mcp__kirocrew_cron__cron_list", "mcp__kirocrew_cron__cron_pause", "mcp__kirocrew_core__spawn_release"])("isCrewChildLaunch does not count %s", (toolName) => {
      expect(isCrewChildLaunch(toolName)).toBe(false)
    })
    test("an uncapped run allows a launch and charges its reported cost", async () => {
      const { f, ctx, worktree } = await activate(repo("nocap"), "nocap")
      approved(worktree, "nocap")
      expect(blocked(await call(f, ctx, { agent: "a", task: "t" }))).toBe(false)
      await Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "tc", input: { agent: "a", task: "t" }, details: { mode: "single", runId: "u-1", totalCost: { costUsd: 0.2 }, results: [] } }, ctx)))
      const lines = readFileSync(join(runDir(worktree, "nocap"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines.map((l) => l.cost_usd)).toEqual([0.2])
    })
  })
  describe("fail-closed spend contract", () => {
    const result = (f: ReturnType<typeof fakePi>, ctx: unknown, input: unknown, details: Record<string, unknown>) =>
      Promise.all((f.handlers.get("tool_result") ?? []).map((h) => h({ type: "tool_result", toolName: "subagent", toolCallId: "tc", input, details }, ctx)))
    const complete = (f: ReturnType<typeof fakePi>, data: Record<string, unknown>) => {
      for (const h of f.busHandlers.get("subagent:async-complete") ?? []) h(data)
    }
    const usage = (cost: number) => ({ input: 1, output: 1, cost })
    test("a status call returning an empty results array is not a launch", async () => {
      const { f, ctx, worktree } = await activate(repo("fc1"), "fc1", { stop: { max_usd: 1 } })
      approved(worktree, "fc1")
      await result(f, ctx, { action: "status" }, { mode: "single", results: [] })
      expect(readState(statePath(worktree, "fc1"))?.unknownSpend ?? []).toEqual([])
    })
    test("an awaited child notice is ignored and its priced parent is charged once without a mark", async () => {
      const { f, ctx, worktree } = await activate(repo("fc2"), "fc2")
      approved(worktree, "fc2")
      await result(f, ctx, { agent: "a", task: "t" }, { mode: "single", runId: "wf-1", asyncId: "wf-1", results: [] })
      complete(f, { id: "child-1", runId: "child-1", mode: "single", awaitedByWorkflow: true, parentWorkflowRunId: "wf-1" })
      expect(readState(statePath(worktree, "fc2"))?.unknownSpend ?? []).toEqual([])
      complete(f, { runId: "wf-1", success: true, totalCost: { inputTokens: 1, outputTokens: 1, costUsd: 0.4 } })
      const lines = readFileSync(join(runDir(worktree, "fc2"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines.map((l) => l.cost_usd)).toEqual([0.4])
      expect(readState(statePath(worktree, "fc2"))?.unknownSpend ?? []).toEqual([])
    })
    test("without a cap a workflow's reported cost is charged best-effort without a mark", async () => {
      const { f, ctx, worktree } = await activate(repo("fc3"), "fc3")
      approved(worktree, "fc3")
      await result(f, ctx, { workflow: "w" }, { mode: "workflow", runId: "wf-2", asyncId: "wf-2", results: [] })
      complete(f, { runId: "wf-2", success: true, results: [{ agent: "a", usage: usage(0.4) }] })
      expect(readState(statePath(worktree, "fc3"))?.unknownSpend ?? []).toEqual([])
      const lines = readFileSync(join(runDir(worktree, "fc3"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines.map((l) => l.cost_usd)).toEqual([0.4])
    })
    test("a foreground single agent with a verified total cost is charged without a mark", async () => {
      const { f, ctx, worktree } = await activate(repo("fc4"), "fc4", { stop: { max_usd: 1 } })
      approved(worktree, "fc4")
      await result(f, ctx, { agent: "a", task: "t" }, { mode: "single", runId: "fg-1", results: [{ usage: usage(0.3) }], totalCost: { inputTokens: 2, outputTokens: 2, costUsd: 0.5 } })
      expect(readState(statePath(worktree, "fc4"))?.unknownSpend ?? []).toEqual([])
      const lines = readFileSync(join(runDir(worktree, "fc4"), "spend.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(lines.map((l) => l.cost_usd)).toEqual([0.5])
    })
    test("without a cap an unpriced analyzer is marked, and the next attempt still launches", async () => {
      const { f, ctx, worktree } = await activate(repo("fc5"), "fc5")
      approved(worktree, "fc5")
      await result(f, ctx, { agent: "a", task: "t" }, { mode: "single", runId: "fg-2", results: [] })
      expect(readState(statePath(worktree, "fc5"))?.unknownSpend).toEqual(["fg-2"])
      writeFileSync(join(worktree, "src", "a.txt"), "2\n")
      const before = launched.length
      const r = await f.tools.get("ratchet_attempt")?.execute("2", { summary: "s", reason: "r" }, undefined, undefined, ctx)
      expect(r?.isError).toBeUndefined()
      expect(launched.length).toBe(before + 1)
    })
  })
  describe("extractCost", () => {
    test("prefers the aggregate, falls back to nested usage, and is undefined without either", () => {
      expect(extractCost({ totalCost: { costUsd: 0.2 }, results: [{ usage: { cost: 9 } }] })).toBe(0.2)
      expect(extractCost({ totalCost: 0.3 })).toBe(0.3)
      expect(extractCost({ results: [{ usage: { cost: 0.1 }, steps: [{ usage: { cost: 0.2 } }] }] })).toBeCloseTo(0.3, 9)
      expect(extractCost({ results: [] })).toBeUndefined()
      expect(extractCost({ success: false })).toBeUndefined()
      expect(extractCost({ totalCost: { costUsd: 0 } })).toBe(0)
    })
  })
})

describe("a live publication", () => {
  test("blocks ratchet_init, and a shutdown stops it before any push or forge call", async () => {
    const calls: string[][] = []
    const runCmd: RatchetDeps["runCmd"] = (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "git@github.com:o/r.git\n", stderr: "" }
    }
    const f = fakePi()
    createRatchet(f.pi as never, { ...deps, runCmd, worktreeRoot: join(root, "pubhold-wt") })
    const dir = repo("pubhold")
    const ctx = fakeCtx(dir, f.entries)
    await f.commands.get("ratchet")?.handler("make score higher", ctx)
    const init = await f.tools.get("ratchet_init")?.execute("1", { ...initParams("pubhold"), final_cases: ["f1"] }, undefined, undefined, ctx)
    if (!init) throw new Error("ratchet_init is not registered")
    const worktree = (init.details as { worktree: string }).worktree
    approved(worktree, "pubhold")
    // A kept change: the holdout has something to measure, and its launch never completes, so it stays open.
    writeFileSync(join(worktree, "src", "a.txt"), "2\n")
    git(worktree, "commit", "-q", "-am", "v1")
    const file = statePath(worktree, "pubhold")
    const s = readState(file)
    if (!s) throw new Error("no state")
    s.best = { variant: "v1", sha: git(worktree, "rev-parse", "HEAD") }
    writeState(file, s)
    const finish = f.tools.get("ratchet_finish")?.execute("2", {}, undefined, undefined, ctx)
    await new Promise((r) => setTimeout(r, 100))
    const refused = await f.tools.get("ratchet_init")?.execute("3", initParams("pubhold2"), undefined, undefined, ctx)
    expect(refused?.isError).toBe(true)
    expect(refused?.content[0]?.text).toContain("run pubhold is publishing; wait for it or /reload to interrupt it")
    const before = calls.length
    await Promise.all((f.handlers.get("session_shutdown") ?? []).map((h) => h({ type: "session_shutdown" }, ctx)))
    await finish
    expect(calls.slice(before).filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
    expect(calls.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
  })

  test("a deferred frontier publication (finish asked during the re-measurement) waiting on the pick blocks ratchet_init, and a shutdown stops it: no push, no forge call", async () => {
    const calls: string[][] = []
    const runCmd: RatchetDeps["runCmd"] = (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: cmd === "gh" ? "https://github.com/o/r/pull/5\n" : "git@github.com:o/r.git\n", stderr: "" }
    }
    const f = fakePi()
    createRatchet(f.pi as never, { ...deps, runCmd, pollMs: 20, worktreeRoot: join(root, "pickhold-wt") })
    const dir = repo("pickhold")
    let asked = 0
    const ctx = { ...fakeCtx(dir, f.entries), ui: { ...fakeCtx(dir).ui, select: () => {
      asked++
      return new Promise<string>(() => {})
    } } }
    await f.commands.get("ratchet")?.handler("make score higher", ctx)
    const metrics = [{ name: "score", role: "target", direction: "higher" }, { name: "size", role: "target", direction: "lower" }]
    const init = await f.tools.get("ratchet_init")?.execute("1", { ...initParams("pickhold"), policy: "frontier", metrics, pr: "ready" }, undefined, undefined, ctx)
    if (!init) throw new Error("ratchet_init is not registered")
    const worktree = (init.details as { worktree: string }).worktree
    approved(worktree, "pickhold")
    const file = statePath(worktree, "pickhold")
    const s = readState(file)
    if (!s) throw new Error("no state")
    const frontier = seedFrontier(s.baseline.sha, [10, -100], 1)
    addContender(frontier, { cap: 5, parent: "least-explored", remeasureEvery: 5, banditMinChildren: 2 }, { variant: "v1", sha: s.baseline.sha, values: [20, -150], round: 1 })
    frontier.roundsSinceRemeasure = 1
    s.frontier = frontier
    writeState(file, s)
    // The finish waits for the re-measurement: the publication starts from the adapter's wake poll, through `publishers`.
    const before = launched.length
    const finish = await f.tools.get("ratchet_finish")?.execute("2", {}, undefined, undefined, ctx)
    expect(finish?.content[0]?.text).toContain("Re-measuring")
    const spec = launched[before] as { doneFile: string; id: string }
    for (const arm of readState(file)?.pending?.arms ?? []) {
      const rows = [0, 1, 2].map((rep) => ({ case: "default", rep, metrics: arm.variant.startsWith("baseline") ? { score: 10, size: 100 } : { score: 20, size: 150 }, gates: {}, status: "ok" }))
      mkdirSync(join(runDir(worktree, "pickhold"), arm.variant), { recursive: true })
      writeFileSync(join(runDir(worktree, "pickhold"), arm.variant, "results.jsonl"), rows.map((x) => `${JSON.stringify(x)}
`).join(""))
    }
    writeFileSync(spec.doneFile, JSON.stringify({ id: spec.id, ok: true, launched: 1, stopped: false, issues: [], finishedAtMs: Date.now() }))
    for (let i = 0; i < 100 && asked === 0; i++) await new Promise((r) => setTimeout(r, 50))
    expect(asked).toBe(1)
    // 726b.2#14: a re-attach makes `active` a fresh Run that is not publishing, so only `publishers` can still block init and stop the flight.
    await Promise.all((f.handlers.get("session_start") ?? []).map((h) => h({ type: "session_start" }, ctx)))
    const refused = await f.tools.get("ratchet_init")?.execute("3", initParams("pickhold2"), undefined, undefined, ctx)
    expect(refused?.isError).toBe(true)
    expect(refused?.content[0]?.text).toContain("run pickhold is publishing")
    await Promise.all((f.handlers.get("session_shutdown") ?? []).map((h) => h({ type: "session_shutdown" }, ctx)))
    await new Promise((r) => setTimeout(r, 200))
    expect(calls.filter((c) => c[1] === "push" || c[0] === "gh")).toEqual([])
    expect(readState(file)?.published).toBeUndefined()
    expect(readState(file)?.publishRequested).toBeFalsy()
  })
})
