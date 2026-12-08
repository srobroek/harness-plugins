import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { NO_WORKAROUND } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { commandResult, type PreflightDeps } from "../shared/preflight.ts"
import type { SliceDeps } from "../shared/slice.ts"
import { BEADS_PI_TOOLS, type BeadsPiDeps, keptAlive, setupBeadsPi } from "./beads.ts"

// The real path: the write gate asks the store of the file a write really lands in, and macOS puts tmpdir behind /var -> /private/var.
const root = realpathSync(mkdtempSync(join(tmpdir(), "beads-pi-")))
// The retired-store tests build real Git repositories and worktrees: the longest (ten linked worktrees)
// took 8.8 s at a load average of 52, against the 5 s default.
setDefaultTimeout(30_000)
const repo = join(root, "repo")
mkdirSync(repo, { recursive: true })
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Tool call ids are unique within a session, as the model's are. */
let callNumber = 0

type Handler = (event: unknown, ctx: unknown) => unknown

/**
 * A fake `pi` that records handlers and tools, and a session context for it. It has no
 * `getActiveTools`/`setActiveTools`, so an extension that touched the user's active list would throw.
 */
function fakePi() {
  const handlers = new Map<string, Handler[]>()
  const tools: ToolDefinition[] = []
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerTool: (tool: ToolDefinition) => tools.push(tool),
  } as unknown as ExtensionAPI
  /** Run every handler for `name` in order, as pi does; the first block wins. */
  const emit = async (name: string, event: unknown, ctx: unknown): Promise<unknown> => {
    let last: unknown
    for (const handler of handlers.get(name) ?? []) {
      last = (await handler(event, ctx)) ?? last
      if ((last as { block?: boolean } | undefined)?.block === true) return last
    }
    return last
  }
  return { pi, tools, emit }
}

type Session = { id: string; file?: string; parentSession?: string; cwd?: string }

function ctxFor(session: Session, notes: string[] = []) {
  return {
    ui: { notify: (message: string) => { notes.push(message) } },
    cwd: session.cwd ?? repo,
    sessionManager: {
      getSessionId: () => session.id,
      getSessionFile: () => session.file,
      getHeader: () => ({ type: "session", id: session.id, cwd: repo, parentSession: session.parentSession }),
    },
  }
}

const ROOT: Session = { id: "root", file: "/s/root.jsonl" }
const CHILD: Session = { id: "child", file: "/s/root/run/child.jsonl", parentSession: "/s/root.jsonl" }
const headers = { "/s/root.jsonl": { id: "root" } } as Record<string, { id: string }>

function setup(deps: BeadsPiDeps = {}) {
  const fake = fakePi()
  setupBeadsPi(fake.pi, {
    env: {},
    pinFor: () => undefined,
    readHeader: (file) => headers[file],
    ...deps,
  })
  const bash = async (command: string, session: Session = ROOT) => {
    const event = { type: "tool_call", toolName: "bash", toolCallId: `call-${callNumber++}`, input: { command } }
    const result = (await fake.emit("tool_call", event, ctxFor(session))) as { block?: boolean; reason?: string } | undefined
    return { result, command: event.input.command, id: event.toolCallId }
  }
  const write = async (path: string, session: Session, toolName = "write") => {
    const event = { type: "tool_call", toolName, toolCallId: `call-${callNumber++}`, input: { path, content: "x" } }
    return (await fake.emit("tool_call", event, ctxFor(session))) as { block?: boolean; reason?: string } | undefined
  }
  return { ...fake, bash, write }
}

