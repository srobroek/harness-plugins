import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { MODE_REGISTER_EVENT } from "@srobroek/opencode-lib/pi-mode-registry"
import { piAgentDir, withPiAgentDir } from "@srobroek/opencode-lib/testing"
import { setSpawnForTests } from "../opencode/src/setup.ts"
import { ANALYZE_NOTE, IMPLEMENT_REDIRECT, IMPLEMENT_ROUTE } from "../opencode/src/skills.ts"
import { MESSAGE_TYPE, WORKFLOW_SECTION } from "./routes.ts"
import { type SpeckitPiDeps, setupSpeckitPi } from "./speckit-beads.ts"

const root = realpathSync(mkdtempSync(join(tmpdir(), "speckit-beads-pi-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A repository with `.specify/`, and one without. */
const speckit = join(root, "speckit")
const plain = join(root, "plain")
for (const dir of [join(speckit, ".specify"), join(speckit, ".git"), plain]) mkdirSync(dir, { recursive: true })

type Handler = (event: unknown, ctx: unknown) => unknown

/** Load the extension with `options` under the `speckit-beads` key of a fresh `settings.json`. */
function load(options: Record<string, unknown> = {}, deps: Partial<SpeckitPiDeps> = {}) {
  const settingsPath = join(piAgentDir(root, { defaultModel: "m", "speckit-beads": options }), "settings.json")
  const handlers = new Map<string, Handler[]>()
  const tools = new Map<string, ToolDefinition>()
  const probes: string[] = []
  const messages: unknown[] = []
  const emitted: { event: string; data: unknown }[] = []
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: () => undefined,
    sendMessage: (message: unknown, options: unknown) => messages.push({ message, options }),
    events: { on: () => undefined, emit: (event: string, data: unknown) => emitted.push({ event, data }) },
  } as unknown as ExtensionAPI
  setupSpeckitPi(pi, {
    settingsPath,
    probe: async (dir) => {
      probes.push(dir)
      return true
    },
    ...deps,
  })
  const notices: string[] = []
  const confirms: string[] = []
  const ui = { idle: true, approve: true }
  const ctxFor = (cwd: string) => ({
    cwd,
    hasUI: true,
    isIdle: () => ui.idle,
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async (_title: string, message: string) => {
        confirms.push(message)
        return ui.approve
      },
    },
  })
  const emit = async (name: string, event: unknown, cwd = speckit) => {
    let last: unknown
    for (const handler of handlers.get(name) ?? []) last = (await handler(event, ctxFor(cwd))) ?? last
    return last
  }
  const execute = (name: string, params: unknown, cwd = speckit) =>
    tools.get(name)?.execute("call_1", params as never, new AbortController().signal, undefined, ctxFor(cwd) as never) as Promise<{
      content: { text: string }[]
      details: Record<string, unknown>
    }>
  return { handlers, tools, probes, notices, messages, emitted, emit, execute, settingsPath, ui, confirms }
}

const agentStart = () => ({ type: "before_agent_start", messageType: "user", prompt: "x", systemPromptOptions: { sections: {} as Record<string, string> } })

const typed = { type: "input", text: "/speckit.implement", source: "interactive" }
const start = { action: "start", parent: "run.implement" }
const ledgerDeps = { watchLedger: async () => join(root, ".beads"), verifyStep: async () => undefined }

function timer() {
  const state: { tick?: () => Promise<void> } = {}
  return {
    state,
    defer: (callback: () => Promise<void>) => {
      state.tick = callback
      return () => {
        state.tick = undefined
      }
    },
  }
}

describe("readiness watch", () => {
  test("starts only for a typed implement request, a verified step and a confirmed scope, then stays quiet until work appears", async () => {
    const { state, defer } = timer()
    let ready: string[] = []
    const { execute, emit, messages, confirms } = load({}, {
      ...ledgerDeps,
      readyWatch: {
        scan: async (scope) => {
          expect(scope).toEqual({ cwd: speckit, ledger: join(root, ".beads"), parent: "run.implement", only: [] })
          return ready
        },
        defer,
      },
    })
    expect((await execute("speckit_watch", start)).details.error).toContain("/speckit.implement")
    await emit("input", typed)
    const first = await execute("speckit_watch", start)
    expect(confirms).toHaveLength(1)
    expect(confirms[0]).toContain("run.implement")
    expect(first.details).toMatchObject({ active: true, available: true, ready: [] })
    expect((await execute("speckit_watch", start)).details.watchId).toBe(first.details.watchId)
    await state.tick?.()
    expect(messages).toEqual([])
    ready = ["work-1"]
    await state.tick?.()
    await state.tick?.()
    expect(messages).toEqual([{
      message: { customType: "speckit-ready", content: expect.stringContaining("work-1"), display: true },
      options: { triggerTurn: true },
    }])
    const late = state.tick
    await emit("session_shutdown", {})
    ready = ["work-2"]
    await late?.()
    expect(messages).toHaveLength(1)
    expect((await execute("speckit_watch", { action: "status", watchId: first.details.watchId })).details).toEqual({ active: false })
  })

  test("a model-only start, an extension-sent command, a declined scope or an unmet prerequisite arms nothing", async () => {
    const scans: string[] = []
    let unmet: string | undefined
    const { execute, emit, ui, confirms } = load({}, {
      ...ledgerDeps,
      verifyStep: async () => unmet,
      readyWatch: { scan: async (scope) => (scans.push(scope.parent), []), defer: timer().defer },
    })
    await emit("input", { ...typed, source: "extension" })
    await emit("input", { ...typed, source: "rpc" })
    expect((await execute("speckit_watch", start)).details.error).toContain("/speckit.implement")
    await emit("input", typed)
    unmet = "Prerequisite gate-1 (gate) is not closed"
    expect((await execute("speckit_watch", start)).details.error).toBe(unmet)
    expect(confirms).toEqual([])
    unmet = undefined
    ui.approve = false
    expect((await execute("speckit_watch", start)).details.error).toContain("did not authorize")
    expect(scans).toEqual([])
    expect((await execute("speckit_watch", { action: "status" })).details).toEqual({ active: false })
    ui.approve = true
    expect((await execute("speckit_watch", { action: "start", parent: "run.implement", only: ["bad id"] })).details.error).toBe("Invalid selected bead ID")
    expect((await execute("speckit_watch", start)).details.active).toBe(true)
  })

  test("the authorization is spent by one start and is lost on stop", async () => {
    const { execute, emit } = load({}, { ...ledgerDeps, readyWatch: { scan: async () => [], defer: timer().defer } })
    await emit("input", typed)
    expect((await execute("speckit_watch", start)).details.active).toBe(true)
    await execute("speckit_watch", { action: "stop" })
    expect((await execute("speckit_watch", start)).details.error).toContain("/speckit.implement")
  })

  test("a different scope needs its own stop and a fresh typed request", async () => {
    const { execute, emit } = load({}, { ...ledgerDeps, readyWatch: { scan: async () => [], defer: timer().defer } })
    await emit("input", typed)
    await execute("speckit_watch", start)
    await emit("input", typed)
    expect((await execute("speckit_watch", { action: "start", parent: "other.implement" })).details.error).toContain("Stop the existing watch")
  })

  /**
   * A host that defers `pi.sendMessage` as Pi does while a settled handler runs: sends queue until
   * `drain()`, which starts the oldest one (Pi's `message_start`), in the order reviewer a5801826 reproduced.
   */
  function host() {
    const { state, defer } = timer()
    const scan = { ready: [] as string[], fail: false }
    const clock = { now: 1_000 }
    const harness = load({}, {
      ...ledgerDeps,
      now: () => clock.now,
      readyWatch: {
        scan: async () => {
          if (scan.fail) throw new Error("scan failed")
          return scan.ready
        },
        defer,
      },
    })
    const delivered: unknown[] = []
    const drain = async () => {
      const next = harness.messages.slice(delivered.length)[0]
      if (next === undefined) return
      delivered.push(next)
      await harness.emit("message_start", { type: "message_start", message: { role: "custom", customType: "speckit-ready" } })
    }
    const settle = async (aborted = false) => {
      for (const handler of harness.handlers.get("agent_settled") ?? [])
        await handler({ type: "agent_settled", aborted }, { cwd: speckit, isIdle: () => harness.ui.idle, hasUI: true })
    }
    const arm = async () => {
      await harness.emit("input", typed)
      return (await harness.execute("speckit_watch", start)).details.watchId as string
    }
    return { ...harness, state, scan, clock, drain, settle, arm }
  }

  test("busy, ready, failed scan, settle, identical successful scan: delivered once, nothing lost", async () => {
    const h = host()
    await h.arm()
    h.ui.idle = false
    h.scan.ready = ["a"]
    await h.state.tick?.()
    h.scan.fail = true
    await h.state.tick?.()
    h.ui.idle = true
    await h.settle()
    expect(h.messages).toEqual([])
    h.scan.fail = false
    await h.state.tick?.()
    expect(h.messages).toHaveLength(1)
    expect(JSON.stringify(h.messages[0])).toContain("a.")
    await h.state.tick?.()
    expect(h.messages).toHaveLength(1)
  })

  test("an ID that a known scan no longer lists drops, and an unknown scan keeps it", async () => {
    const h = host()
    await h.arm()
    h.ui.idle = false
    h.scan.ready = ["a", "b"]
    await h.state.tick?.()
    h.scan.fail = true
    await h.state.tick?.()
    h.scan.fail = false
    h.scan.ready = ["b"]
    h.ui.idle = true
    await h.state.tick?.()
    expect(h.messages).toHaveLength(1)
    const content = (h.messages[0] as { message: { content: string } }).message.content
    expect(content).toContain("b.")
    expect(content).not.toContain("a,")
  })

  test("busy sessions get no send; an aborted settle sends nothing and a normal one sends from the event once", async () => {
    const h = host()
    await h.arm()
    h.ui.idle = false
    h.scan.ready = ["a"]
    await h.state.tick?.()
    await h.settle()
    expect(h.messages).toEqual([])
    h.ui.idle = true
    await h.settle(true)
    expect(h.messages).toEqual([])
    await h.settle()
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0]).toMatchObject({ options: { triggerTurn: true } })
    await h.settle()
    expect(h.messages).toHaveLength(1)
  })

  test("while Pi defers sends, scans coalesce into one wake; a stop before the drain leaves one obsolete wake, then a restarted watch still wakes", async () => {
    const h = host()
    const oldId = await h.arm()
    h.scan.ready = ["a"]
    await h.state.tick?.()
    h.scan.ready = ["a", "b"]
    await h.state.tick?.()
    h.scan.ready = ["a", "b", "c"]
    await h.state.tick?.()
    await h.settle()
    // Three successful scans and a settle, but Pi has not started the first wake: exactly one is submitted.
    expect(h.messages).toHaveLength(1)
    await h.execute("speckit_watch", { action: "stop" })
    const newId = await h.arm()
    expect(newId).not.toBe(oldId)
    h.scan.ready = ["a", "b", "c", "d"]
    await h.state.tick?.()
    await h.settle()
    // The restarted watch's delta waits behind the in-flight wake rather than stacking a second one.
    expect(h.messages).toHaveLength(1)
    expect((await h.execute("speckit_watch", { action: "status", watchId: oldId })).details).toEqual({ active: false })
    await h.drain()
    expect(JSON.stringify(h.messages[0])).toContain(oldId)
    await h.state.tick?.()
    expect(h.messages).toHaveLength(2)
    expect(JSON.stringify(h.messages[1])).toContain(newId)
    expect(JSON.stringify(h.messages[1])).toContain("d.")
    await h.drain()
    h.scan.ready = ["a", "b", "c", "d", "e"]
    await h.state.tick?.()
    expect(h.messages).toHaveLength(3)
  })

  test("a wake Pi discards (failed prompt preflight, no message_start) warns once, never clears the latch, and a reload recovers", async () => {
    const h = host()
    const oldId = await h.arm()
    h.scan.ready = ["a"]
    await h.state.tick?.()
    expect(h.messages).toHaveLength(1)
    // Pi dropped the deferred send: no drain. Later deltas wait and nothing stacks, however long it lasts.
    h.scan.ready = ["a", "b"]
    await h.state.tick?.()
    h.clock.now += 119_000
    await h.state.tick?.()
    expect(h.notices.filter((n) => n.includes("alerts are paused"))).toEqual([])
    h.clock.now += 2_000
    await h.state.tick?.()
    await h.state.tick?.()
    expect(h.notices.filter((n) => n.includes("alerts are paused"))).toHaveLength(1)
    expect(h.notices.join()).toContain("/reload")
    await h.execute("speckit_watch", { action: "stop" })
    await h.arm()
    h.scan.ready = ["a", "b", "c"]
    await h.state.tick?.()
    h.clock.now += 500_000
    await h.state.tick?.()
    expect(h.messages).toHaveLength(1)
    expect((await h.execute("speckit_watch", { action: "status", watchId: oldId })).details).toEqual({ active: false })
    // /reload emits session_shutdown and rebinds fresh state: the next watch wakes again.
    await h.emit("session_shutdown", {})
    await h.arm()
    h.scan.ready = ["a", "b", "c", "d"]
    await h.state.tick?.()
    expect(h.messages).toHaveLength(2)
  })

  test("a session shutdown drops the in-flight latch, so a later session can wake", async () => {
    const h = host()
    await h.arm()
    h.scan.ready = ["a"]
    await h.state.tick?.()
    expect(h.messages).toHaveLength(1)
    await h.emit("session_shutdown", {})
    await h.arm()
    h.scan.ready = ["a", "b"]
    await h.state.tick?.()
    expect(h.messages).toHaveLength(2)
  })
})

