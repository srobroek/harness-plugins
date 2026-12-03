import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { piAgentDir, withPiAgentDir } from "@srobroek/opencode-lib/testing"
import { setBdShowRunForTests } from "../opencode/src/bd-close-gate.ts"
import type { BdRun } from "../opencode/src/gate-admission.ts"
import { commandResult, type PreflightDeps } from "../shared/preflight.ts"
import { type BeadsPiDeps, keptAlive, refusalText, setupBeadsPi, toolPath } from "./beads.ts"
import { ownsBinding, writeDestination } from "./retired-stores.ts"
import { piToolPath } from "./tool-path.ts"
import { discoverWriteStore, type GitCommonDir, type WriteStore } from "./write-store.ts"

// The real path: the write gate asks the store of the file a write really lands in, and macOS puts tmpdir behind /var -> /private/var.
const root = realpathSync(mkdtempSync(join(tmpdir(), "beads-pi-")))
// The retired-store tests build real Git repositories and worktrees: the longest (ten linked worktrees)
// took 8.8 s at a load average of 52, against the 5 s default.
setDefaultTimeout(30_000)
const repo = join(root, "repo")
mkdirSync(repo, { recursive: true })
afterAll(() => {
  setBdShowRunForTests(null)
  rmSync(root, { recursive: true, force: true })
})
// The close gate's gate-type lookup: every bead here is a task, never a gate bead.
beforeAll(() =>
  setBdShowRunForTests((argv) => {
    const ids = argv.slice(argv.indexOf("show") + 1).filter((arg) => !arg.startsWith("--"))
    return { exitCode: 0, stdout: JSON.stringify(ids.map((id) => ({ id, issue_type: "task" }))) }
  }),
)

/** Tool call ids are unique within a session, as the model's are. */
let callNumber = 0

type Handler = (event: unknown, ctx: unknown) => unknown

/** A fake `pi` that records handlers and tools, and a session context for it. */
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