describe("tracked Kiro Crew handoff", () => {
  const store = join(root, "crew-store")
  mkdirSync(store)
  const SPAWN = "mcp__kirocrew_core__spawn_run"

  test("a Bead: spawn_run gets the checkpoint brief and a pending receipt naming the event", async () => {
    const f = setup({ pinFor: () => store, verifyProgress: async () => { throw new Error("spawn_run cannot be verified at launch") } })
    const input = { agent: "worker", task: "Bead: proj-123\nFix it" }
    const event = { toolName: SPAWN, toolCallId: "crew-1", input }
    expect(await f.emit("tool_call", event, ctxFor(ROOT))).toBeUndefined()
    const brief = /event ([0-9a-f-]{36})\./.exec(input.task)?.[1]
    expect(brief).toBeDefined()
    const result = await f.emit("tool_result", { ...event, content: [{ type: "text", text: "spawned run r1" }], isError: false }, ctxFor(ROOT)) as
      { content: { text: string }[]; structuredContent: Record<string, string> }
    expect(result.structuredContent).toMatchObject({ handoff: "pending", bead: "proj-123", event: brief ?? "" })
    expect(result.content.map(c => c.text).join("\n")).toContain("spawned run r1")
    expect(result.content.map(c => c.text).join("\n")).toContain(`event ${brief}`)
  })

  test("a malformed Crew assignment warns and keeps the native result", async () => {
    const f = setup({ pinFor: () => store })
    const notes: string[] = []
    for (const [id, input] of [
      ["crew-bad-id", { task: "Bead: ???" }],
      ["crew-many", { task: "Bead: proj-123\nDo it", tasks: ["a", "b"] }],
    ] as const) {
      const event = { toolName: SPAWN, toolCallId: id, input: { ...input } }
      expect(await f.emit("tool_call", event, ctxFor(ROOT, notes))).toBeUndefined()
      expect(await f.emit("tool_result", { ...event, content: [{ type: "text", text: "native" }], isError: false }, ctxFor(ROOT, notes))).toBeUndefined()
    }
    expect(notes).toHaveLength(2)
  })

  test("a spawn_run without a Bead: line is left alone", async () => {
    const f = setup({ pinFor: () => store })
    const input = { task: "Fix it" }
    const event = { toolName: SPAWN, toolCallId: "crew-plain", input }
    expect(await f.emit("tool_call", event, ctxFor(ROOT))).toBeUndefined()
    expect(input.task).toBe("Fix it")
    expect(await f.emit("tool_result", { ...event, content: [], isError: false }, ctxFor(ROOT))).toBeUndefined()
  })

  // Pi's MCP adapter (convertMcpResult) puts the model text in `content` and the whole CallToolResult in
  // `structuredContent`; a codemode script resolves to `structuredContent`. Both views keep the native receipt.
  const NATIVE = "started run r1"
  const mcpEnvelope = (text: string) => ({ content: [{ type: "text", text }], structuredContent: { content: [{ type: "text", text }] } })
  for (const path of [
    { name: "direct tool call", toolCallId: "crew-direct" },
    { name: "codemode tools.<name>", toolCallId: "cm-1/1", parentToolCallId: "cm-1" },
  ]) test(`a tracked spawn_run keeps the native receipt in both views: ${path.name}`, async () => {
    const f = setup({ pinFor: () => store })
    const input = { task: "Bead: proj-123\nDo work" }
    const event = { toolName: SPAWN, ...path, input }
    expect(await f.emit("tool_call", event, ctxFor(ROOT))).toBeUndefined()
    const brief = /event ([0-9a-f-]{36})\./.exec(input.task)?.[1] ?? "unreachable"
    const result = await f.emit("tool_result", { ...event, ...mcpEnvelope(NATIVE), isError: false }, ctxFor(ROOT)) as
      { content: { text: string }[]; structuredContent: { content: { text: string }[]; handoff: string; bead: string; event: string } }
    expect(result.content[0]?.text).toBe(NATIVE)
    expect(result.structuredContent.content[0]?.text).toBe(NATIVE)
    expect(result.structuredContent).toMatchObject({ handoff: "pending", bead: "proj-123", event: brief })
    expect(result.structuredContent.content.map(c => c.text).join("\n")).toContain(`event ${brief}`)
  })
})