describe("registration", () => {
  test("registers tools and lifecycle handlers", () => {
    const { tools, handlers } = load()
    expect([...tools.keys()].sort()).toEqual(["speckit_commit", "speckit_setup", "speckit_start", "speckit_watch"])
    expect([...handlers.keys()].sort()).toEqual(["agent_settled", "before_agent_start", "input", "message_start", "session_shutdown", "session_start", "tool_call", "tool_result"])
    expect(tools.get("speckit_setup")?.promptSnippet).toStartWith("Resumable SpecKit bootstrap")
  })

  test("offers the spec mode to the modes extension", () => {
    const { emitted } = load()
    const offer = emitted.find((entry) => entry.event === MODE_REGISTER_EVENT)?.data as { id: string; role: string } | undefined
    expect(offer?.id).toBe("spec")
    expect(offer?.role).toContain("ask the user directly")
  })

  test("tasksGuard false drops the guard, and a speckit-beads key that is not an object warns", async () => {
    expect(load({ tasksGuard: false }).handlers.has("tool_call")).toBe(false)
    const settingsPath = join(piAgentDir(root, { "speckit-beads": "off" }), "settings.json")
    const broken = load({}, { settingsPath })
    expect(broken.handlers.has("tool_call")).toBe(true)
    await broken.emit("session_start", { type: "session_start" })
    expect(broken.notices).toEqual([`speckit-beads: the "speckit-beads" key in ${settingsPath} is not an object; the defaults apply.`])
  })

  test("reads <agentDir>/settings.json alone: a stale speckit-beads.json and a project's .pi/settings.json are ignored", async () => {
    const keyed = piAgentDir(root, { "speckit-beads": { tasksGuard: false } })
    expect(withPiAgentDir(keyed, () => load({}, { settingsPath: undefined })).handlers.has("tool_call")).toBe(false)
    const stale = piAgentDir(root, { defaultModel: "m" })
    writeFileSync(join(stale, "speckit-beads.json"), JSON.stringify({ tasksGuard: false }))
    const project = join(root, "project")
    mkdirSync(join(project, ".pi"), { recursive: true })
    mkdirSync(join(project, ".specify"))
    writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ "speckit-beads": { tasksGuard: false } }))
    const { emit } = withPiAgentDir(stale, () => load({}, { settingsPath: undefined }))
    const result = (await emit("tool_call", { type: "tool_call", toolCallId: "c", toolName: "write", input: { path: "specs/001-a/tasks.md", content: "x" } }, project)) as {
      block: boolean
      reason: string
    }
    expect(result.block).toBe(true)
    expect(result.reason).toEndWith(`Disable: set "tasksGuard": false under the "speckit-beads" key of ${join(stale, "settings.json")}`)
  })
})