function ctxFor(session: Session) {
  return {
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

type Bead = { status: string; assignee?: string; parent?: string; metadata?: Record<string, unknown> }

/** A fake bd: `show` and `list --assignee` over `table`; every call recorded. */
function fakeBd(table: Record<string, Bead>, calls: string[][] = []): BdRun {
  return async (_cwd, args) => {
    calls.push(args)
    const verb = args.find((arg) => !arg.startsWith("-"))
    if (verb === "show") {
      const ids = args.slice(args.indexOf("show") + 1).filter((arg) => !arg.startsWith("--"))
      const rows = ids.flatMap((id) => (table[id] === undefined ? [] : [{ id, ...table[id] }]))
      return rows.length === 0 ? { failure: "bd exited with code 1: no issues found" } : { output: JSON.stringify({ schema_version: 1, data: rows }) }
    }
    if (verb === "list") {
      const actor = args[args.indexOf("--assignee") + 1]
      const rows = Object.entries(table).filter(([, bead]) => bead.status === "in_progress" && bead.assignee === actor)
      return { output: JSON.stringify({ schema_version: 1, data: rows.map(([id, bead]) => ({ id, ...bead })) }) }
    }
    return { failure: `unexpected bd ${args.join(" ")}` }
  }
}

function setup(table: Record<string, Bead> = {}, deps: BeadsPiDeps = {}) {
  const calls: string[][] = []
  const fake = fakePi()
  setupBeadsPi(fake.pi, {
    env: {},
    run: fakeBd(table, calls),
    pinFor: () => undefined,
    readHeader: (file) => headers[file],
    settingsPath: join(root, "missing", "settings.json"),
    ...deps,
  })
  const bash = async (command: string, session: Session = ROOT) => {
    const event = { type: "tool_call", toolName: "bash", toolCallId: `call-${callNumber++}`, input: { command } }
    const result = (await fake.emit("tool_call", event, ctxFor(session))) as { block?: boolean; reason?: string } | undefined
    return { result, command: event.input.command, id: event.toolCallId }
  }
  const write = async (path: string, session: Session) => {
    const event = { type: "tool_call", toolName: "write", toolCallId: `call-${callNumber++}`, input: { path, content: "x" } }
    return (await fake.emit("tool_call", event, ctxFor(session))) as { block?: boolean; reason?: string } | undefined
  }
  return { ...fake, calls, bash, write }
}

const EVIDENCE = '--reason "bun test x.test.ts: 3 pass"'

describe("tracked foreground handoff", () => {
  const store = join(root, "tracked-store")
  mkdirSync(store)
  const details = { results: [{ exitCode: 0, sessionFile: CHILD.file }] }
  const childHeader = { id: CHILD.id, parentSession: ROOT.file }

  for (const verified of [true, false]) test(`checkpoint verified=${verified}`, async () => {
    const seen: string[][] = []
    const f = setup({}, { pinFor: () => store, readHeader: () => childHeader,
      verifyProgress: async (assignment, actor) => { seen.push([assignment.bead, assignment.store, actor, assignment.event]); return verified } })
    const input = { agent: "worker", async: false, task: "Bead: proj-123\nFix it" }
    const event = { toolName: "subagent", toolCallId: `ho-${verified}`, input }
    expect(await f.emit("tool_call", event, ctxFor(ROOT))).toBeUndefined()
    const result = await f.emit("tool_result", { ...event, details, content: [{ type: "text", text: "DONE" }] }, ctxFor(ROOT))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.slice(0, 3)).toEqual(["proj-123", store, "pi/root/child"])
    expect(input.task).toContain(seen[0]?.[3] ?? "unreachable")
    if (verified) expect(result).toBeUndefined()
    else expect(result).toMatchObject({ isError: true, details: { handoff: "unverified" } })
  })

  test("a marked result without a dispatch binding cannot pass after reload", async () => {
    const { emit } = setup()
    const result = await emit("tool_result", { toolName: "subagent", toolCallId: "lost-binding", input: {task:"Bead: proj-123\nDo it"}, details }, ctxFor(ROOT))
    expect(result).toMatchObject({isError:true, details:{results:[]}, structuredContent:{handoff:"unverified"}})
  })

  test("an unrelated session, detached result or failed verification cannot produce success", async () => {
    let reads = 0
    const f = setup({}, { pinFor: () => store, readHeader: file => file === CHILD.file ? childHeader : undefined,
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
    const f = setup({}, { pinFor: () => store })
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

  test("tracked async refuses contract overrides and conflicting checks", async () => {
    const f = setup({}, { pinFor: () => store })
    for (const [index, extra] of [
      { agentContract: { version: 1 } }, { context: "fork" }, { sessionDir: "/other" },
      { gate: "another-command" }, { acceptance: { level: "verified", verify: [{id:"beads-progress",command:"other"}] } },
    ].entries()) {
      const input = { agent: "worker", async: true, task: "Bead: proj-123", options: { acceptance:{ level:"verified",verify:[] }, ...extra } }
      expect(await f.emit("tool_call", {toolName:"subagent",toolCallId:`bad-async-${index}`,input}, ctxFor(ROOT))).toMatchObject({block:true})
    }
  })

  test("ledger-free research passes; unconfigured async and malformed assignments do not launch", async () => {
    const f = setup()
    for (const [task, blocked] of [["Investigate proj-123", false], ["Bead: proj-123\nInvestigate", true], ["Bead: ???", true]] as const) {
      const event = { toolName: "subagent", toolCallId: `ho-${task}`, input: { agent: "researcher", async: true, task } }
      const result = await f.emit("tool_call", event, ctxFor(ROOT))
      if (blocked) expect(result).toMatchObject({ block: true })
      else expect(result).toBeUndefined()
    }
  })
})

describe("bash gate", () => {
  test("every bash call starts with this session's actor", async () => {
    const { bash } = setup()
    const { result, command } = await bash("ls")
    expect(result).toBeUndefined()
    expect(command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/root'; ls")
  })

  test("BEADS_NODE_ID picks the host for the epic check but never changes the actor", async () => {
    const table: Record<string, Bead> = {
      "ab-epic": { status: "open", metadata: { remote_workers_host: "lane-b" } },
      "ab-task": { status: "open", parent: "ab-epic" },
    }
    const home = setup(table, { env: { BEADS_NODE_ID: "home" } })
    expect((await home.bash("ls")).command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/root'; ls")
    expect((await home.bash("bd update ab-task --claim")).result?.reason).toContain("bd-epic-host-gate")
    const lane = setup(table, { env: { BEADS_NODE_ID: "lane-b" } })
    expect((await lane.bash("bd update ab-task --claim")).result).toBeUndefined()
  })

  test("a child writes under its own actor below its root", async () => {
    const { bash } = setup()
    expect((await bash("ls", CHILD)).command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/root/child'; ls")
  })

  test("the session's store is pinned ahead of the command", async () => {
    const { bash } = setup({}, { pinFor: () => "/r/.beads", env: { BEADS_DIR: "/old/.beads", HARNESS_BEADS_PIN: "/old/.beads" } })
    const { command } = await bash("git status")
    expect(command.split("\n").slice(0, 3)).toEqual([
      "export BEADS_DOLT_SHARED_SERVER=''",
      "export BEADS_DIR='/r/.beads'",
      "export HARNESS_BEADS_PIN='/r/.beads'",
    ])
    expect(command.endsWith("git status")).toBe(true)
  })

  test("an unclaimed close is blocked and a claimed one passes", async () => {
    const { bash } = setup({ "ab-1": { status: "open" }, "ab-2": { status: "in_progress", assignee: "pi/root" } })
    const blocked = await bash(`bd close ab-1 ${EVIDENCE}`)
    expect(blocked.result?.block).toBe(true)
    expect(blocked.result?.reason).toContain("ab-1 (open), which this session (pi/root) has not claimed")
    expect(blocked.result?.reason).toContain("(beads gate bd-claim-gate)")
    expect(blocked.command).toBe(`bd close ab-1 ${EVIDENCE}`)
    const passed = await bash(`bd close ab-2 ${EVIDENCE}`)
    expect(passed.result).toBeUndefined()
    expect(passed.command.endsWith(`bd close ab-2 ${EVIDENCE}`)).toBe(true)
  })

  test("a parent closes its child's claim; the child may not close its parent's", async () => {
    const { bash } = setup({ "ab-1": { status: "in_progress", assignee: "pi/root/child" }, "ab-2": { status: "in_progress", assignee: "pi/root" } })
    expect((await bash(`bd close ab-1 ${EVIDENCE}`)).result).toBeUndefined()
    expect((await bash(`bd close ab-2 ${EVIDENCE}`, CHILD)).result?.reason).toContain("held by pi/root")
  })

  test("an in_progress bead nobody holds is reopened through bd's guard, then claimed", async () => {
    const { bash } = setup({ "ab-1": { status: "in_progress", assignee: "" } })
    const forced = await bash("bd update ab-1 --assignee pi/root --force")
    expect(forced.result?.reason).toContain("--if-status in_progress --if-assignee ''")
    const reopen = "bd update ab-1 --status open --if-status in_progress --if-assignee ''"
    const passed = await bash(reopen, CHILD)
    expect(passed.result).toBeUndefined()
    expect(passed.command.endsWith(reopen)).toBe(true)
    expect((await bash("bd update ab-1 --claim", CHILD)).result).toBeUndefined()
  })

  test("a close without evidence is blocked", async () => {
    const { bash, calls } = setup({ "ab-2": { status: "in_progress", assignee: "pi/root" } })
    expect((await bash('bd close ab-2 --reason "done"')).result?.reason).toContain("(beads gate bd-close-evidence-gate)")
    expect(calls).toEqual([])
  })

  test("gitWrappers under the beads key lets close evidence cite a listed wrapper", async () => {
    const table = { "ab-2": { status: "in_progress", assignee: "pi/root" } }
    const close = 'bd close ab-2 --reason "dgit push origin topic"'
    expect((await setup(table).bash(close)).result?.reason).toContain("(beads gate bd-close-evidence-gate)")
    const settingsPath = join(piAgentDir(root, { defaultModel: "m", beads: { gitWrappers: ["git", "dgit"] } }), "settings.json")
    expect((await setup(table, { settingsPath }).bash(close)).result).toBeUndefined()
  })

  test("reads <agentDir>/settings.json alone: a stale beads.json and a project's .pi/settings.json are ignored", async () => {
    const table = { "ab-2": { status: "in_progress", assignee: "pi/root" } }
    const close = (wrapper: string) => `bd close ab-2 --reason "${wrapper} push origin topic"`
    const dir = piAgentDir(root, { beads: { gitWrappers: ["git", "dgit"] } })
    writeFileSync(join(dir, "beads.json"), JSON.stringify({ gitWrappers: ["git", "hgit"] }))
    const project = join(root, "project")
    mkdirSync(join(project, ".pi"), { recursive: true })
    writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ beads: { gitWrappers: ["git", "xgit"] } }))
    const fake = fakePi()
    withPiAgentDir(dir, () => setupBeadsPi(fake.pi, { env: {}, run: fakeBd(table), pinFor: () => undefined, readHeader: () => undefined }))
    const bash = async (command: string) => {
      const event = { type: "tool_call", toolName: "bash", toolCallId: `call-${callNumber++}`, input: { command } }
      return (await fake.emit("tool_call", event, ctxFor({ ...ROOT, cwd: project }))) as { reason?: string } | undefined
    }
    expect(await bash(close("dgit"))).toBeUndefined()
    expect((await bash(close("hgit")))?.reason).toContain("(beads gate bd-close-evidence-gate)")
    expect((await bash(close("xgit")))?.reason).toContain("(beads gate bd-close-evidence-gate)")
  })

  test("a beads key that is not an object warns at session start", async () => {
    const settingsPath = join(piAgentDir(root, { beads: ["git", "dgit"] }), "settings.json")
    const { emit } = setup({}, { settingsPath })
    const notes: string[] = []
    await emit("session_start", {}, { ...ctxFor(ROOT), hasUI: true, ui: { notify: (text: string) => notes.push(text) } })
    expect(notes).toEqual([`beads: the "beads" key in ${settingsPath} is not an object; close evidence counts only \`git\` as git and every store needs a claim.`])
  })

  test("a malformed settings.json warns at session start", async () => {
    const settingsPath = join(piAgentDir(root, "{"), "settings.json")
    const { emit } = setup({}, { settingsPath })
    const notes: string[] = []
    await emit("session_start", {}, { ...ctxFor(ROOT), hasUI: true, ui: { notify: (text: string) => notes.push(text) } })
    expect(notes).toEqual([
      `beads: ${settingsPath} is not valid JSON, so its "beads" key was not read; close evidence counts only \`git\` as git and every store needs a claim.`,
    ])
  })

  test("the OpenCode shell gates run too", async () => {
    const { bash } = setup()
    expect((await bash("bd edit ab-1")).result?.reason).toContain("(beads gate bd-editor-gate)")
    expect((await bash("bd unclaim ab-1")).result?.reason).toContain("(beads gate bd-unclaim-gate)")
    expect((await bash("bd update ab-1 --status closed")).result?.reason).toContain("(beads gate bd-update-close-gate)")
  })

  test("a call another instance already gated is left alone", async () => {
    const fake = fakePi()
    const deps = { env: {}, run: fakeBd({}), pinFor: () => undefined, readHeader: () => undefined, settingsPath: join(root, "missing", "settings.json") }
    setupBeadsPi(fake.pi, deps)
    setupBeadsPi(fake.pi, deps)
    const event = { type: "tool_call", toolName: "bash", toolCallId: "dup-1", input: { command: "ls" } }
    await fake.emit("tool_call", event, ctxFor({ id: "dedupe" }))
    expect(event.input.command).toBe("unset BEADS_ACTOR; export BD_ACTOR='pi/dedupe'; ls")
  })

  test("the result carries the gates' advisories and bd's contention hint", async () => {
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

describe("child write gate", () => {
  const store = (dir: string) => (dir.startsWith(repo) ? join(repo, ".beads") : undefined)

  test("a child without a claim may not write in a Beads checkout", async () => {
    const { write } = setup({}, { pinFor: store })
    const result = await write("src/a.ts", CHILD)
    expect(result?.block).toBe(true)
    expect(result?.reason).toContain("this subagent (pi/root/child) holds no claim")
    expect(result?.reason).toContain("(beads gate write-claim-gate)")
  })

  test("a child holding a claim writes, and bd is asked once per window", async () => {
    const { write, calls } = setup({ "ab-1": { status: "in_progress", assignee: "pi/root/child" } }, { pinFor: store })
    expect(await write("src/a.ts", CHILD)).toBeUndefined()
    expect(await write("src/b.ts", CHILD)).toBeUndefined()
    expect(calls).toHaveLength(1)
  })

  test("the root session and files outside a Beads checkout are not gated", async () => {
    const { write, calls } = setup({}, { pinFor: store })
    expect(await write("src/a.ts", ROOT)).toBeUndefined()
    expect(await write("/elsewhere/a.ts", CHILD)).toBeUndefined()
    expect(calls).toEqual([])
  })

  test("a bd answer the gate cannot read refuses the write", async () => {
    const { write } = setup({}, { pinFor: store, run: async () => ({ failure: "bd command timed out" }) })
    expect((await write("a.ts", CHILD))?.reason).toContain("could not be read (bd command timed out)")
  })

  /** Write-store answers handed out in order, then the last one again; and the stores each bd lookup named. */
  const sequence = (...answers: WriteStore[]) => {
    let next = 0
    return () => answers[Math.min(next++, answers.length - 1)] as WriteStore
  }
  const found: WriteStore = { kind: "found", store: join(repo, ".beads") }
  const lookups = (holding: boolean) => {
    const stores: Array<string | undefined> = []
    const run: BdRun = async (_cwd, _args, _deadline, env) => {
      stores.push(env?.BEADS_DIR)
      const rows = holding ? [{ id: "ab-1", status: "in_progress", assignee: "pi/root/child" }] : []
      return { output: JSON.stringify({ schema_version: 1, data: rows }) }
    }
    return { stores, run }
  }

  test("a failed discovery refuses the write, and the next write after recovery asks for the claim", async () => {
    for (const holding of [false, true]) {
      const bd = lookups(holding)
      const { write } = setup({}, { writeStoreFor: sequence({ kind: "unknown" }, found), run: bd.run })
      const failed = await write("src/a.ts", CHILD)
      expect(failed?.reason).toContain("could not be told")
      expect(bd.stores).toEqual([])
      const recovered = await write("src/a.ts", CHILD)
      expect(recovered?.block === true).toBe(!holding)
      expect(bd.stores).toEqual([join(repo, ".beads")])
    }
  })

  test("absence is asked again on every write, so a store created meanwhile is gated at once", async () => {
    const bd = lookups(false)
    const { write } = setup({}, { writeStoreFor: sequence({ kind: "absent" }, found), run: bd.run })
    expect(await write("src/a.ts", CHILD)).toBeUndefined()
    expect((await write("src/a.ts", CHILD))?.block).toBe(true)
    expect(bd.stores).toEqual([join(repo, ".beads")])
  })

  test("a negative pin the shell gate cached does not let a write skip its store", async () => {
    const bd = lookups(false)
    const { bash, write } = setup({}, { pinFor: () => undefined, writeStoreFor: () => found, run: bd.run })
    await bash("echo hi", CHILD)
    expect((await write("src/a.ts", CHILD))?.block).toBe(true)
    expect(bd.stores).toEqual([join(repo, ".beads")])
  })
})

describe("child write gate on a retired store", () => {
  const MARKER = "Retired by the repository owner; no bead can be claimed.\n"
  const base = realpathSync(mkdtempSync(join(root, "retired-")))
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  }
  /** A committed repo with a `.beads` directory and, unless `marker` is undefined, a committed regular `RETIRED` marker. */
  const repoWith = (name: string, marker: string | undefined = MARKER) => {
    const dir = join(base, name)
    mkdirSync(join(dir, ".beads"), { recursive: true })
    git(dir, "init", "-q")
    writeFileSync(join(dir, ".beads", "config.yaml"), "x\n")
    if (marker !== undefined) writeFileSync(join(dir, ".beads", "RETIRED"), marker)
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "-m", "init")
    return dir
  }
  const entryFor = (dir: string) => ({ repository: join(dir, ".git"), store: join(dir, ".beads") })
  /** A user settings file listing `stores` under `beads.retiredStores`. */
  const settingsWith = (name: string, stores: unknown) => {
    const path = join(base, `${name}.settings.json`)
    writeFileSync(path, JSON.stringify({ beads: { retiredStores: stores } }))
    return path
  }
  /** A child write to `<cwd>/a.ts`, resolved through the real store pin lookup. */
  const gate = async (cwd: string, settingsPath: string, deps: BeadsPiDeps = {}, table: Record<string, Bead> = {}) => {
    const { write, calls } = setup(table, { pinFor: undefined, settingsPath, ...deps })
    const result = await write(join(cwd, "a.ts"), { ...CHILD, cwd })
    return { result, calls }
  }
  const asked = (calls: string[][]) => calls.some((args) => args.includes("list"))

  test("a listed store with a regular marker lets a write through without asking bd", async () => {
    const dir = repoWith("direct")
    const { result, calls } = await gate(dir, settingsWith("direct", [entryFor(dir)]))
    expect(result).toBeUndefined()
    expect(calls).toEqual([])
  })

  test("a linked checkout of a listed store resolves the primary pin and writes without asking bd", async () => {
    const dir = repoWith("linked")
    const linked = join(base, "linked-wt")
    git(dir, "worktree", "add", "-q", linked, "-b", "feature")
    const { result, calls } = await gate(join(linked, "src"), settingsWith("linked", [entryFor(dir)]))
    expect(result).toBeUndefined()
    expect(calls).toEqual([])
  })

  test("a newly committed marker without the settings entry still needs a claim", async () => {
    const dir = repoWith("committed-only")
    const { result, calls } = await gate(dir, join(base, "missing.settings.json"))
    expect(result?.block).toBe(true)
    expect(asked(calls)).toBe(true)
  })

  test("a project .pi/settings.json naming the store is ignored", async () => {
    const dir = repoWith("project-settings")
    mkdirSync(join(dir, ".pi"))
    writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ beads: { retiredStores: [entryFor(dir)] } }))
    expect((await gate(dir, join(base, "missing.settings.json"))).result?.block).toBe(true)
  })

  test("empty and executable regular markers count", async () => {
    const empty = repoWith("empty", "")
    expect((await gate(empty, settingsWith("empty", [entryFor(empty)]))).result).toBeUndefined()
    const exec = repoWith("exec")
    chmodSync(join(exec, ".beads", "RETIRED"), 0o755) // check-test-executables: retirement marker tests file mode, not script execution
    expect((await gate(exec, settingsWith("exec", [entryFor(exec)]))).result).toBeUndefined()
  })

  test("a missing, symlinked, special, oversized, binary or unreadable marker needs a claim", async () => {
    const cases: Array<[string, (marker: string) => void]> = [
      ["absent", (marker) => rmSync(marker)],
      ["symlink", (marker) => { rmSync(marker); symlinkSync(join(dirname(marker), "config.yaml"), marker) }],
      ["directory", (marker) => { rmSync(marker); mkdirSync(marker) }],
      ["fifo", (marker) => { rmSync(marker); spawnSync("mkfifo", [marker]) }],
      ["oversized", (marker) => writeFileSync(marker, "x".repeat(4097))],
      ["binary", (marker) => writeFileSync(marker, "retired\0")],
    ]
    // Root reads a mode-000 file, so that case means nothing there.
    if (process.getuid?.() !== 0) cases.push(["unreadable", (marker) => chmodSync(marker, 0o000)])
    for (const [name, spoil] of cases) {
      const dir = repoWith(`marker-${name}`)
      spoil(join(dir, ".beads", "RETIRED"))
      const { result, calls } = await gate(dir, settingsWith(`marker-${name}`, [entryFor(dir)]))
      expect({ name, block: result?.block }).toEqual({ name, block: true })
      expect(asked(calls)).toBe(true)
    }
  })

  test("a redirected store needs a claim", async () => {
    const dir = repoWith("redirect")
    writeFileSync(join(dir, ".beads", "redirect"), "/elsewhere/.beads\n")
    expect((await gate(dir, settingsWith("redirect", [entryFor(dir)]))).result?.block).toBe(true)
  })

  test("an entry for another repository, or a mismatched pair, does not retire a store", async () => {
    const listed = repoWith("pair-listed")
    const other = repoWith("pair-other")
    expect((await gate(other, settingsWith("pair-a", [entryFor(listed)]))).result?.block).toBe(true)
    const mixed = { repository: join(listed, ".git"), store: join(other, ".beads") }
    expect((await gate(other, settingsWith("pair-b", [mixed]))).result?.block).toBe(true)
    const relative = { repository: "pair-other/.git", store: "pair-other/.beads" }
    expect((await gate(other, settingsWith("pair-c", [relative]))).result?.block).toBe(true)
  })

  test("a malformed entry warns at session start", async () => {
    const dir = repoWith("warn")
    const notes: string[] = []
    const { emit } = setup({}, { settingsPath: settingsWith("warn", [{ repository: join(dir, ".git"), store: join(base, ".beads") }, "x"]) })
    await emit("session_start", {}, { ...ctxFor(CHILD), hasUI: true, ui: { notify: (text: string) => notes.push(text) } })
    expect(notes.join("\n")).toContain("retiredStores[0]")
    expect(notes.join("\n")).toContain("retiredStores[1]")
  })

  test("an ambient Git selector makes the binding ambiguous", async () => {
    const dir = repoWith("selector")
    const { result } = await gate(dir, settingsWith("selector", [entryFor(dir)]), { env: { GIT_DIR: join(dir, ".git") } })
    expect(result?.block).toBe(true)
  })

  test("a gitfile or .git symlink planted in a live checkout cannot borrow a listed binding", async () => {
    const retired = repoWith("hostile-retired")
    const wt = join(base, "hostile-retired-wt")
    git(retired, "worktree", "add", "-q", wt, "-b", "side")
    const live = repoWith("hostile-live", undefined)
    const settings = settingsWith("hostile", [entryFor(retired)])
    const plants: Array<[string, (dotGit: string) => void]> = [
      ["common", (dotGit) => writeFileSync(dotGit, `gitdir: ${join(retired, ".git")}\n`)],
      ["worktree", (dotGit) => writeFileSync(dotGit, `gitdir: ${join(retired, ".git", "worktrees", "hostile-retired-wt")}\n`)],
      ["symlink", (dotGit) => symlinkSync(join(retired, ".git"), dotGit)],
    ]
    for (const [name, plant] of plants) {
      const sub = join(live, name)
      mkdirSync(sub)
      plant(join(sub, ".git"))
      const { result, calls } = await gate(sub, settings)
      expect({ name, block: result?.block }).toEqual({ name, block: true })
      // A .git link is not trusted as metadata, so that write stops as an unknown store before bd is asked.
      if (name === "symlink") expect(result?.reason).toContain("could not be told")
      else expect(asked(calls)).toBe(true)
    }
    // A pin lookup redirected to the listed store, from a checkout whose own binding is another repository.
    const redirected = await gate(live, settings, { pinFor: () => join(retired, ".beads") })
    expect(redirected.result?.block).toBe(true)
  })

  test("a live store keeps the ordinary claim gate while another store is listed", async () => {
    const retired = repoWith("active-retired")
    const live = repoWith("active-live", undefined)
    const settings = settingsWith("active", [entryFor(retired)])
    expect((await gate(live, settings)).result?.block).toBe(true)
    const held = { "ab-1": { status: "in_progress", assignee: "pi/root/child" } }
    const { write, calls } = setup(held, { pinFor: undefined, settingsPath: settings })
    expect(await write(join(live, "a.ts"), { ...CHILD, cwd: live })).toBeUndefined()
    expect(await write(join(live, "b.ts"), { ...CHILD, cwd: live })).toBeUndefined()
    expect(calls).toHaveLength(1)
    const failing = setup({}, { pinFor: undefined, settingsPath: settings, run: async () => ({ failure: "bd command timed out" }) })
    expect((await failing.write(join(live, "a.ts"), { ...CHILD, cwd: live }))?.reason).toContain("could not be read")
  })

  test("a regular file already in a listed checkout is still written without asking bd", async () => {
    const dir = repoWith("existing-file")
    writeFileSync(join(dir, "a.ts"), "old\n")
    const { result, calls } = await gate(dir, settingsWith("existing-file", [entryFor(dir)]))
    expect(result).toBeUndefined()
    expect(calls).toEqual([])
  })

  test("a link from a listed checkout into a live one never skips the live claim", async () => {
    const retired = repoWith("link-retired")
    const live = repoWith("link-live", undefined)
    writeFileSync(join(live, "target.ts"), "live\n")
    const settings = settingsWith("link", [entryFor(retired)])
    symlinkSync(join(live, "target.ts"), join(retired, "sym.ts"))
    symlinkSync(join(live, "missing.ts"), join(retired, "dangling.ts"))
    linkSync(join(live, "target.ts"), join(retired, "hard.ts"))
    symlinkSync(live, join(retired, "dirlink"))
    mkdirSync(join(retired, "src"))
    symlinkSync(join(retired, "src"), join(live, "into-retired"))
    const liveStore = join(live, ".beads")
    const retiredStore = join(retired, ".beads")
    /** A bd that records the store and directory each claim lookup runs in, and holds a claim only in `holding`. */
    const recording = (holding: string | undefined) => {
      const asked: Array<{ store: string | undefined; cwd: string }> = []
      const run: BdRun = async (cwd, _args, _deadline, env) => {
        asked.push({ store: env?.BEADS_DIR, cwd })
        const rows = env?.BEADS_DIR === holding ? [{ id: "ab-1", status: "in_progress", assignee: "pi/root/child" }] : []
        return { output: JSON.stringify({ schema_version: 1, data: rows }) }
      }
      return { asked, gate: setup({}, { pinFor: undefined, settingsPath: settings, run }) }
    }
    // Without a live claim: each redirected write is refused after asking the store its file really sits in.
    const cases: Array<[string, string, string, string]> = [
      [join(retired, "sym.ts"), retired, liveStore, live],
      [join(retired, "dirlink", "a.ts"), retired, liveStore, live],
      // A hard link cannot be traced to its other name, so the claim is asked where it sits, with no retirement.
      [join(retired, "hard.ts"), retired, retiredStore, retired],
      [join(live, "into-retired", "a.ts"), live, retiredStore, join(retired, "src")],
    ]
    for (const [path, cwd, store, dir] of cases) {
      const { asked, gate } = recording(undefined)
      const result = await gate.write(path, { ...CHILD, cwd })
      expect({ path, block: result?.block, asked }).toEqual({ path, block: true, asked: [{ store, cwd: dir }] })
    }
    // With a live claim, a write through a link into the live checkout passes on that claim.
    const holder = recording(liveStore)
    // A dangling link's destination is not guessed: the write is refused before any store is asked.
    expect((await holder.gate.write(join(retired, "dangling.ts"), { ...CHILD, cwd: retired }))?.reason).toContain("could not be resolved")
    expect(await holder.gate.write(join(retired, "sym.ts"), { ...CHILD, cwd: retired })).toBeUndefined()
    expect(await holder.gate.write(join(retired, "dirlink", "b.ts"), { ...CHILD, cwd: retired })).toBeUndefined()
    expect(holder.asked).toEqual([{ store: liveStore, cwd: live }])
    // A claim cached for one store does not let a link carry a write into another.
    const other = repoWith("link-other", undefined)
    symlinkSync(join(live, "target.ts"), join(other, "into-live.ts"))
    const cached = recording(join(other, ".beads"))
    expect(await cached.gate.write(join(other, "a.ts"), { ...CHILD, cwd: other })).toBeUndefined()
    expect((await cached.gate.write(join(other, "into-live.ts"), { ...CHILD, cwd: other }))?.block).toBe(true)
    expect(cached.asked.map((entry) => entry.store)).toEqual([join(other, ".beads"), liveStore])
  })

  /** A bd that records the store, directory and actor of each claim lookup, and holds a claim only in `holding`. */
  const recordingBd = (holding: string | undefined) => {
    const asked: Array<{ store: string | undefined; cwd: string }> = []
    const run: BdRun = async (cwd, _args, _deadline, env) => {
      asked.push({ store: env?.BEADS_DIR, cwd })
      const rows = env?.BEADS_DIR === holding ? [{ id: "ab-1", status: "in_progress", assignee: "pi/root/child" }] : []
      return { output: JSON.stringify({ schema_version: 1, data: rows }) }
    }
    return { asked, run }
  }

  test("a relative link with .. under a linked directory is checked in the physical store, not the lexical one", async () => {
    const literal = repoWith("phys-literal", undefined)
    const via = repoWith("deep/phys-via", undefined)
    const physical = repoWith("deep/phys-target", undefined)
    const lexical = repoWith("phys-target", undefined)
    mkdirSync(join(via, "sub"))
    writeFileSync(join(physical, "x.ts"), "physical\n")
    writeFileSync(join(lexical, "x.ts"), "lexical\n")
    symlinkSync(join(via, "sub"), join(literal, "dirlink"))
    // From the physical directory deep/phys-via/sub, ../../phys-target is deep/phys-target; read lexically
    // from phys-literal/dirlink it would be phys-target, a different checkout.
    symlinkSync("../../phys-target/x.ts", join(via, "sub", "leaf.ts"))
    const settings = join(base, "missing.settings.json")
    const path = join(literal, "dirlink", "leaf.ts")
    expect(writeDestination(path)).toBe(join(physical, "x.ts"))
    const physicalStore = join(physical, ".beads")
    const lexicalStore = join(lexical, ".beads")

    // A claim held only in the lexical store does not let the write through, even once it is cached.
    const lexicalHolder = recordingBd(lexicalStore)
    const a = setup({}, { pinFor: undefined, settingsPath: settings, run: lexicalHolder.run })
    expect(await a.write(join(lexical, "y.ts"), { ...CHILD, cwd: lexical })).toBeUndefined()
    expect((await a.write(path, { ...CHILD, cwd: literal }))?.block).toBe(true)
    expect(lexicalHolder.asked).toEqual([{ store: lexicalStore, cwd: lexical }, { store: physicalStore, cwd: physical }])

    // A claim in the physical store lets it through, asked once there and then cached under that store.
    const physicalHolder = recordingBd(physicalStore)
    const b = setup({}, { pinFor: undefined, settingsPath: settings, run: physicalHolder.run })
    expect(await b.write(path, { ...CHILD, cwd: literal })).toBeUndefined()
    expect(await b.write(join(physical, "z.ts"), { ...CHILD, cwd: physical })).toBeUndefined()
    expect(physicalHolder.asked).toEqual([{ store: physicalStore, cwd: physical }])
  })

  test("a store whose Git binding cannot be read is unknown, not absent", async () => {
    const live = repoWith("unknown-live", undefined)
    const broken = join(base, "unknown-broken")
    mkdirSync(join(broken, ".beads"), { recursive: true })
    writeFileSync(join(broken, ".git"), "garbage\n")
    writeFileSync(join(broken, "f.ts"), "x\n")
    symlinkSync(join(broken, "f.ts"), join(live, "out.ts"))
    const holder = recordingBd(join(live, ".beads"))
    const { write } = setup({}, { pinFor: undefined, settingsPath: join(base, "missing.settings.json"), run: holder.run })
    for (const [path, cwd] of [[join(live, "out.ts"), live], [join(broken, "g.ts"), broken]] as const) {
      const result = await write(path, { ...CHILD, cwd })
      expect({ path, block: result?.block, unknown: result?.reason?.includes("could not be told") }).toEqual({ path, block: true, unknown: true })
    }
    // A plain directory and a repository with no ledger are still ungated, and bd is never asked.
    const plain = join(base, "unknown-plain")
    mkdirSync(plain)
    const noLedger = join(base, "unknown-noledger")
    mkdirSync(noLedger)
    git(noLedger, "init", "-q")
    expect(await write(join(plain, "a.ts"), { ...CHILD, cwd: plain })).toBeUndefined()
    expect(await write(join(noLedger, "a.ts"), { ...CHILD, cwd: noLedger })).toBeUndefined()
    expect(holder.asked).toEqual([])
  })

  test("a forged Git answer from a linked checkout's subdirectory neither skips nor opts out of the claim", async () => {
    const primary = repoWith("forged-primary", undefined)
    const linked = join(base, "forged-primary-wt")
    git(primary, "worktree", "add", "-q", linked, "-b", "side")
    mkdirSync(join(linked, "src"))
    const store = join(primary, ".beads")
    const forged: GitCommonDir = () => ({ signal: null, status: 0, stdout: ".\n", stderr: "" })
    // No retiredStores opt-in and no claim: the forged answer is unknown, and the real one asks the primary store.
    const settings = join(base, "missing.settings.json")
    const forgedBd = recordingBd(undefined)
    const a = setup({}, { settingsPath: settings, run: forgedBd.run, writeStoreFor: (dir) => discoverWriteStore(dir, forged) })
    expect((await a.write(join(linked, "src", "a.ts"), { ...CHILD, cwd: linked }))?.reason).toContain("could not be told")
    expect(forgedBd.asked).toEqual([])
    const realBd = recordingBd(undefined)
    const b = setup({}, { settingsPath: settings, run: realBd.run, pinFor: undefined })
    expect((await b.write(join(linked, "src", "a.ts"), { ...CHILD, cwd: linked }))?.block).toBe(true)
    expect(realBd.asked).toEqual([{ store, cwd: join(linked, "src") }])
  })

  test("a write whose destination cannot be resolved is refused", async () => {
    const dir = repoWith("loop")
    symlinkSync(join(dir, "loop-b"), join(dir, "loop-a"))
    symlinkSync(join(dir, "loop-a"), join(dir, "loop-b"))
    symlinkSync(join(dir, "nowhere"), join(dir, "dangling-dir"))
    const { write, calls } = setup({}, { pinFor: undefined, settingsPath: settingsWith("loop", [entryFor(dir)]) })
    for (const path of ["loop-a", "dangling-dir/a.ts"]) {
      // The loop already fails the settings guard's lookup, which also refuses; either refusal stops the write.
      const result = await write(join(dir, path), { ...CHILD, cwd: dir })
      expect({ path, block: result?.block }).toEqual({ path, block: true })
    }
    expect(writeDestination(join(dir, "loop-a"))).toBeUndefined()
    expect(writeDestination(join(dir, "dangling-dir", "a.ts"))).toBeUndefined()
    expect(calls).toEqual([])
  })

  const readText = (path: string) => readFileSync(path, "utf8")

  test("a malformed, oversized, symlinked or special worktree pointer owns no binding, without hanging", async () => {
    const spoils: Array<[string, (dotGit: string, backlink: string) => void]> = [
      ["gitfile-oversized", (dotGit) => writeFileSync(dotGit, `gitdir: ${"x".repeat(5000)}\n`)],
      ["gitfile-two-lines", (dotGit) => writeFileSync(dotGit, `${readText(dotGit)}gitdir: /elsewhere\n`)],
      ["gitfile-symlink", (dotGit) => { writeFileSync(`${dotGit}.real`, readText(dotGit)); rmSync(dotGit); symlinkSync(`${dotGit}.real`, dotGit) }],
      ["gitfile-fifo", (dotGit) => { rmSync(dotGit); spawnSync("mkfifo", [dotGit]) }],
      ["backlink-oversized", (_dotGit, backlink) => writeFileSync(backlink, `${readText(backlink).trim()}${"/".repeat(5000)}\n`)],
      ["backlink-empty", (_dotGit, backlink) => writeFileSync(backlink, "")],
      ["backlink-two-lines", (_dotGit, backlink) => writeFileSync(backlink, `${readText(backlink)}/elsewhere\n`)],
      ["backlink-symlink", (_dotGit, backlink) => { writeFileSync(`${backlink}.real`, readText(backlink)); rmSync(backlink); symlinkSync(`${backlink}.real`, backlink) }],
      ["backlink-to-copy", (dotGit, backlink) => { const copy = join(dirname(dotGit), "copy.git"); writeFileSync(copy, readText(dotGit)); writeFileSync(backlink, `${copy}\n`) }],
      ["backlink-fifo", (_dotGit, backlink) => { rmSync(backlink); spawnSync("mkfifo", [backlink]) }],
    ]
    for (const [name, spoil] of spoils) {
      const dir = repoWith(`pointer-${name}`)
      const wt = join(base, `pointer-${name}-wt`)
      git(dir, "worktree", "add", "-q", wt, "-b", "side")
      const binding = { common: join(dir, ".git"), toplevel: wt }
      expect({ name, intact: ownsBinding(binding) }).toEqual({ name, intact: true })
      spoil(join(wt, ".git"), join(dir, ".git", "worktrees", `pointer-${name}-wt`, "gitdir"))
      const started = Date.now()
      expect({ name, owns: ownsBinding(binding) }).toEqual({ name, owns: false })
      // A FIFO opened for a blocking read never returns, so any finite bound shows the read did not wait.
      expect(Date.now() - started).toBeLessThan(3_000)
      // Git ignores the back-pointer, so the store still pins and the claim gate must answer.
      if (name.startsWith("backlink")) {
        const { result, calls } = await gate(wt, settingsWith(`pointer-${name}`, [entryFor(dir)]))
        expect({ name, block: result?.block }).toEqual({ name, block: true })
        expect(asked(calls)).toBe(true)
      }
    }
    // Ten linked worktrees: 29 s at a load average of 43, near the 30 s default.
  }, 120_000)
})

describe("child writes to the user settings file", () => {
  const base = realpathSync(mkdtempSync(join(root, "settings-guard-")))
  const agent = join(base, "agent")
  mkdirSync(agent)
  const settings = join(agent, "settings.json")
  writeFileSync(settings, "{}\n")
  const grant = JSON.stringify({ beads: { retiredStores: [{ repository: "/r/.git", store: "/r/.beads" }] } })
  const tool = async (toolName: string, path: string, session: Session, settingsPath = settings) => {
    const { emit, calls } = setup({}, { settingsPath })
    const event = { type: "tool_call", toolName, toolCallId: `call-${callNumber++}`, input: { path, content: grant } }
    const result = (await emit("tool_call", event, ctxFor(session))) as { block?: boolean; reason?: string } | undefined
    return { result, calls }
  }

  test("a child cannot write or edit the loaded settings file, so it cannot grant itself the opt-out", async () => {
    for (const name of ["write", "edit"]) {
      const { result, calls } = await tool(name, settings, CHILD)
      expect(result?.block).toBe(true)
      expect(result?.reason).toContain("user settings file")
      expect(calls).toEqual([])
    }
  })

  test("symbolic and hard links to the settings file are refused", async () => {
    symlinkSync(settings, join(base, "alias.json"))
    linkSync(settings, join(base, "hard.json"))
    symlinkSync(agent, join(base, "agent-link"))
    for (const path of [join(base, "alias.json"), join(base, "hard.json"), join(base, "agent-link", "settings.json")]) {
      expect({ path, block: (await tool("write", path, CHILD)).result?.block }).toEqual({ path, block: true })
    }
  })

  test("a settings file a write would create is refused, through a dangling link or a missing directory", async () => {
    const fresh = join(base, "fresh", "agent", "settings.json")
    expect((await tool("write", fresh, CHILD, fresh)).result?.block).toBe(true)
    mkdirSync(join(base, "fresh"))
    symlinkSync(join(base, "fresh", "agent", "settings.json"), join(base, "dangling.json"))
    expect((await tool("write", join(base, "dangling.json"), CHILD, fresh)).result?.block).toBe(true)
  })

  test("the parent session and unrelated files are unchanged", async () => {
    expect((await tool("write", settings, ROOT)).result).toBeUndefined()
    expect((await tool("write", join(agent, "other.json"), CHILD)).result).toBeUndefined()
    expect((await tool("write", join(base, "settings.json"), CHILD)).result).toBeUndefined()
  })

  test("every form pi's edit and write resolve to the settings file is refused for both tools", async () => {
    const spaced = join(base, "a b", "agent")
    mkdirSync(spaced, { recursive: true })
    const spacedSettings = join(spaced, "settings.json")
    writeFileSync(spacedSettings, "{}\n")
    const forms = [
      pathToFileURL(spacedSettings).href,
      `@${pathToFileURL(spacedSettings).href}`,
      `file://localhost${spacedSettings.replaceAll(" ", "%20")}`,
      join(base, "a\u00A0b", "agent", "settings.json"),
      join(base, "a\u3000b", "agent", "settings.json"),
      `@${join(base, "a\u202Fb", "agent", "settings.json")}`,
      `${spaced}/./../agent/settings.json`,
    ]
    // A tilde names the real home; this settings path under it is only looked up, never created.
    const homeSettings = join(homedir(), `.beads-b5k-absent-${process.pid}`, "agent", "settings.json")
    expect(existsSync(dirname(dirname(homeSettings)))).toBe(false)
    const tildeForms = [`~/.beads-b5k-absent-${process.pid}/agent/settings.json`, `@~/.beads-b5k-absent-${process.pid}/agent/settings.json`]
    for (const [form, loaded] of [...forms.map((f) => [f, spacedSettings]), ...tildeForms.map((f) => [f, homeSettings])] as Array<[string, string]>) {
      expect(piToolPath(form, repo)).toBe(loaded)
      for (const name of ["write", "edit"]) {
        const { result, calls } = await tool(name, form, CHILD, loaded)
        expect({ form, name, block: result?.block }).toEqual({ form, name, block: true })
        expect(calls).toEqual([])
      }
    }
    expect(existsSync(dirname(dirname(homeSettings)))).toBe(false)
  })

  test("a path pi cannot place is refused for a child and left alone for the root session", async () => {
    const remote = "file://remote-host/tmp/settings.json"
    for (const name of ["write", "edit"]) expect((await tool(name, remote, CHILD)).result?.block).toBe(true)
    expect((await tool("write", remote, ROOT)).result).toBeUndefined()
  })

  test("another spelling of an existing settings file counts only if it is the same file; a missing one counts in any case", async () => {
    const dir = join(base, "case")
    mkdirSync(dir)
    const lower = join(dir, "settings.json")
    writeFileSync(lower, "{}\n")
    const upper = join(dir, "SETTINGS.json")
    const insensitive = existsSync(upper)
    // On a case-sensitive file system a distinct file with the other spelling is not the settings file.
    if (!insensitive) writeFileSync(upper, "{}\n")
    expect((await tool("write", upper, CHILD, lower)).result?.block === true).toBe(insensitive)
    // A settings file that does not exist yet is guarded without probing the file system: any case counts.
    const missing = join(dir, "fresh", "settings.json")
    expect((await tool("write", join(dir, "fresh", "Settings.JSON"), CHILD, missing)).result?.block).toBe(true)
    expect((await tool("write", join(dir, "fresh", "other.json"), CHILD, missing)).result).toBeUndefined()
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
    const { tools } = setup({}, { preflight: preflight(seen) })
    const tool = tools.find((candidate) => candidate.name === "beads_preflight")
    const result = await tool?.execute("t-1", { only: ["bd-available", "actor-identity"], apply: true }, undefined, undefined, ctxFor(CHILD) as never)
    const report = JSON.parse(result?.content[0]?.type === "text" ? result.content[0].text : "")
    expect(report.ok).toBe(false)
    expect(report.checks.map((check: { id: string; status: string }) => [check.id, check.status])).toEqual([
      ["bd-available", "fail"],
      ["actor-identity", "pass"],
    ])
    expect(result?.content[1]).toEqual({ type: "text", text: "No beads check has a safe automatic fix; --apply performed no mutation." })
    expect(seen[0]?.BD_ACTOR).toBe("pi/root/child")
  })

  test("an unknown check id is a tool error", async () => {
    const { tools } = setup({}, { preflight: preflight([]) })
    const tool = tools.find((candidate) => candidate.name === "beads_preflight")
    await expect(tool?.execute("t-2", { only: ["nope"] }, undefined, undefined, ctxFor(ROOT) as never)).rejects.toThrow("unknown check id(s): nope")
  })
})

describe("beads_formulas tool", () => {
  test("installs beads-feature into the workspace of the session's pinned store", async () => {
    const ledger = join(root, "ledger")
    mkdirSync(join(ledger, ".beads"), { recursive: true })
    const { tools } = setup({}, { pinFor: () => join(ledger, ".beads") })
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

describe("helpers", () => {
  test("tool paths resolve as pi's file tools do", () => {
    expect(toolPath("@src/a.ts", "/w")).toBe("/w/src/a.ts")
    expect(toolPath("/abs/a.ts", "/w")).toBe("/abs/a.ts")
    expect(toolPath("~/x", "/w").endsWith("/x")).toBe(true)
  })

  test("a refusal reads as cause, fix and gate", () => {
    expect(refusalText({ gate: "g", cause: "c", resolution: "r" })).toBe("c; r. (beads gate g)")
  })

  test("a gate held open keeps its result or its error", async () => {
    expect(await keptAlive(async () => "value")).toBe("value")
    await expect(keptAlive(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom")
  })
})