describe("tracked foreground handoff", () => {
  const store = join(root, "tracked-store")
  mkdirSync(store)
  const details = { results: [{ exitCode: 0, sessionFile: CHILD.file }] }
  const childHeader = { id: CHILD.id, parentSession: ROOT.file }

  for (const verified of [true, false]) test(`checkpoint verified=${verified}`, async () => {
    const seen: string[][] = []
    const f = setup({ pinFor: () => store, readHeader: () => childHeader,
      verifyProgress: async (assignment, actor) => { seen.push([assignment.bead, assignment.store, actor, assignment.event]); return verified } })
    const input = { agent: "worker", async: false, task: "Bead: proj-123\nFix it" }
    const event = { toolName: "subagent", toolCallId: `ho-${verified}`, input }
    expect(await f.emit("tool_call", event, ctxFor(ROOT))).toBeUndefined()
    const result = await f.emit("tool_result", { ...event, details, content: [{ type: "text", text: "DONE" }] }, ctxFor(ROOT))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.slice(0, 3)).toEqual(["proj-123", store, "pi/testhost/root/child"])
    expect(input.task).toContain(seen[0]?.[3] ?? "unreachable")
    if (verified) expect(result).toBeUndefined()
    else expect(result).toMatchObject({ isError: true, details: { handoff: "unverified" } })
  })

  test("an untracked Bead: call keeps its native result end to end through both hooks", async () => {
    const { emit } = setup()
    const notes: string[] = []
    const ctx = ctxFor(ROOT, notes)
    for (const [id, input] of [
      ["untracked-no-async", { agent: "worker", task: "Bead: proj-123\nDo it" }],
      ["untracked-bad-id", { agent: "worker", async: false, task: "Bead: ???" }],
    ] as const) {
      const event = { toolName: "subagent", toolCallId: id, input: { ...input } }
      expect(await emit("tool_call", event, ctx)).toBeUndefined()
      expect(await emit("tool_result", { ...event, details, content: [{ type: "text", text: "native" }], isError: false }, ctx)).toBeUndefined()
    }
    expect(notes).toHaveLength(2)
  })

  test("an unrelated session, detached result or failed verification cannot produce success", async () => {
    let reads = 0
    const f = setup({ pinFor: () => store, readHeader: file => file === CHILD.file ? childHeader : undefined,
      verifyProgress: async () => { reads++; throw new Error("ledger unavailable") } })
    for (const [i, row] of [ {sessionFile: "/other.jsonl", exitCode: 0}, {sessionFile: CHILD.file, exitCode: 0, detached: true},
      {sessionFile: CHILD.file, exitCode: 0}, {exitCode: 1} ].entries()) {
      const input = { agent: "worker", async: false, task: "Bead: proj-123\nDo it" }
      const event = { toolName: "subagent", toolCallId: `err-${i}`, input }
      await f.emit("tool_call", event, ctxFor(ROOT))
      const result = await f.emit("tool_result", {...event, details: {results:[row]}, structuredContent: {ok:true}}, ctxFor(ROOT))
      expect(result).toMatchObject({isError:true, structuredContent:{handoff:"unverified"}})
    }
    expect(reads).toBe(1)
  })

  test("marked background dispatch preserves explicit gates and returns only a pending receipt", async () => {
    const f = setup({ pinFor: () => store })
    const existing = {id:"unit", command:"bun test"}
    const options = { acceptance: { level:"verified", verify:[existing] }, sessionDir: undefined }
    const input = { agent:"worker", async:true, task:"Bead: proj-123\nImplement", options }
    const event = { toolName:"subagent", toolCallId:"background-tracked", input }
    expect(await f.emit("tool_call", event, ctxFor(ROOT))).toBeUndefined()
    expect(input.options.acceptance.verify[0]).toEqual(existing)
    expect(input.options.acceptance.verify[1]).toMatchObject({id:"beads-progress", cwd:repo, env:{BEADS_DIR:store}})
    expect(input.options.sessionDir).toBeTruthy()
    const result = await f.emit("tool_result", {...event, details:{mode:"single", asyncId:"run", runId:"run", results:[]}}, ctxFor(ROOT))
    expect(result).toMatchObject({structuredContent:{handoff:"pending",runId:"run"}})
  })

  test("marked background dispatch keeps the native content and envelope (pi subagent path)", async () => {
    const f = setup({ pinFor: () => store })
    const input = { agent:"worker", async:true, task:"Bead: proj-123\nImplement", options:{ acceptance:{ level:"verified", verify:[] } } }
    const event = { toolName:"subagent", toolCallId:"background-envelope", input }
    await f.emit("tool_call", event, ctxFor(ROOT))
    const result = await f.emit("tool_result", {...event, content:[{type:"text", text:"async run run"}], structuredContent:{ native:true },
      details:{mode:"single", asyncId:"run", runId:"run", results:[]}}, ctxFor(ROOT)) as { content: { text: string }[]; structuredContent: Record<string, unknown> }
    expect(result.content[0]?.text).toBe("async run run")
    expect(result.structuredContent).toMatchObject({ native:true, handoff:"pending", runId:"run", bead:"proj-123" })
  })

  test("tracked async refuses contract overrides and conflicting checks", async () => {
    const f = setup({ pinFor: () => store })
    for (const [index, extra] of [
      { agentContract: { version: 1 } }, { context: "fork" }, { sessionDir: "/other" },
      { gate: "another-command" }, { acceptance: { level: "verified", verify: [{id:"beads-progress",command:"other"}] } },
    ].entries()) {
      const input = { agent: "worker", async: true, task: "Bead: proj-123", options: { acceptance:{ level:"verified",verify:[] }, ...extra } }
      const notes: string[] = []
      expect(await f.emit("tool_call", {toolName:"subagent",toolCallId:`bad-async-${index}`,input}, ctxFor(ROOT, notes))).toBeUndefined()
      expect(notes).toHaveLength(1)
    }
  })

  test("an omitted async setting warns and still dispatches", async () => {
    const f = setup()
    const notes: string[] = []
    const event = { toolName: "subagent", toolCallId: "ho-no-async", input: { agent: "worker", task: "Bead: proj-123\nDo it" } }
    expect(await f.emit("tool_call", event, ctxFor(ROOT, notes))).toBeUndefined()
    expect(notes).toHaveLength(1)
  })

  test("ledger-free research passes silently; untrackable assignments warn and still dispatch", async () => {
    const f = setup()
    for (const [task, warned] of [["Investigate proj-123", false], ["Bead: proj-123\nInvestigate", true], ["Bead: ???", true]] as const) {
      const event = { toolName: "subagent", toolCallId: `ho-${task}`, input: { agent: "researcher", async: true, task } }
      const notes: string[] = []
      expect(await f.emit("tool_call", event, ctxFor(ROOT, notes))).toBeUndefined()
      expect(notes.length).toBe(warned ? 1 : 0)
    }
  })
})