describe("tasks.md guard", () => {
  test("blocks writes, edits and shell writes of tasks.md, including an @ path", async () => {
    const { emit } = load()
    const block = (toolName: string, input: unknown) => emit("tool_call", { type: "tool_call", toolCallId: "c", toolName, input })
    for (const [toolName, input] of [
      ["write", { path: "@specs/001-a/tasks.md", content: "x" }],
      ["edit", { path: join(speckit, "specs/001-a/tasks.md"), edits: [] }],
      ["bash", { command: "echo '- [ ] T1' >> specs/001-a/tasks.md" }],
    ] as const) {
      const result = (await block(toolName, input)) as { block: boolean; reason: string }
      expect(result.block).toBe(true)
      expect(result.reason).toContain("speckit-ledger")
      expect(result.reason).toContain('"tasksGuard": false')
    }
    expect(await block("write", { path: "specs/001-a/spec.md", content: "x" })).toBeUndefined()
    expect(await block("read", { path: "specs/001-a/tasks.md" })).toBeUndefined()
  })

  test("lets the write through where beads is inactive", async () => {
    const { emit } = load({}, { probe: async () => false })
    expect(await emit("tool_call", { toolName: "write", input: { path: "specs/001-a/tasks.md", content: "x" } })).toBeUndefined()
  })
})