describe("bash decision", () => {
  test("every bash call starts with this session's actor", async () => {
    const { bash } = setup()
    const { result, command } = await bash("ls")
    expect(result).toBeUndefined()
    expect(command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/testhost/root'; ls")
  })

  test("a child writes under its own actor below its root", async () => {
    const { bash } = setup()
    expect((await bash("ls", CHILD)).command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/testhost/root/child'; ls")
  })

  test("the session's store is pinned ahead of the command", async () => {
    const { bash } = setup({ pinFor: () => "/r/.beads", env: { BEADS_DIR: "/old/.beads", HARNESS_BEADS_PIN: "/old/.beads" } })
    const { command } = await bash("git status")
    expect(command.split("\n").slice(0, 3)).toEqual([
      "export BEADS_DOLT_SHARED_SERVER=''",
      "export BEADS_DIR='/r/.beads'",
      "export HARNESS_BEADS_PIN='/r/.beads'",
    ])
    expect(command.endsWith("git status")).toBe(true)
  })

  test("a benign for loop is not refused", async () => {
    const { bash } = setup()
    const loop = "for b in a b; do echo item-$b; done"
    const { result, command } = await bash(loop)
    expect(result).toBeUndefined()
    expect(command.endsWith(loop)).toBe(true)
  })

  test.each([
    ["a for loop that claims beads by a computed id", "for b in 1 2; do bd update ab-$b --claim; done"],
    ["a close without evidence", "bd close ab-1"],
    ["a close of an unclaimed bead", 'bd close ab-1 --reason "done"'],
    ["a claim of a bead named by a variable", "bd update ab-$ID --claim"],
    ["an editor invocation", "bd edit ab-1"],
    ["an unguarded unclaim", "bd unclaim ab-1"],
    ["an update that closes", "bd update ab-1 --status closed"],
  ])("%s is not refused", async (_name, command) => {
    const { bash } = setup()
    expect((await bash(command)).result).toBeUndefined()
  })

  test("a call another instance already handled is left alone", async () => {
    const fake = fakePi()
    const deps = { env: {}, pinFor: () => undefined, readHeader: () => undefined }
    setupBeadsPi(fake.pi, deps)
    setupBeadsPi(fake.pi, deps)
    const event = { type: "tool_call", toolName: "bash", toolCallId: "dup-1", input: { command: "ls" } }
    await fake.emit("tool_call", event, ctxFor({ id: "dedupe" }))
    expect(event.input.command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/testhost/dedupe'; ls")
  })

  test("the result carries bd's contention hint", async () => {
    const { bash, emit } = setup()
    const { id } = await bash("bd ready --json")
    const result = (await emit(
      "tool_result",
      { type: "tool_result", toolName: "bash", toolCallId: id, input: {}, content: [{ type: "text", text: "lock busy: held by another process" }] },
      ctxFor(ROOT),
    )) as { content: Array<{ text: string }> }
    expect(result.content).toHaveLength(2)
    expect(result.content[1]?.text).toContain("embedded-store contention")
  })
})

describe("write-lock refusal", () => {
  test("ends with the no-workaround sentence, with nothing after it", async () => {
    const locked = join(repo, "locked")
    mkdirSync(join(locked, ".beads"), { recursive: true })
    writeFileSync(join(locked, ".beads", "metadata.json"), "{}")
    const { bash } = setup()
    const { result } = await bash("echo $(bd close proj-1)", { ...ROOT, cwd: locked })
    expect(result?.block).toBe(true)
    expect(result?.reason).toContain("The Beads write lock cannot run this command")
    expect(result?.reason?.endsWith(NO_WORKAROUND)).toBe(true)
  })
})

describe("a refused close or heartbeat over this session's pre-host actor", () => {
  const result = async (command: string, text: string, isError = true) => {
    const { bash, emit } = setup()
    const { id } = await bash(command)
    return (await emit(
      "tool_result",
      { type: "tool_result", toolName: "bash", toolCallId: id, input: {}, isError, content: [{ type: "text", text }] },
      ctxFor(ROOT),
    )) as { content: Array<{ text: string }> } | undefined
  }
  const move = (bd = "bd") => `${bd} update proj-1 -a pi/testhost/root --if-assignee pi/root --if-status in_progress\n`
  const closeRefusal = (holder: string) =>
    `cannot close proj-1: assignee is "${holder}", actor is "pi/testhost/root"; reclaim or use --force to override`

  test("a close refusal shows the guarded move", async () => {
    const refusal = closeRefusal("pi/root")
    const content = (await result("bd close proj-1", refusal))?.content
    expect(content?.[0]?.text).toBe(refusal)
    expect(content?.[1]?.text).toStartWith(move())
    expect(content?.[1]?.text).toContain("This claim was made by this session before actors named the host.")
  })

  test("a heartbeat refusal shows the guarded move, repeating the ledger of the refused command", async () => {
    const refusal = "Error: heartbeat proj-1: issue already claimed by pi/root"
    expect((await result("bd heartbeat proj-1", refusal))?.content?.[1]?.text).toStartWith(move())
    expect((await result("bd --db /a/.beads heartbeat proj-1", refusal))?.content?.[1]?.text).toStartWith(move("bd --db /a/.beads"))
  })

  test("a refused claim shows the guarded move", async () => {
    const text = (holder: string) =>
      `Error updating proj-1: issue already claimed by ${holder}\nError: 1 of 1 issues failed to update\n  proj-1: updating issue: issue already claimed by ${holder}`
    const json = (holder: string) =>
      `{"error":"1 of 1 issues failed to update","failed":[{"id":"proj-1","error":"updating issue: issue already claimed by ${holder}"}],"schema_version":1}`
    expect((await result("bd update proj-1 --claim", text("pi/root")))?.content?.[1]?.text).toStartWith(move())
    expect((await result("bd claim proj-1", text("pi/root")))?.content?.[1]?.text).toStartWith(move())
    expect((await result("bd update proj-1 --claim --json", json("pi/root")))?.content?.[1]?.text).toStartWith(move())
    expect((await result("bd update proj-1 --claim --db /a/.beads", text("pi/root")))?.content?.[1]?.text).toStartWith(move("bd --db /a/.beads"))
    expect(await result("bd update proj-1 --claim --actor other", text("pi/root"))).toBeUndefined()
    expect(await result("bd update proj-1 --claim", text("pi/other"))).toBeUndefined()
    expect(await result("bd update proj-1 --claim --json", json("pi/other"))).toBeUndefined()
  })

  test("another holder's refusal is left as bd printed it", async () => {
    expect(await result("bd close proj-1", closeRefusal("pi/other"))).toBeUndefined()
    expect(await result("bd heartbeat proj-1", "Error: heartbeat proj-1: issue already claimed by pi/root backup")).toBeUndefined()
  })

  test("a command that succeeded or only reads gets no hint, even when it prints a refusal", async () => {
    expect(await result("bd close proj-1", closeRefusal("pi/root"), false)).toBeUndefined()
    expect(await result("cat refusal.txt", closeRefusal("pi/root"))).toBeUndefined()
    expect(await result("bd show proj-1", closeRefusal("pi/root"))).toBeUndefined()
  })
})

describe("file writes", () => {
  const beadsCheckout = join(repo, "checked-out")
  test.each([["write"], ["edit"]])("a child's %s in a Beads checkout needs no claimed bead", async (tool) => {
    mkdirSync(join(beadsCheckout, ".beads"), { recursive: true })
    writeFileSync(join(beadsCheckout, ".beads", "metadata.json"), "{}")
    const { write } = setup()
    expect(await write(join(beadsCheckout, "file.txt"), CHILD, tool)).toBeUndefined()
    expect(await write(join(beadsCheckout, "file.txt"), ROOT, tool)).toBeUndefined()
  })

  test("a write to the user settings file is not refused", async () => {
    const { write } = setup()
    expect(await write(join(root, "settings.json"), CHILD)).toBeUndefined()
  })
})

describe("beads_preflight tool", () => {
  const preflight = (seen: Array<Record<string, string | undefined>>): BeadsPiDeps["preflight"] => (env) => {
    seen.push(env)
    const deps: PreflightDeps = {
      env,
      which: () => null,
      run: async () => commandResult(1, "", "unused"),
    }
    return deps
  }

  test("returns the script's JSON report, run with the session's actor", async () => {
    const seen: Array<Record<string, string | undefined>> = []
    const { tools } = setup({ preflight: preflight(seen) })
    const tool = tools.find((candidate) => candidate.name === "beads_preflight")
    const result = await tool?.execute("t-1", { only: ["bd-available", "actor-identity"], apply: true }, undefined, undefined, ctxFor(CHILD) as never)
    const report = JSON.parse(result?.content[0]?.type === "text" ? result.content[0].text : "")
    expect(report.ok).toBe(false)
    expect(report.checks.map((check: { id: string; status: string }) => [check.id, check.status])).toEqual([
      ["bd-available", "fail"],
      ["actor-identity", "pass"],
    ])
    expect(result?.content[1]).toEqual({ type: "text", text: "No beads check has a safe automatic fix; --apply performed no mutation." })
    expect(seen[0]?.BD_ACTOR).toBe("pi/testhost/root/child")
  })

  test("an unknown check id is a tool error", async () => {
    const { tools } = setup({ preflight: preflight([]) })
    const tool = tools.find((candidate) => candidate.name === "beads_preflight")
    await expect(tool?.execute("t-2", { only: ["nope"] }, undefined, undefined, ctxFor(ROOT) as never)).rejects.toThrow("unknown check id(s): nope")
  })
})

describe("beads_formulas tool", () => {
  test("installs beads-feature into the workspace of the session's pinned store", async () => {
    const ledger = join(root, "ledger")
    mkdirSync(join(ledger, ".beads"), { recursive: true })
    const { tools } = setup({ pinFor: () => join(ledger, ".beads") })
    const tool = tools.find((candidate) => candidate.name === "beads_formulas")
    const result = await tool?.execute("t-f1", {}, undefined, undefined, ctxFor(ROOT) as never)
    expect(result?.details).toMatchObject({ ok: true, copied: ["beads-feature"] })
    expect(existsSync(join(ledger, ".beads", "formulas", "beads-feature.formula.toml"))).toBe(true)
  })

  test("a workspace without .beads/ is a tool error", async () => {
    const { tools } = setup({})
    const tool = tools.find((candidate) => candidate.name === "beads_formulas")
    await expect(
      tool?.execute("t-f2", { workspace: join(root, "missing") }, undefined, undefined, ctxFor(ROOT) as never),
    ).rejects.toThrow("not a beads workspace")
  })
})

describe("Beads surface without a store", () => {
  const skillsDirectory = join(root, "package-skills")
  mkdirSync(join(skillsDirectory, "beads-guide"), { recursive: true })
  writeFileSync(join(skillsDirectory, "beads-guide", "SKILL.md"), "---\nname: beads-guide\n---\n")
  const ownSkill = { name: "beads-guide", filePath: join(skillsDirectory, "beads-guide", "SKILL.md") }
  const otherSkill = { name: "rust", filePath: join(root, "other-skills", "rust", "SKILL.md") }
  const beadsTools = ["beads_preflight", "beads_overview", "beads_formulas", "beads_slice"]
  const startRun = async (f: ReturnType<typeof setup>) => {
    const event = { type: "before_agent_start", systemPromptOptions: { skills: [ownSkill, otherSkill] } }
    await f.emit("before_agent_start", event, ctxFor(ROOT))
    return event.systemPromptOptions.skills.map((skill) => skill.name)
  }

  /**
   * What pi declares to the model for an `active` list, as its `_applyToolLoadout` does: every
   * active tool's `prepareLoadout` runs and the names they hide leave the declarations.
   */
  const declared = (f: ReturnType<typeof setup>, active = ["read", "bash", ...beadsTools]) => {
    const hidden = new Set<string>()
    for (const tool of f.tools.filter((candidate) => active.includes(candidate.name)))
      for (const name of tool.prepareLoadout?.({} as never)?.hiddenDeclarations ?? []) hidden.add(name)
    return active.filter((name) => !hidden.has(name))
  }

  test("no store: the tool declarations and the skill leave the request, the shell gates still run", async () => {
    const f = setup({ skillsDirectory })
    expect(BEADS_PI_TOOLS).toEqual(beadsTools)
    expect(f.tools.filter((tool) => beadsTools.includes(tool.name)).every((tool) => tool.prepareLoadout !== undefined)).toBe(true)
    expect(await startRun(f)).toEqual(["rust"])
    expect(declared(f)).toEqual(["read", "bash"])
    expect((await f.bash("ls")).command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/testhost/root'; ls")
  })

  test("a store: the tools stay declared and the skill stays listed", async () => {
    const f = setup({ skillsDirectory, pinFor: () => join(root, "ledger-store", ".beads") })
    expect(await startRun(f)).toEqual(["beads-guide", "rust"])
    expect(declared(f)).toEqual(["read", "bash", ...beadsTools])
  })

  test("a BEADS_DIR pin counts as a store", async () => {
    const f = setup({ skillsDirectory, env: { BEADS_DIR: join(root, "pinned", ".beads") } })
    expect(await startRun(f)).toEqual(["beads-guide", "rust"])
    expect(declared(f)).toEqual(["read", "bash", ...beadsTools])
  })

  test("nothing is hidden before a session event names the directory", () => {
    expect(declared(setup({ skillsDirectory }))).toEqual(["read", "bash", ...beadsTools])
  })

  test("the user's loadout decides which Beads tools a store brings back", async () => {
    let store: string | undefined
    const f = setup({ skillsDirectory, pinFor: () => store })
    await startRun(f)
    // A Bash-only loadout picked without a store keeps Bash only once a store appears.
    expect(declared(f, ["bash"])).toEqual(["bash"])
    store = join(root, "initialised", ".beads")
    await startRun(f)
    expect(declared(f, ["bash"])).toEqual(["bash"])
    expect(declared(f, ["bash", "beads_overview"])).toEqual(["bash", "beads_overview"])
  })

  test("a Beads tool the user enables mid-run without a store stays undeclared", async () => {
    const f = setup({ skillsDirectory })
    await startRun(f)
    expect(declared(f, ["bash", "beads_formulas"])).toEqual(["bash"])
  })

  test("no state outlives a run: a run that never settles leaves the next one judged afresh", async () => {
    let store: string | undefined
    let clock = 0
    const f = setup({ skillsDirectory, pinFor: () => store, now: () => clock })
    await startRun(f)
    expect(declared(f)).toEqual(["read", "bash"])
    // No agent_settled: pi failed to prepare the prompt. A store appears and the next turn sees it.
    store = join(root, "unsettled", ".beads")
    clock += 10_000
    expect(declared(f)).toEqual(["read", "bash", ...beadsTools])
    expect(await startRun(f)).toEqual(["beads-guide", "rust"])
  })

  test("a store created inside the pin cache window shows on the next run", async () => {
    let store: string | undefined
    const f = setup({ skillsDirectory, pinFor: () => store, now: () => 0 })
    // A bash call and a run both look the store up and see none; the clock never moves.
    await f.bash("bd init")
    expect(await startRun(f)).toEqual(["rust"])
    expect(declared(f)).toEqual(["read", "bash"])
    store = join(root, "fresh", ".beads")
    expect(await startRun(f)).toEqual(["beads-guide", "rust"])
    expect(declared(f)).toEqual(["read", "bash", ...beadsTools])
    // The run's fresh lookup also refreshes the pin the bash gate uses.
    expect((await f.bash("ls")).command).toContain(`export BEADS_DIR='${store}'`)
  })

  test("a store made mid-run shows on the next turn, from a stat of the known paths, without Git or a new run", async () => {
    const checkout = join(root, "mid-run")
    mkdirSync(checkout)
    let gitLookups = 0
    const f = setup({
      skillsDirectory,
      pinFor: undefined,
      pinCandidates: () => {
        gitLookups++
        return [join(checkout, ".beads")]
      },
      now: () => 0,
    })
    expect(await startRun(f)).toEqual(["rust"])
    expect(declared(f)).toEqual(["read", "bash"])
    expect(declared(f)).toEqual(["read", "bash"])
    // `bd init` during the run: the clock does not move and no before_agent_start fires.
    mkdirSync(join(checkout, ".beads"))
    expect(declared(f)).toEqual(["read", "bash", ...beadsTools])
    expect(gitLookups).toBe(1)
  })

  test("BEADS_DB alone shows the tools and the skill, and bash is pinned to the store it names", async () => {
    const named = join(root, "db-only", ".beads")
    const f = setup({ skillsDirectory, env: { BEADS_DB: join(named, "dolt") } })
    expect(await startRun(f)).toEqual(["beads-guide", "rust"])
    expect(declared(f)).toEqual(["read", "bash", ...beadsTools])
    expect((await f.bash("ls")).command).toContain(`export BEADS_DIR='${named}'`)
  })
})

describe("beads_slice tool", () => {
  /** Deps answering a ledger that does not use release slices, recording the actor bd sees. */
  const sliceDeps = (seen: Array<string | undefined>, model: string) => (_cwd: string, env: NodeJS.ProcessEnv) => ({
    bd: async (args: string[]) => {
      seen.push(env.BD_ACTOR)
      return { output: JSON.stringify({ key: args[2], value: model }) }
    },
    git: async () => ({ output: "" }),
  })

  test("a ledger without release.model rc is a tool error, read with the session's actor", async () => {
    const seen: Array<string | undefined> = []
    const { tools } = setup({ slice: sliceDeps(seen, "semver") })
    const tool = tools.find((candidate) => candidate.name === "beads_slice")
    await expect(tool?.execute("t-s1", { action: "check" }, undefined, undefined, ctxFor(CHILD) as never)).rejects.toThrow(
      "does not use release slices",
    )
    expect(seen[0]).toBe("pi/testhost/root/child")
  })

  test("a readiness-only cut answers with its blockers instead of failing", async () => {
    const { tools } = setup({ slice: (_cwd: string, _env: NodeJS.ProcessEnv) => ({
      bd: async (args: string[]) =>
        args[0] === "list" ? { output: "[]" } : { output: JSON.stringify({ key: args[2], value: args[2] === "release.model" ? "rc" : "1.0.0" }) },
      git: async () => ({ output: "" }),
    }) })
    const tool = tools.find((candidate) => candidate.name === "beads_slice")
    const result = await tool?.execute("t-s2", { action: "cut", slice: "rc.1" }, undefined, undefined, ctxFor(ROOT) as never)
    expect(result?.details).toMatchObject({ ok: false, readiness: { blockers: ["no cut bead for rc.1 of 1.0.0"] } })
  })

  /** A ledger with bead b in rc.2 and its cut c2; `writes` records every bd write. */
  const movable = (writes: string[][]) => (_cwd: string, _env: NodeJS.ProcessEnv, authorize: SliceDeps["authorize"]): SliceDeps => ({
    bd: async (args: string[]) => {
      if (args[0] === "config")
        return { output: JSON.stringify({ key: args[2], value: args[2] === "release.model" ? "rc" : "1.0.0" }) }
      if (args[0] === "list")
        return {
          output: JSON.stringify([
            { id: "b", issue_type: "task", status: "open", labels: ["rc.2", "release:1.0.0"] },
            {
              id: "c2",
              issue_type: "task",
              status: "open",
              labels: ["release:1.0.0"],
              metadata: { release_cut: "rc.2" },
              dependencies: [{ issue_id: "c2", depends_on_id: "b", type: "blocks" }],
            },
          ]),
        }
      writes.push(args)
      return { output: "" }
    },
    git: async () => ({ output: "" }),
    ...(authorize === undefined ? {} : { authorize }),
  })
  const move = { action: "move", id: "b", to: "backlog" }

  test("without a UI a move is refused with its planned commands and the ledger is unchanged", async () => {
    const writes: string[][] = []
    const { tools } = setup({ slice: movable(writes) })
    const tool = tools.find((candidate) => candidate.name === "beads_slice")
    const result = await tool?.execute("t-s3", move, undefined, undefined, { ...ctxFor(ROOT), hasUI: false } as never)
    expect(result?.details).toMatchObject({
      ok: false,
      error: expect.stringContaining("no UI to ask"),
      planned: ["bd label remove b rc.2,release:1.0.0", "bd label add b release:backlog", "bd dep remove c2 b"],
    })
    expect(writes).toEqual([])
  })

  test("a declined confirmation leaves the ledger unchanged; an approved one lists every bead and command, then writes", async () => {
    for (const answer of [false, true]) {
      const writes: string[][] = []
      const asked: string[][] = []
      const ui = {
        notify: () => {},
        confirm: async (title: string, message: string) => {
          asked.push([title, message])
          return answer
        },
      }
      const { tools } = setup({ slice: movable(writes) })
      const tool = tools.find((candidate) => candidate.name === "beads_slice")
      const result = await tool?.execute("t-s4", move, undefined, undefined, { ...ctxFor(ROOT), hasUI: true, ui } as never)
      expect(asked).toEqual([
        [
          "beads_slice: move changes 2 bead(s)",
          "Beads: b, c2\nCommands:\n  bd label remove b rc.2,release:1.0.0\n  bd label add b release:backlog\n  bd dep remove c2 b",
        ],
      ])
      expect(result?.details).toMatchObject({ ok: answer })
      expect(writes).toHaveLength(answer ? 3 : 0)
    }
  })
})

describe("helpers", () => {
  test("a gate held open keeps its result or its error", async () => {
    expect(await keptAlive(async () => "value")).toBe("value")
    await expect(keptAlive(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom")
  })
})