describe("command routes", () => {
  test("implement becomes the beads route and taskstoissues is refused", async () => {
    const { emit, notices } = load()
    expect(await emit("input", { type: "input", text: "/speckit.implement", source: "interactive" })).toEqual({
      action: "transform",
      text: IMPLEMENT_ROUTE,
    })
    expect(await emit("input", { type: "input", text: "/speckit.taskstoissues", source: "interactive" })).toEqual({ action: "handled" })
    expect(notices[0]).toContain("taskstoissues turns tasks.md into GitHub issues")
    expect(await emit("input", { type: "input", text: "/speckit.plan", source: "interactive" })).toBeUndefined()
  })

  test("analyze expands unchanged and its run gets the note once", async () => {
    const { emit } = load()
    expect(await emit("input", { type: "input", text: "/speckit.analyze", source: "interactive" })).toBeUndefined()
    expect(await emit("before_agent_start", agentStart())).toEqual({
      message: { customType: MESSAGE_TYPE, content: ANALYZE_NOTE, display: true },
    })
    expect(await emit("before_agent_start", agentStart())).toBeUndefined()
    // Another prompt typed before the analyze run started cancels the note.
    await emit("input", { type: "input", text: "/speckit.analyze", source: "interactive" })
    await emit("input", { type: "input", text: "hello", source: "interactive" })
    expect(await emit("before_agent_start", agentStart())).toBeUndefined()
  })

  test("routes are off where beads is inactive", async () => {
    const { emit } = load({}, { probe: async () => false })
    expect(await emit("input", { type: "input", text: "/speckit.implement", source: "interactive" })).toBeUndefined()
  })

  test("a read of the implement prompt returns the route; other reads are left alone", async () => {
    const { emit, probes } = load()
    const read = (path: string) =>
      emit("tool_result", { type: "tool_result", toolName: "read", input: { path }, content: [{ type: "text", text: "upstream" }], isError: false })
    expect(await read(".pi/prompts/speckit.implement.md")).toEqual({ content: [{ type: "text", text: IMPLEMENT_REDIRECT }] })
    expect(await read("specs/001-a/spec.md")).toBeUndefined()
    expect(probes).toEqual([speckit])
  })
})

describe("workflow section", () => {
  test("goes into each run in a SpecKit workspace, and nowhere else", async () => {
    const { emit } = load()
    const inSpeckit = agentStart()
    await emit("before_agent_start", inSpeckit)
    expect(inSpeckit.systemPromptOptions.sections[WORKFLOW_SECTION]).toStartWith("# SpecKit workflow (srobroek.speckit-beads)")
    const inPlain = agentStart()
    await emit("before_agent_start", inPlain, plain)
    expect(inPlain.systemPromptOptions.sections).toEqual({})
    const off = load({ workflow: false })
    const disabled = agentStart()
    await off.emit("before_agent_start", disabled)
    expect(disabled.systemPromptOptions.sections).toEqual({})
  })

  test("speckit_setup carries it when the run started without it", async () => {
    const { emit, execute } = load()
    const repo = join(root, "fresh")
    mkdirSync(repo)
    // Every setup subprocess succeeds: bd runs and finds a workspace, so no real bd init runs.
    setSpawnForTests(() => ({ exitCode: 0, stdout: "", stderr: "" }))
    try {
      await emit("before_agent_start", agentStart(), repo)
      mkdirSync(join(repo, ".specify"))
      const first = await execute("speckit_setup", { skipSpecify: true }, repo)
      expect(first.details.ok).toBe(true)
      expect(first.content[0]?.text).toContain("# SpecKit workflow")
      await emit("before_agent_start", agentStart(), repo)
      const second = await execute("speckit_setup", { skipSpecify: true }, repo)
      expect(second.content[0]?.text).not.toContain("# SpecKit workflow")
    } finally {
      setSpawnForTests(null)
    }
  })
})

test("speckit_setup refuses an input it does not know, such as a dropped option", async () => {
  const { execute } = load()
  const result = await execute("speckit_setup", { skipFormulas: true })
  expect(result.content[0]?.text.split("\n", 1)[0]).toBe("speckit_setup: unknown input skipFormulas")
  expect(result.details.ok).toBe(false)
})
