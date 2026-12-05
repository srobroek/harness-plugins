import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { outsideLocks } from "@srobroek/opencode-lib/lease-lock"
import { createFakeContext, type FakeContext } from "@srobroek/opencode-lib/testing"
import { readClaim, writeClaim, writeLanding } from "@srobroek/opencode-lib/worktree-claims"
import { setHold, withDiskLock } from "@srobroek/opencode-lib/worktree-locks"
import type { RunResult } from "./git.ts"
import { createPlugin, SWEEP_TOOL } from "./index.ts"
import { LANE_PREFIX, type Lane, laneKey, MERGE_TOOL, SUBAGENT_PREAMBLE, UNBORN_NOTE } from "./lane.ts"
import type { Lifecycle } from "./lifecycle.ts"

const BASE = "0123456789abcdef0123456789abcdef01234567"
const PARENT = "ses_parent"
const REPO = "/repo"
const OTHER = "/wt/other"
const OTHER_HEAD = "fedcba9876543210fedcba9876543210fedcba98"
/** The root commit of the repository, and of another one (a `foreign` checkout). */
const ROOT = "1111111111111111111111111111111111111111"
const FOREIGN_ROOT = "2222222222222222222222222222222222222222"

type Repo = {
  git: boolean
  /** `git --version` output; defaults to a supported git. */
  version?: string  /** A repository without a commit: HEAD does not resolve. */
  unborn?: boolean
  branch: Record<string, string | undefined>
  ahead: number
  dirty: boolean
  /** Commits on HEAD that its upstream lacks; with `upstream: false` the branch has none. */
  unpushed?: number
  upstream?: boolean
  merge: RunResult
  /** Whether `merge-base --is-ancestor` finds the lane tip in the target; defaults to true. */
  contained?: boolean
  /** A tag shares the lane branch's name, so `symbolic-ref --short` answers `heads/<name>`. */
  tagShadow?: boolean
  /** The commit `refs/heads/main` points at; the lane tip is `c…c`. */
  mainTip?: string
  laneFiles: string[]
  /** Uncommitted and untracked files in the target checkout, by directory. */
  local: Record<string, { changed: string[]; untracked: string[] }>
  /** HEAD commit by directory; BASE elsewhere. */
  heads: Record<string, string>
  porcelain: string
  /** Checkouts of another repository: their root commit is FOREIGN_ROOT and they lack the lane base. */
  foreign?: string[]
  /** Called with every git command before it is answered. */
  onCommand?: (cmd: string) => Promise<void> | void
  /** Called while `wt merge` runs, before it answers. */
  onWt?: () => Promise<void> | void
}

function fakeRun(repo: Repo, log: string[][]) {
  return async (argv: string[]): Promise<RunResult> => {
    log.push(argv)
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" })
    const fail = { code: 1, stdout: "", stderr: "fatal" }
    if (argv[0] === "wt") {
      await repo.onWt?.()
      return repo.merge
    }
    if (argv.join(" ") === "git --version") return ok(repo.version ?? "git version 2.56.1\n")
    const [, , dir = "", ...args] = argv
    const cmd = args.join(" ")
    await repo.onCommand?.(cmd)
    if (cmd === "rev-parse --is-inside-work-tree") return repo.git ? ok("true\n") : fail
    if (repo.unborn && cmd.startsWith("rev-parse --verify")) return fail
    if (repo.unborn && cmd === "symbolic-ref --quiet HEAD") return ok("refs/heads/main\n")
    if (repo.unborn && cmd === "for-each-ref --count=1") return ok()
    // A lane branch points where its worktree is: the ref follows the worktree's HEAD.
    const ref = /^rev-parse --verify --quiet refs\/heads\/(.+)\^\{commit\}$/.exec(cmd)
    if (ref) return ok(`${repo.heads[`/wt/${ref[1]}`] ?? BASE}\n`)
    if (cmd.startsWith("rev-parse --verify")) return ok(`${repo.heads[dir] ?? BASE}\n`)
    if (cmd === "symbolic-ref --quiet --short HEAD") {
      const branch = repo.branch[dir]
      // A tag of the same name makes git shorten the branch to `heads/<name>`.
      return branch ? ok(`${repo.tagShadow ? "heads/" : ""}${branch}\n`) : fail
    }
    if (cmd === "symbolic-ref --quiet HEAD") {
      const branch = repo.branch[dir]
      return branch ? ok(`refs/heads/${branch}\n`) : fail
    }
    if (cmd === "show-ref --verify --hash refs/remotes/origin/main") return ok(`${BASE}\n`)
    if (cmd === "show-ref --verify --hash refs/heads/main") return ok(`${repo.mainTip ?? "c".repeat(40)}\n`)
    if (cmd.startsWith("show-ref --verify --hash refs/heads/")) return ok(`${"c".repeat(40)}\n`)
    if (cmd.startsWith("show-ref")) return fail
    if (cmd.startsWith("check-ref-format --branch ")) return args[2]?.startsWith("-") ? fail : ok(args[2] ?? "")
    // After the merge the lane tip is an ancestor of the target.
    if (cmd.startsWith("merge-base --is-ancestor")) return repo.contained === false ? fail : ok()
    if (cmd.startsWith("switch --quiet -c ")) {
      repo.branch[dir] = args[3]
      return ok()
    }
    if (cmd === "rev-list --count @{upstream}..HEAD") return repo.upstream === false ? fail : ok(`${repo.unpushed ?? 0}\n`)
    if (cmd.startsWith("rev-list --max-parents=0 ")) {
      if (!repo.foreign?.includes(dir)) return ok(`${ROOT}\n`)
      return args.at(-1) === "HEAD" ? ok(`${FOREIGN_ROOT}\n`) : fail
    }
    if (cmd.startsWith("rev-list --count")) return ok(`${repo.ahead}\n`)
    if (cmd === "status --porcelain") return ok(repo.dirty ? " M a.txt\n" : "")
    if (cmd === "status --porcelain --untracked-files=no -- :(top) :(top,exclude).beads") return ok(repo.local[dir]?.changed.length ? " M a.txt\n" : "")
    if (cmd.startsWith("branch --quiet -d")) return ok()
    if (cmd.startsWith("stash list")) return ok()
    if (cmd.startsWith("update-ref -d")) return ok()
    // No filter drivers are configured (an empty listing exits 1).
    if (cmd === "config --name-only -z --list") return fail
    if (cmd === "worktree list --porcelain -z") return repo.git ? ok(repo.porcelain) : fail
    if (cmd === "diff --name-only -z HEAD") return ok(repo.local[dir]?.changed.map((file) => `${file}\0`).join("") ?? "")
    if (cmd === "ls-files --others --exclude-standard --full-name -z") {
      return ok(repo.local[dir]?.untracked.map((file) => `${file}\0`).join("") ?? "")
    }
    if (cmd.startsWith("diff --no-ext-diff --name-only -z ") && cmd.endsWith("...HEAD")) {
      return ok(repo.laneFiles.map((file) => `${file}\0`).join(""))
    }
    return fail
  }
}

const COMMONS: string[] = []
afterAll(() => {
  for (const root of COMMONS) rmSync(root, { recursive: true, force: true })
})

type Setup = {
  common: string
  fake: FakeContext
  repo: Repo
  log: string[][]
  worktree: { calls: Array<{ method: string; input: Record<string, unknown> }> }
  cleanup: () => Promise<void>
}

async function start(
  options: {
    opts?: Record<string, unknown>
    repo?: Partial<Repo>
    assert?: () => void
    strategy?: "wt" | "git"
    tools?: Array<Record<string, unknown> & { name: string }>
    exists?: (path: string) => Promise<boolean>
    now?: () => number
    commonDir?: (directory: string) => Promise<string | undefined>
    /** Called inside the host removal, i.e. while the removal holds the directory lock. */
    onRemove?: () => void
    /** Test seam for the on-disk lock. */
    lock?: Record<string, unknown>
    /** Receives the lifecycle, so a test can deliver host events and await `settle()`. */
    onLifecycle?: (lifecycle: Lifecycle) => void
    debounceMs?: number
    /** Writes the state a crash left behind (plugin storage, the git common directory) before the plugin starts. */
    seed?: (fake: FakeContext, common: string) => void
    admitWaitMs?: number
    pidAlive?: (pid: number) => boolean
    processStarted?: (pid: number) => Promise<string | undefined>
  } = {},
): Promise<Setup> {
  const fake = createFakeContext({
    directory: REPO,
    options: options.opts ?? {},
    agents: [
      { id: "coder", name: "coder", mode: "subagent" },
      { id: "general", name: "general", mode: "subagent" },
      { id: "explore", name: "explore", mode: "subagent" },
      { id: "pinned", name: "pinned", mode: "subagent", model: { id: "y", providerID: "prov" } },
      { id: "build", name: "build", mode: "primary" },
      {
        id: "asking",
        name: "asking",
        mode: "subagent",
        permissions: [
          { action: "edit", resource: "*", effect: "deny" },
          { action: "edit", resource: "src/*", effect: "ask" },
        ],
      },
      {
        id: "scoped",
        name: "scoped",
        mode: "subagent",
        permissions: [
          { action: "edit", resource: "*", effect: "deny" },
          { action: "edit", resource: "src/*", effect: "allow" },
        ],
      },
      {
        id: "reviewer",
        name: "reviewer",
        mode: "subagent",
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
        ],
      },
    ],
    sessions: [
      { id: PARENT, projectID: "prj", location: { directory: REPO }, model: { id: "m", providerID: "p" } },
      { id: "ses_nested", parentID: PARENT, projectID: "prj", location: { directory: REPO } },
      { id: "ses_in_other", projectID: "prj", location: { directory: OTHER } },
    ],
    ...(options.assert ? { assert: options.assert } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
  })
  const repo: Repo = {
    git: true,
    branch: { [REPO]: "main", [OTHER]: "feat" },
    ahead: 0,
    dirty: false,
    merge: { code: 0, stdout: "Merged", stderr: "" },
    laneFiles: ["hello.txt"],
    local: {},
    heads: { [OTHER]: OTHER_HEAD },
    porcelain: `worktree ${REPO}\0HEAD ${BASE}\0branch refs/heads/main\0\0worktree ${OTHER}\0HEAD ${OTHER_HEAD}\0branch refs/heads/feat\0\0`,
    ...options.repo,
  }
  const worktree: Setup["worktree"] = { calls: [] }
  Object.assign(fake.context, {
    worktree: {
      create: async (input: Record<string, unknown>) => {
        worktree.calls.push({ method: "create", input })
        const directory = `/wt/${input.name}`
        if (options.strategy !== "git") repo.branch[directory] = String(input.name)
        return { directory }
      },
      remove: async (input: Record<string, unknown>) => {
        worktree.calls.push({ method: "remove", input })
        options.onRemove?.()
      },
      refresh: async (input: Record<string, unknown>) => void worktree.calls.push({ method: "refresh", input }),
    },
  })
  Object.assign(fake.context.session, {
    remove: async (input: unknown) => void fake.calls.push({ method: "session.remove", input }),
  })
  // Sessions the plugin creates start out archived: only a deleted or archived child releases its lane,
  // and tests of a live child set the time explicitly.
  const create = fake.context.session.create.bind(fake.context.session)
  Object.assign(fake.context.session, {
    create: async (input: never) => {
      const session = (await create(input)) as { time?: unknown }
      session.time = { archived: 1 }
      return session
    },
  })
  const common = mkdtempSync(join(tmpdir(), "common-"))
  COMMONS.push(common)
  const log: string[][] = []
  const plugin = createPlugin({ commonDir: options.commonDir ?? (async () => common), run: async (argv) => {
    // `wt merge --no-remove` keeps the checkout, so the child stays in it; only the verified removal moves it home.
    if (argv[0] === "wt") expect(fake.sessions.get("ses_fake1")?.location).not.toEqual({ directory: REPO })
    return fakeRun(repo, log)(argv)
  }, suffix: () => "abc123", lookupMs: 20, directoryExists: options.exists ?? (async () => true), ...(options.now ? { now: options.now } : {}), ...(options.lock ? { lock: options.lock } : {}), ...(options.onLifecycle ? { lifecycle: options.onLifecycle } : {}), ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }), ...(options.admitWaitMs === undefined ? {} : { admitWaitMs: options.admitWaitMs }), ...(options.pidAlive ? { pidAlive: options.pidAlive } : {}), processStarted: options.processStarted ?? (async () => undefined), reserveMs: 60_000 })
  options.seed?.(fake, common)
  const cleanup = (await plugin.setup(fake.context)) as () => Promise<void>
  return { common, fake, repo, log, worktree, cleanup }
}

const call = (input: Record<string, unknown>, sessionID = PARENT) => ({
  tool: "subagent",
  sessionID,
  agent: "build",
  messageID: "msg_1",
  id: "call_1",
  input: { agent: "general", description: "Write hello", prompt: "Write hello.txt", ...input },
})

/** Every lane record in storage. */
const lanes = (fake: FakeContext) => [...fake.storage.entries()].filter(([key]) => key.startsWith(LANE_PREFIX)).map(([, value]) => value as Lane)
/** The lane record `child` writes in, whatever its key. */
const lane = (fake: FakeContext, child = "ses_fake1") => lanes(fake).find((record) => record.child === child)

async function spawn(setup: Setup, input: Record<string, unknown> = {}, sessionID = PARENT) {
  return setup.fake.fire.tool("execute.before", call(input, sessionID))
}

const completed = (child: string, content = "<subagent>done</subagent>") => ({
  tool: "subagent",
  sessionID: PARENT,
  agent: "build",
  messageID: "msg_1",
  id: "call_1",
  input: { agent: "general", sessionID: child, prompt: "x" },
  status: "completed" as const,
  result: { content, metadata: { sessionID: child, status: "completed" } } as Record<string, unknown>,
})

describe("setup", () => {
  test("registers the hooks and the merge tool, and cleans up", async () => {
    const { fake, cleanup } = await start()
    expect(fake.hooks("tool")).toEqual(["execute.before", "execute.after", "execute.after"])
    expect([...fake.tools.keys()]).toEqual([MERGE_TOOL, SWEEP_TOOL])
    await cleanup()
    expect(fake.active()).toBe(0)
    expect(fake.tools.size).toBe(0)
  })
})

describe("execute.before", () => {
  test("coder gets an automatic lane by default", async () => {
    const setup = await start()
    await spawn(setup, { agent: "coder" })
    expect(setup.worktree.calls[0]?.method).toBe("create")
  })

  test.each([OTHER, false] as const)("resuming with worktree %j keeps the session in place and notes it once", async (worktree) => {
    const setup = await start()
    const event = await spawn(setup, { sessionID: "ses_in_other", worktree })
    expect(event.input).toEqual(call({ sessionID: "ses_in_other" }).input)
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.calls.some((entry) => entry.method === "session.move")).toBe(false)
    const result = await setup.fake.fire.tool("execute.after", completed("ses_in_other"))
    expect((result.result as { content: string }).content).toContain("subagent-worktree: ignored `worktree` on a resumed session; it keeps its directory.")
    const again = await setup.fake.fire.tool("execute.after", completed("ses_in_other"))
    expect((again.result as { content: string }).content).toBe("<subagent>done</subagent>")
  })

  test("dirty caller tracked files keep an automatic coder in place with an explanation", async () => {
    const setup = await start({ repo: { local: { [OTHER]: { changed: ["a.ts"], untracked: [] } } } })
    const event = await spawn(setup, { agent: "coder" }, "ses_in_other")
    expect((event.input as { sessionID?: string }).sessionID).toBeUndefined()
    expect(setup.worktree.calls).toEqual([])
    // The same call ends: the host reports it from the session that made it.
    const result = await setup.fake.fire.tool("execute.after", { ...completed("ses_x"), sessionID: "ses_in_other" })
    expect((result.result as { content: string }).content).toContain("uncommitted changes to tracked files")
    expect((result.result as { content: string }).content).toContain("Passing `worktree` forces a lane.")
    await spawn(setup, { agent: "coder", worktree: "feat" }, "ses_in_other")
    expect(setup.worktree.calls[0]?.method).toBe("create")
  })

  test("untracked caller files alone do not skip isolation", async () => {
    const setup = await start({ repo: { local: { [REPO]: { changed: [], untracked: ["new.ts"] } } } })
    await spawn(setup, { agent: "coder" })
    expect(setup.worktree.calls[0]?.method).toBe("create")
  })
  test.each([{ worktree: false }, { prompt: "Working directory: /elsewhere/repo" }])("skips unneeded lanes: %j", async (input) => {
    const setup = await start()
    const event = await spawn(setup, input)
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.calls.some((call) => call.method === "session.create")).toBe(false)
    expect((event.input as Record<string, unknown>).worktree).toBeUndefined()
  })
  test("runs an opted-in subagent in a new worktree", async () => {
    const setup = await start()
    const event = await spawn(setup)
    const { fake, worktree } = setup

    expect(fake.asserts).toEqual([
      expect.objectContaining({ action: "subagent", resources: ["general"], sessionID: PARENT }),
    ])
    expect(worktree.calls).toEqual([
      { method: "create", input: { projectID: "prj", name: "subagent-write-hello-abc123", branch: BASE } },
    ])
    const create = fake.calls.find((entry) => entry.method === "session.create")
    expect(create?.input).toEqual({
      parentID: PARENT,
      title: "Write hello",
      agent: "general",
      model: { id: "m", providerID: "p" },
    })
    expect(fake.calls.find((entry) => entry.method === "session.move")?.input).toEqual({
      sessionID: "ses_fake1",
      directory: "/wt/subagent-write-hello-abc123",
    })
    expect(lane(fake)).toEqual({
      child: "ses_fake1",
      parent: PARENT,
      projectID: "prj",
      directory: "/wt/subagent-write-hello-abc123",
      branch: "subagent-write-hello-abc123",
      base: BASE,
      mainAtCreation: BASE,
      target: "main",
      parentDir: REPO,
      repository: { commonDir: realpathSync(setup.common), rootCommit: ROOT },
      title: "Write hello",
      state: "active",
    })
    const input = event.input as unknown as { sessionID: string; prompt: string }
    expect(input.sessionID).toBe("ses_fake1")
    expect(input.prompt.startsWith(SUBAGENT_PREAMBLE)).toBe(true)
    expect(input.prompt).toContain("/wt/subagent-write-hello-abc123")
    expect(input.prompt.endsWith("Write hello.txt")).toBe(true)
  })

  test.each([
    ["the spawn's model and variant", "pinned", { model: "prov/x#high" }, { providerID: "prov", id: "x", variant: "high" }],
    ["the spawn's model without a variant", "pinned", { model: "prov/x" }, { providerID: "prov", id: "x" }],
    ["the agent's model when the spawn names none", "pinned", {}, { id: "y", providerID: "prov" }],
    ["the parent's model when neither names one", "general", {}, { id: "m", providerID: "p" }],
  ])("starts the child on %s", async (_name, agent, extra, expected) => {
    const setup = await start({ opts: { agents: ["pinned", "general"] } })
    await spawn(setup, { agent, description: "Write hello", prompt: "Write hello.txt", ...extra })
    const create = setup.fake.calls.find((entry) => entry.method === "session.create")
    expect((create?.input as { model?: unknown } | undefined)?.model).toEqual(expected)
  })

  test("runs in place and notes it when the repository has no commit yet", async () => {
    const setup = await start({ repo: { unborn: true } })
    const event = await spawn(setup)
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.calls.some((call) => call.method === "session.create")).toBe(false)
    expect((event.input as { sessionID?: string }).sessionID).toBeUndefined()
    const result = await setup.fake.fire.tool("execute.after", {
      ...completed("ses_x"),
      input: { agent: "general", prompt: "x" },
      result: { content: "<subagent>done</subagent>", metadata: {} },
    })
    expect((result as { result: { content: string } }).result.content).toContain(UNBORN_NOTE)
  })

  test("gives a detached worktree (git strategy) a branch", async () => {
    const setup = await start({ strategy: "git" })
    await spawn(setup)
    expect(setup.log).toContainEqual([
      "git",
      "-C",
      "/wt/subagent-write-hello-abc123",
      "switch",
      "--quiet",
      "-c",
      "subagent-write-hello-abc123",
    ])
    expect(lane(setup.fake)?.branch).toBe("subagent-write-hello-abc123")
  })

  test.each([
    ["an agent that is not opted in", { agent: "explore" }, PARENT, {}],
    ["a continuation", { sessionID: "ses_other" }, PARENT, {}],
    ["a child caller", {}, "ses_nested", {}],
    ["a non-git project", {}, PARENT, { git: false }],
    ["a primary agent", { agent: "build" }, PARENT, {}],
    ["a read-only agent", { agent: "reviewer" }, PARENT, {}],
  ] as const)("leaves %s alone", async (_name, input, sessionID, repo) => {
    const setup = await start({ opts: { agents: ["general", "build", "reviewer"] }, repo })
    const original = call(input, sessionID)
    const event = await setup.fake.fire.tool("execute.before", { ...original, input: { ...original.input } })
    expect(event.input).toEqual(original.input)
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.asserts).toEqual([])
  })

  test("an unsupported git refuses a writer instead of starting it in the caller's checkout", async () => {
    const setup = await start({ repo: { version: "git version 2.44.0\n" } })
    await expect(spawn(setup)).rejects.toThrow("needs git 2.45+ for safe automatic merges")
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.calls.some((entry) => entry.method === "session.create")).toBe(false)
  })

  test("a denied permission creates nothing", async () => {
    const setup = await start({
      assert: () => {
        throw new Error("denied")
      },
    })
    await expect(spawn(setup)).rejects.toThrow("denied")
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.calls.some((entry) => entry.method === "session.create")).toBe(false)
  })

  test("a failure after the worktree exists removes it", async () => {
    const setup = await start()
    Object.assign(setup.fake.context.session, {
      move: async () => {
        throw new Error("move failed")
      },
    })
    await expect(spawn(setup)).rejects.toThrow("subagent-worktree: move failed")
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create", "remove"])
    expect(setup.fake.calls.some((entry) => entry.method === "session.remove")).toBe(true)
    expect(lane(setup.fake)).toBeUndefined()
  })
})

describe("worktree argument", () => {
  const subagentTool = {
    name: "subagent",
    description: "Spawns an agent",
    input: { type: "object", properties: { agent: { type: "string" } }, required: ["agent"], additionalProperties: false },
  }
  const moves = (fake: FakeContext) => fake.calls.filter((entry) => entry.method === "session.move").map((entry) => entry.input)

  test("offers worktree on the subagent tool", async () => {
    const { fake, cleanup } = await start({ tools: [subagentTool] })
    const input = fake.tools.get("subagent")?.input as { properties: Record<string, { description: string }>; required: string[] }
    expect(Object.keys(input.properties)).toEqual(["agent", "worktree"])
    expect(input.properties.worktree?.description).toStartWith("New spawns only. Omit for defaults:")
    expect(input.required).toEqual(["agent"])
    expect(fake.tools.get("subagent")?.description).toBe("Spawns an agent")
    await cleanup()
  })

  test("a read-only agent runs in the named worktree", async () => {
    const setup = await start()
    const event = await spawn(setup, { agent: "explore", worktree: OTHER, prompt: `${SUBAGENT_PREAMBLE}\nLook` })
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.asserts).toEqual([expect.objectContaining({ action: "subagent", resources: ["explore"] })])
    expect(setup.fake.calls.find((entry) => entry.method === "session.create")?.input).toEqual(
      expect.objectContaining({ parentID: PARENT, agent: "explore" }),
    )
    expect(moves(setup.fake)).toEqual([{ sessionID: "ses_fake1", directory: OTHER }])
    const input = event.input as Record<string, string>
    expect(input.worktree).toBeUndefined()
    expect(input.sessionID).toBe("ses_fake1")
    expect(input.prompt).toBe(
      `${SUBAGENT_PREAMBLE}\nYou work in the git worktree ${OTHER} (branch feat). Run every command and read every file there.\n\nLook`,
    )
    expect(lane(setup.fake)).toBeUndefined()
  })

  test("a spawn into a worktree waits for the removal holding its lock, and is refused once the worktree is gone", async () => {
    let gone = false
    // The lock's wait loop sleeps only while the lock is busy: its first sleep is the spawn waiting for the holder.
    let waiting!: () => void
    const blocked = new Promise<void>((done) => (waiting = done))
    const sleep = (ms: number) => {
      waiting()
      return new Promise<void>((done) => setTimeout(done, ms))
    }
    const setup = await start({ exists: async (path) => !(gone && path === OTHER), lock: { sleep } })
    let free!: () => void
    let taken!: () => void
    const acquired = new Promise<void>((done) => (taken = done))
    const held = withDiskLock(setup.common, OTHER, { sessionID: "ses_remover", waitMs: 5_000 }, async () => {
      taken()
      await new Promise<void>((done) => (free = done))
    })
    await acquired
    const spawned = spawn(setup, { agent: "explore", worktree: OTHER })
    spawned.catch(() => {})
    await blocked
    expect(moves(setup.fake)).toEqual([])
    gone = true
    free()
    await held
    await expect(spawned).rejects.toThrow(/no longer exists/)
    expect(setup.fake.calls.some((entry) => entry.method === "session.create")).toBe(false)
    expect(moves(setup.fake)).toEqual([])
    await setup.cleanup()
  })

  test("a spawn into a worktree whose lane is being removed is refused", async () => {
    const setup = await start()
    const removing: Lane = {
      child: "ses_old",
      parent: PARENT,
      projectID: "prj",
      directory: OTHER,
      branch: "feat",
      base: BASE,
      parentDir: REPO,
      state: "removing",
      removal: { retireAs: "removed", head: OTHER_HEAD, pending: ["ses_old"] },
    }
    setup.fake.storage.set(laneKey("ses_old"), removing)
    await expect(spawn(setup, { agent: "explore", worktree: OTHER })).rejects.toThrow(/being removed/)
    expect(setup.fake.calls.some((entry) => entry.method === "session.create")).toBe(false)
    await setup.cleanup()
  })

  test("a writer gets a fresh worktree branched from the named worktree's HEAD", async () => {
    const setup = await start({ opts: { base: "main" } })
    await spawn(setup, { worktree: "feat" })
    expect(setup.worktree.calls).toEqual([
      { method: "create", input: { projectID: "prj", name: "subagent-write-hello-abc123", branch: OTHER_HEAD } },
    ])
    expect(lane(setup.fake)).toEqual(
      expect.objectContaining({ base: OTHER_HEAD, target: "feat", parentDir: OTHER, directory: "/wt/subagent-write-hello-abc123" }),
    )
    setup.repo.ahead = 1
    const tool = setup.fake.tools.get(MERGE_TOOL) as unknown as { execute: (i: unknown, c: unknown) => Promise<unknown> }
    await tool.execute({ sessionID: "ses_fake1", method: "wt-merge" }, { sessionID: PARENT, agent: "build", messageID: "m", id: "c" })
    expect(setup.log).toContainEqual(["wt", "-C", "/wt/subagent-write-hello-abc123", "merge", "feat", "--no-squash", "--no-ff", "--no-remove", "--no-hooks"])
  })

  describe("single writer per worktree", () => {
    const running = { busy: 2000 }
    const writerIn = (setup: Setup, id: string, time: Record<string, number>, extra: Record<string, unknown> = {}, directory = OTHER) =>
      setup.fake.sessions.set(id, { id, parentID: PARENT, projectID: "prj", location: { directory }, time, ...extra })
    const sessionID = (event: { input: unknown }) => (event.input as { sessionID?: string }).sessionID

    test("refuses a second writer and names the live session", async () => {
      const setup = await start()
      writerIn(setup, "ses_live", running)
      await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(
        /ses_live.*Send that session a follow-up \(pass sessionID: "ses_live"\).*or stop it first/s,
      )
      expect(setup.fake.calls.some((entry) => entry.method === "session.create")).toBe(false)
    })

    test("refuses a resumed writer that still shows its earlier outcome", async () => {
      const setup = await start()
      writerIn(setup, "ses_resumed", { idle: 1000, busy: 2000 }, { outcome: "interrupted" })
      await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/live writer session ses_resumed/)
    })

    test("allows a writer when the earlier one is idle after its last run", async () => {
      const setup = await start()
      writerIn(setup, "ses_done", { busy: 1000, idle: 2000 }, { outcome: "succeeded" })
      expect(sessionID(await spawn(setup, { agent: "pinned", worktree: "feat" }))).toBe("ses_fake1")
    })

    test("checks the caller's own worktree when it is named", async () => {
      const setup = await start()
      writerIn(setup, "ses_live", running, {}, REPO)
      await expect(spawn(setup, { agent: "pinned", worktree: "main" })).rejects.toThrow(/live writer session ses_live/)
    })

    test("does not check for an agent that gets a fresh lane", async () => {
      const setup = await start()
      writerIn(setup, "ses_live", running)
      await spawn(setup, { agent: "general", worktree: "feat" })
      expect(setup.worktree.calls[0]?.method).toBe("create")
      expect(setup.fake.calls.some((entry) => entry.method === "session.list")).toBe(false)
    })

    test("a read-only agent is unaffected by a live writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_live", running)
      expect(sessionID(await spawn(setup, { agent: "reviewer", worktree: "feat" }))).toBe("ses_fake1")
    })

    test("a live reviewer whose session rules grant edit still blocks a writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_review", running, { agent: "reviewer", permissions: [{ action: "edit", resource: "*", effect: "allow" }] })
      await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/live writer session ses_review/)
    })

    test("a live writer agent whose session rules deny edit does not block a writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_limited", running, { agent: "pinned", permissions: [{ action: "edit", resource: "*", effect: "deny" }] })
      expect(sessionID(await spawn(setup, { agent: "pinned", worktree: "feat" }))).toBe("ses_fake1")
    })

    test("a read-only agent whose parent session grants scoped edit is guarded as a writer", async () => {
      const setup = await start()
      Object.assign(setup.fake.sessions.get(PARENT) ?? {}, { permissions: [{ action: "edit", resource: "src/*", effect: "allow" }] })
      writerIn(setup, "ses_live", running)
      await expect(spawn(setup, { agent: "reviewer", worktree: "feat" })).rejects.toThrow(/live writer session ses_live/)
    })

    test("a spawning agent with a scoped edit ask is guarded as a writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_live", running)
      await expect(spawn(setup, { agent: "asking", worktree: "feat" })).rejects.toThrow(/live writer session ses_live/)
    })

    test("a live agent with a scoped edit ask counts as a writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_asking", running, { agent: "asking" })
      await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/live writer session ses_asking/)
    })

    test("a live reviewer whose session rules ask for scoped edit counts as a writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_review", running, { agent: "reviewer", permissions: [{ action: "edit", resource: "src/*", effect: "ask" }] })
      await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/live writer session ses_review/)
    })

    test("a spawning agent with a scoped edit grant is guarded as a writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_live", running)
      await expect(spawn(setup, { agent: "scoped", worktree: "feat" })).rejects.toThrow(/live writer session ses_live/)
    })

    test("a live reviewer is not a writer", async () => {
      const setup = await start()
      writerIn(setup, "ses_review", running, { agent: "reviewer" })
      expect(sessionID(await spawn(setup, { agent: "pinned", worktree: "feat" }))).toBe("ses_fake1")
    })

    test("resuming the live session itself still works", async () => {
      const setup = await start()
      writerIn(setup, "ses_live", running)
      expect(sessionID(await spawn(setup, { agent: "pinned", sessionID: "ses_live", worktree: "feat" }))).toBe("ses_live")
    })

    test("finds a live writer on a later page", async () => {
      const setup = await start()
      for (let n = 0; n < 101; n++) writerIn(setup, `ses_old${n}`, { busy: 1000, idle: 2000, updated: 5000 })
      writerIn(setup, "ses_late", { ...running, updated: 1 })
      await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/live writer session ses_late/)
    })

    test("allows the spawn and warns when the host cannot list sessions", async () => {
      const setup = await start()
      Object.assign(setup.fake.context.session, {
        list: async () => {
          throw new Error("unavailable")
        },
      })
      await spawn(setup, { agent: "pinned", worktree: "feat" })
      const result = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect((result.result as { content: string }).content).toContain("could not check whether the worktree already has a live writer")
    })

    test("allows the spawn within the deadline and warns when the list never settles", async () => {
      const setup = await start()
      Object.assign(setup.fake.context.session, { list: () => new Promise(() => {}) })
      const started = Date.now()
      const event = await spawn(setup, { agent: "pinned", worktree: "feat" })
      expect(Date.now() - started).toBeLessThan(1000)
      expect(sessionID(event)).toBe("ses_fake1")
      const result = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect((result.result as { content: string }).content).toContain("could not check whether the worktree already has a live writer")
    })
  })

  describe("release of a dead writer", () => {
    const NOW = 1_000_000_000
    const MINUTE = 60_000
    const owned: Lane = { child: "ses_dead", parent: PARENT, projectID: "prj", directory: OTHER, branch: "feat", base: BASE, parentDir: REPO, state: "active" }
    const sessionID = (event: { input: unknown }) => (event.input as { sessionID?: string }).sessionID
    const release = async (setup: Setup, child: string) => {
      const tool = setup.fake.tools.get(MERGE_TOOL) as unknown as { execute: (i: unknown, c: unknown) => Promise<{ content: string; metadata: { ok: boolean } }> }
      return tool.execute({ sessionID: child, method: "release", reason: "its server died" }, { sessionID: PARENT, agent: "build", messageID: "m", id: "c" })
    }
    const interrupts = (setup: Setup) => setup.fake.calls.filter((entry) => entry.method === "session.interrupt").map((entry) => entry.input)
    const claimant = (setup: Setup) => {
      const claim = readClaim(setup.common, OTHER)
      return claim.kind === "present" ? claim.value.sessionID : undefined
    }
    /** A writer `ses_dead` that the user deleted, whose active lane on `feat` in OTHER names PARENT. */
    const dead = async (options: Parameters<typeof start>[0] = {}) => {
      const setup = await start({ now: () => NOW, ...options })
      setup.fake.storage.set(laneKey("ses_dead"), owned)
      return setup
    }

    test("a deleted writer is released and recorded with the writer the worktree was handed to", async () => {
      const setup = await dead()
      expect((await release(setup, "ses_dead")).metadata.ok).toBe(true)
      expect(sessionID(await spawn(setup, { agent: "pinned", worktree: "feat" }))).toBe("ses_fake1")
      expect(setup.fake.storage.get("release/ses_dead")).toEqual({
        child: "ses_dead",
        directory: OTHER,
        by: PARENT,
        at: NOW,
        head: OTHER_HEAD,
        reason: "its server died",
        to: "ses_fake1",
      })
      expect(interrupts(setup)).toEqual([])
    })

    test("the next writer takes over the released writer's lane and its claim, in the same record", async () => {
      const setup = await dead()
      await release(setup, "ses_dead")
      await spawn(setup, { agent: "pinned", worktree: "feat" })
      expect(lanes(setup.fake)).toEqual([{ ...owned, id: "ses_dead", child: "ses_fake1", handedOver: { from: "ses_dead", at: NOW } }])
      expect(claimant(setup)).toBe("ses_fake1")
    })

    test("a writer that another session spawns into the worktree takes over the lane as that session's", async () => {
      const setup = await dead()
      setup.fake.sessions.set("ses_lead2", { id: "ses_lead2", projectID: "prj", location: { directory: REPO }, model: { id: "m", providerID: "p" } })
      await release(setup, "ses_dead")
      await spawn(setup, { agent: "pinned", worktree: "feat" }, "ses_lead2")
      expect(lane(setup.fake, "ses_fake1")?.parent).toBe("ses_lead2")
    })

    test.each([
      ["whose last run never ended and that was active 11 min ago", { busy: NOW - 11 * MINUTE, updated: NOW - 11 * MINUTE }, /the writer is running/],
      ["that has been idle for 10 min", { busy: NOW - 11 * MINUTE, idle: NOW - 10 * MINUTE }, /idle for only 10 min of 30 min/],
    ])("a writer %s is not released", async (_name, time, reason) => {
      const setup = await dead()
      setup.fake.sessions.set("ses_dead", { id: "ses_dead", parentID: PARENT, projectID: "prj", location: { directory: OTHER }, time })
      const result = await release(setup, "ses_dead")
      expect(result.metadata.ok).toBe(false)
      expect(result.content).toMatch(reason)
      expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
      expect(interrupts(setup)).toEqual([])
    })

    describe("a writer whose session still exists", () => {
      const exists = (setup: Setup, time: Record<string, number>, extra: Record<string, unknown> = {}) =>
        setup.fake.sessions.set("ses_dead", { id: "ses_dead", parentID: PARENT, projectID: "prj", location: { directory: OTHER }, time, ...extra })

      test.each([
        ["idle for 31 min", { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE }, {}, /idle for 31 min/],
        ["archived", { busy: NOW - 3 * MINUTE, idle: NOW - 2 * MINUTE, archived: NOW - MINUTE }, {}, /archived and not running/],
        ["interrupted 30 min ago", { busy: NOW - 31 * MINUTE, idle: NOW - 30 * MINUTE }, { outcome: "interrupted" }, /interrupted and idle for 30 min/],
      ])("is released without deleting its session when %s, and its worktree stays", async (_name, time, extra, why) => {
        const setup = await dead()
        exists(setup, time, extra)
        const result = await release(setup, "ses_dead")
        expect(result.metadata.ok).toBe(true)
        expect(result.content).toMatch(why)
        expect(setup.fake.sessions.has("ses_dead")).toBe(true)
        expect(setup.fake.calls.filter((entry) => entry.method === "session.remove")).toEqual([])
        expect(setup.worktree.calls.filter((entry) => entry.method === "remove")).toEqual([])
        expect(interrupts(setup)).toEqual([])
      })

      test("a hung writer is interrupted once it shows no activity for the age, and released when the host reports it idle", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 50 * MINUTE, updated: NOW - 31 * MINUTE })
        Object.assign(setup.fake.context.session, {
          interrupt: async (input: { sessionID: string }) => {
            setup.fake.calls.push({ method: "session.interrupt", input })
            exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW, updated: NOW }, { outcome: "interrupted" })
            return { interrupted: true }
          },
        })
        const result = await release(setup, "ses_dead")
        expect(result.metadata.ok).toBe(true)
        expect(interrupts(setup)).toEqual([{ sessionID: "ses_dead" }])
        expect(sessionID(await spawn(setup, { agent: "pinned", worktree: "feat" }))).toBe("ses_fake1")
        expect(lane(setup.fake, "ses_fake1")?.handedOver).toEqual({ from: "ses_dead", at: NOW })
      })

      test("a writer the host still reports running after the interrupt is refused, and nothing is recorded", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 50 * MINUTE, updated: NOW - 31 * MINUTE })
        const result = await release(setup, "ses_dead")
        expect(result.content).toMatch(/still reports the writer running after it was interrupted/)
        expect(interrupts(setup)).toEqual([{ sessionID: "ses_dead" }])
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
      })

      test("a hung writer with unpushed work is not interrupted and keeps its lane", async () => {
        const setup = await dead({ repo: { unpushed: 1 } })
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 50 * MINUTE, updated: NOW - 31 * MINUTE })
        expect((await release(setup, "ses_dead")).content).toMatch(/1 commit not pushed/)
        expect(interrupts(setup)).toEqual([])
        expect(lane(setup.fake, "ses_dead")).toEqual(owned)
      })

      test("a session that did not spawn the writer, and is not above it, cannot release it", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.sessions.set("ses_stranger", { id: "ses_stranger", projectID: "prj", location: { directory: REPO } })
        const tool = setup.fake.tools.get(MERGE_TOOL) as unknown as { execute: (i: unknown, c: unknown) => Promise<{ content: string }> }
        const result = await tool.execute({ sessionID: "ses_dead", method: "release" }, { sessionID: "ses_stranger", agent: "build", messageID: "m", id: "c" })
        expect(result.content).toMatch(/only the session that spawned the writer, or one of its parent sessions/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
      })

      test("the parent's own parent may release it", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.sessions.set(PARENT, { ...(setup.fake.sessions.get(PARENT) as object), parentID: "ses_root" } as never)
        setup.fake.sessions.set("ses_root", { id: "ses_root", projectID: "prj", location: { directory: REPO } })
        const tool = setup.fake.tools.get(MERGE_TOOL) as unknown as { execute: (i: unknown, c: unknown) => Promise<{ metadata: { ok: boolean } }> }
        expect((await tool.execute({ sessionID: "ses_dead", method: "release" }, { sessionID: "ses_root", agent: "build", messageID: "m", id: "c" })).metadata.ok).toBe(true)
      })

      test("a released writer whose session still exists may not run any tool", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        await release(setup, "ses_dead")
        await expect(
          setup.fake.fire.tool("execute.before", { tool: "bash", sessionID: "ses_dead", agent: "coder", messageID: "m", id: "t", input: { command: "git commit" } }),
        ).rejects.toThrow(/ses_dead was released .* so it may not run tools/)
      })

      test("a writer interrupted 29 min ago is not released yet", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 30 * MINUTE, idle: NOW - 29 * MINUTE }, { outcome: "interrupted" })
        const result = await release(setup, "ses_dead")
        expect(result.content).toMatch(/interrupted and idle for only 29 min of 30 min/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
      })

      /** Runs `during` once, when the release first reads the writer's session (after its fence is up), then answers. */
      const duringRead = (setup: Setup, during: () => void) => {
        const get = setup.fake.context.session.get.bind(setup.fake.context.session)
        let fired = false
        Object.assign(setup.fake.context.session, {
          get: async (input: { sessionID: string }) => {
            if (input.sessionID === "ses_dead" && !fired) {
              fired = true
              during()
            }
            return get(input as never)
          },
        })
      }
      const bash = (setup: Setup) =>
        setup.fake.fire.tool("execute.before", { tool: "bash", sessionID: "ses_dead", agent: "coder", messageID: "m", id: "t", input: { command: "git commit" } })

      test("a host resume whose tool call arrives while the release is fenced waits, and is refused once the release lands", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        let admitted: Promise<unknown> | undefined
        duringRead(setup, () => {
          expect(setup.fake.storage.get("releasing/ses_dead")).toMatchObject({ child: "ses_dead" })
          admitted = bash(setup)
        })
        expect((await release(setup, "ses_dead")).metadata.ok).toBe(true)
        await expect(admitted).rejects.toThrow(/ses_dead was released .* so it may not run tools/)
        expect(setup.fake.storage.get("releasing/ses_dead")).toBeUndefined()
      })

      test("a host resume admitted before the release shows the writer running, so the release is refused and later tools run", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        // The host resumed the writer: its run started, then its first tool call was admitted.
        exists(setup, { busy: NOW, idle: NOW - 31 * MINUTE, updated: NOW })
        await bash(setup)
        const result = await release(setup, "ses_dead")
        expect(result.metadata.ok).toBe(false)
        expect(result.content).toMatch(/the writer is running/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
        expect(setup.fake.storage.get("releasing/ses_dead")).toBeUndefined()
        await bash(setup)
      })

      test("a subagent resume admitted just before the fence goes up is seen in flight, so the release is refused and the resume runs", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        // The resume passes its admission just before the fence goes up, then waits for the worktree's lock the release holds.
        const storageSet = setup.fake.context.storage.set.bind(setup.fake.context.storage)
        const storageGet = setup.fake.context.storage.get.bind(setup.fake.context.storage)
        let resume: Promise<unknown> | undefined
        let admitted = () => {}
        const passed = new Promise<void>((resolve) => {
          admitted = resolve
        })
        Object.assign(setup.fake.context.storage, {
          // The resume's admission reads the record last: once it has, the resume heads for the lock.
          get: async (key: string) => {
            const value = await storageGet(key)
            if (key === "release/ses_dead" && resume !== undefined) admitted()
            return value
          },
          set: async (key: string, value: unknown) => {
            if (key === "releasing/ses_dead" && resume === undefined) {
              resume = spawn(setup, { sessionID: "ses_dead", agent: "coder" })
              await passed
            }
            return storageSet(key, value as never)
          },
        })
        const result = await release(setup, "ses_dead")
        expect(result.metadata.ok).toBe(false)
        expect(result.content).toMatch(/a resume of the writer \(call call_\d+\) was admitted and the host has not confirmed its start/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
        expect(setup.fake.storage.get("releasing/ses_dead")).toBeUndefined()
        expect(sessionID((await resume) as { input: unknown })).toBe("ses_dead")
      })

      test("a subagent resume admitted under the lock before the release keeps the writer at any age, until the host confirms its start", async () => {
        let clock = NOW
        const setup = await dead({ now: () => clock })
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        await spawn(setup, { sessionID: "ses_dead", agent: "coder" })
        // The resume stalls before the host dispatches it; ten idle ages pass.
        clock += 10 * 30 * MINUTE
        const result = await release(setup, "ses_dead")
        expect(result.content).toMatch(/a resume of the writer \(call call_\d+\) was admitted and the host has not confirmed its start/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
        // The host answers the call (here: started in the background): the pending resume goes, and the host state decides.
        await setup.fake.fire.tool("execute.after", { ...completed("ses_dead"), result: { content: "started", metadata: { sessionID: "ses_dead", status: "running" } } })
        expect([...setup.fake.storage.keys()].filter((key) => key.startsWith("inflight/"))).toEqual([])
        exists(setup, { busy: clock - MINUTE, updated: clock })
        expect((await release(setup, "ses_dead")).content).toMatch(/the writer is running/)
      })

      test("a resume refused after its admission leaves nothing pending", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.storage.set("release/ses_dead", { child: "ses_dead", directory: OTHER, by: PARENT, at: NOW, head: OTHER_HEAD, reason: "x" })
        await expect(spawn(setup, { sessionID: "ses_dead", agent: "coder" })).rejects.toThrow(/not resuming ses_dead/)
        expect([...setup.fake.storage.keys()].filter((key) => key.startsWith("inflight/"))).toEqual([])
      })

      test("a fence another server left up is waited for, and its release refuses the tool call", async () => {
        const setup = await dead()
        setup.fake.storage.set("releasing/ses_dead", { child: "ses_dead", token: "elsewhere", at: NOW })
        setTimeout(() => {
          setup.fake.storage.set("release/ses_dead", { child: "ses_dead", directory: OTHER, by: PARENT, at: NOW, head: OTHER_HEAD, reason: "elsewhere" })
          setup.fake.storage.delete("releasing/ses_dead")
        }, 30)
        await expect(bash(setup)).rejects.toThrow(/ses_dead was released/)
      })

      const merge = (setup: Setup, input: Record<string, unknown>, caller = PARENT) => {
        const tool = setup.fake.tools.get(MERGE_TOOL) as unknown as { execute: (i: unknown, c: unknown) => Promise<{ content: string; metadata: { ok: boolean } }> }
        return tool.execute({ sessionID: "ses_dead", method: "release", ...input }, { sessionID: caller, agent: "build", messageID: "m", id: "c" })
      }
      const forceClear = (setup: Setup, caller = PARENT) => merge(setup, { forceClearMarker: true }, caller)
      const bashEnded = (setup: Setup) =>
        setup.fake.fire.tool("execute.after", { tool: "bash", sessionID: "ses_dead", agent: "coder", messageID: "m", id: "t", input: { command: "git commit" }, status: "completed", result: { content: "ok" } })
      const crashed = { child: "ses_dead", token: "crashed", at: NOW - 24 * 60 * MINUTE, holder: { host: hostname(), pid: 4242, instance: "gone" } }
      /** The in-flight entries of ses_dead, whatever their keys. */
      const inflight = (setup: Setup) => [...setup.fake.storage.entries()].filter(([key]) => key.startsWith("inflight/ses_dead/")).map(([, value]) => value)
      /** An entry an earlier OpenCode process (pid 4242, started at `started`) left for a tool call of ses_dead. */
      const leftBy = (started: string) => ({ child: "ses_dead", session: "ses_dead", message: "m0", call: "t9", token: "old-1", kind: "tool", holder: { ...crashed.holder, started } })

      test("a marker never expires: a record write that stalls past a minute, on a clock running ahead, still refuses the tool call", async () => {
        let clock = NOW
        const setup = await dead({ now: () => clock })
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        const storageSet = setup.fake.context.storage.set.bind(setup.fake.context.storage)
        const storageGet = setup.fake.context.storage.get.bind(setup.fake.context.storage)
        let admitted: Promise<unknown> | undefined
        let seen = () => {}
        const markerSeen = new Promise<void>((resolve) => {
          seen = resolve
        })
        Object.assign(setup.fake.context.storage, {
          get: async (key: string) => {
            const value = await storageGet(key)
            if (key === "releasing/ses_dead" && admitted !== undefined) seen()
            return value
          },
          set: async (key: string, value: unknown) => {
            if (key === "release/ses_dead" && admitted === undefined) {
              // The record write stalls; the writer resumes two minutes later, by a clock that runs ahead.
              clock += 2 * MINUTE
              admitted = bash(setup)
              await markerSeen
            }
            return storageSet(key, value as never)
          },
        })
        expect((await release(setup, "ses_dead")).metadata.ok).toBe(true)
        await expect(admitted).rejects.toThrow(/ses_dead was released .* so it may not run tools/)
        expect(setup.fake.storage.get("releasing/ses_dead")).toBeUndefined()
        expect([...setup.fake.storage.keys()].filter((key) => key.startsWith("inflight/"))).toEqual([])
      })

      test("a tool call admitted before the marker holds the writer until it ends, even while the host reports the writer idle", async () => {
        const setup = await dead()
        // The host state lags: it still shows the writer idle while its tool call runs.
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        await bash(setup)
        expect(inflight(setup)).toEqual([expect.objectContaining({ child: "ses_dead", session: "ses_dead", message: "m", call: "t", kind: "tool" })])
        const held = await release(setup, "ses_dead")
        expect(held.metadata.ok).toBe(false)
        expect(held.content).toMatch(/a tool call of the writer \(t\) was admitted and has not ended/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
        expect(setup.fake.storage.get("releasing/ses_dead")).toBeUndefined()
        await bashEnded(setup)
        expect(inflight(setup)).toEqual([])
        expect((await release(setup, "ses_dead")).metadata.ok).toBe(true)
      })

      test("a tool call that registers just before the marker is written is seen by the release, and then runs", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        const storageSet = setup.fake.context.storage.set.bind(setup.fake.context.storage)
        let raced: { metadata: { ok: boolean }; content: string } | undefined
        Object.assign(setup.fake.context.storage, {
          set: async (key: string, value: unknown) => {
            await storageSet(key, value as never)
            // The whole release runs between the call's registration and its read of the marker.
            if (key.startsWith("inflight/ses_dead/") && raced === undefined) raced = await release(setup, "ses_dead")
          },
        })
        await bash(setup)
        expect(raced?.metadata.ok).toBe(false)
        expect(raced?.content).toMatch(/a tool call of the writer \(t\)/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
      })

      test("an interrupted tool call, which gets no execute.after, holds the writer while its process lives, although the host reports it idle", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 50 * MINUTE, updated: NOW - 31 * MINUTE })
        // The hung call ignores cancellation: the host interrupts its fiber and settles idle, and never runs execute.after.
        await bash(setup)
        Object.assign(setup.fake.context.session, {
          interrupt: async (input: { sessionID: string }) => {
            setup.fake.calls.push({ method: "session.interrupt", input })
            exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW, updated: NOW }, { outcome: "interrupted" })
            return { interrupted: true }
          },
        })
        const held = await release(setup, "ses_dead")
        expect(interrupts(setup)).toEqual([{ sessionID: "ses_dead" }])
        expect(held.metadata.ok).toBe(false)
        expect(held.content).toMatch(/a tool call of the writer \(t\) was admitted and has not ended.*until its OpenCode process exits/)
        // Idle for longer than any wait changes nothing, and the parent may not force-clear it while this process lives.
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 60 * MINUTE }, { outcome: "interrupted" })
        expect((await release(setup, "ses_dead")).metadata.ok).toBe(false)
        expect((await forceClear(setup)).content).toMatch(/the in-flight tool call t \(its holder is alive\)/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
        expect(inflight(setup)).toHaveLength(1)
      })

      test("an entry left by another process holds the writer while that process runs, and not once it exited or its pid was reused", async () => {
        let alive = true
        let started = "ps:1796378400"
        const setup = await dead({ pidAlive: (pid) => pid === 4242 && alive, processStarted: async (pid) => (pid === 4242 ? started : undefined) })
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.storage.set("inflight/ses_dead/old", leftBy("ps:1796378400"))
        expect((await release(setup, "ses_dead")).content).toMatch(/a tool call of the writer \(t9\)/)
        expect((await forceClear(setup)).content).toMatch(/the in-flight tool call t9 \(its holder is alive\)/)
        // The pid now names a process that started later: the holder is gone.
        started = "ps:1796461200"
        expect((await release(setup, "ses_dead")).metadata.ok).toBe(true)
      })

      test("an entry with a legacy local-time start stamp cannot be compared, so its live pid holds the writer", async () => {
        const setup = await dead({ pidAlive: (pid) => pid === 4242, processStarted: async () => "ps:1796461200" })
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.storage.set("inflight/ses_dead/old", leftBy("Mon Dec  1 10:00:00 2026"))
        expect((await release(setup, "ses_dead")).content).toMatch(/a tool call of the writer \(t9\)/)
        expect((await forceClear(setup)).content).toMatch(/the in-flight tool call t9 \(its holder is alive\)/)
      })

      test("an entry whose process exited no longer holds the writer", async () => {
        const setup = await dead({ pidAlive: () => false, processStarted: async () => "ps:1796378400" })
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.storage.set("inflight/ses_dead/old", leftBy("ps:1796378400"))
        expect((await release(setup, "ses_dead")).metadata.ok).toBe(true)
      })

      test("a holder whose start time cannot be read counts as alive", async () => {
        const setup = await dead({ pidAlive: (pid) => pid === 4242, processStarted: async () => undefined })
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.storage.set("inflight/ses_dead/old", leftBy("ps:1796378400"))
        expect((await release(setup, "ses_dead")).content).toMatch(/a tool call of the writer \(t9\)/)
      })

      test("another call's end with the same provider call id leaves a pending resume in place", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        // The parent's resume (PARENT, msg_1, call_1) is admitted and stalls before the host dispatches it.
        await spawn(setup, { sessionID: "ses_dead", agent: "coder" })
        // Two other calls with the provider id call_1 end: one in another session, one in another message of the parent.
        for (const [sessionID, messageID] of [["ses_other", "msg_1"], [PARENT, "msg_9"]] as const) {
          await setup.fake.fire.tool("execute.after", { tool: "bash", sessionID, agent: "build", messageID, id: "call_1", input: {}, status: "completed", result: { content: "ok" } })
        }
        expect(inflight(setup)).toEqual([expect.objectContaining({ kind: "resume", session: PARENT, message: "msg_1", call: "call_1" })])
        expect((await release(setup, "ses_dead")).content).toMatch(/a resume of the writer \(call call_1\) was admitted/)
        // The resume's own call ends: its entry goes.
        await setup.fake.fire.tool("execute.after", completed("ses_dead"))
        expect(inflight(setup)).toEqual([])
      })

      test("a marker a crashed release left refuses the writer's tool calls at any age, until the parent clears it", async () => {
        const setup = await dead({ admitWaitMs: 0, pidAlive: () => false })
        setup.fake.storage.set("releasing/ses_dead", crashed)
        await expect(bash(setup)).rejects.toThrow(/a release of ses_dead is in progress.*forceClearMarker/)
        expect(inflight(setup)).toEqual([])
        const cleared = await forceClear(setup)
        expect(cleared.metadata.ok).toBe(true)
        expect(cleared.content).toMatch(/cleared the release marker of ses_dead\. ses_dead is not released/)
        expect(setup.fake.storage.get("releasing/ses_dead")).toBeUndefined()
        await bash(setup)
      })

      test("clearing is refused while the marker's holder process lives, or runs on another machine", async () => {
        const setup = await dead({ pidAlive: (pid) => pid === 4242 })
        setup.fake.storage.set("releasing/ses_dead", crashed)
        const alive = await forceClear(setup)
        expect(alive.metadata.ok).toBe(false)
        expect(alive.content).toMatch(/the release marker of ses_dead \(its holder is alive\)/)
        setup.fake.storage.set("releasing/ses_dead", { ...crashed, holder: { ...crashed.holder, host: "elsewhere", pid: 1 } })
        expect((await forceClear(setup)).content).toMatch(/its holder runs on another machine/)
        expect(setup.fake.storage.get("releasing/ses_dead")).toMatchObject({ token: "crashed" })
      })

      test("clearing is refused for this instance's own call in flight, and clears a dead process's entry", async () => {
        const setup = await dead({ pidAlive: () => false })
        exists(setup, { busy: NOW - 5 * MINUTE, idle: NOW - 31 * MINUTE, updated: NOW - MINUTE })
        await bash(setup)
        expect((await forceClear(setup)).content).toMatch(/the in-flight tool call t \(its holder is alive\)/)
        await bashEnded(setup)
        setup.fake.storage.set("inflight/ses_dead/t9", leftBy("Mon Dec  1 10:00:00 2026"))
        const cleared = await forceClear(setup)
        expect(cleared.metadata.ok).toBe(true)
        expect(cleared.content).toMatch(/the in-flight tool call t9/)
        expect(setup.fake.storage.get("inflight/ses_dead/t9")).toBeUndefined()
      })

      test("only the writer's lineage may clear its fence", async () => {
        const setup = await dead({ pidAlive: () => false })
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        setup.fake.storage.set("releasing/ses_dead", crashed)
        setup.fake.sessions.set("ses_stranger", { id: "ses_stranger", projectID: "prj", location: { directory: REPO } })
        expect((await forceClear(setup, "ses_stranger")).content).toMatch(/only the session that spawned the writer, or one of its parent sessions, can clear its fence/)
        expect(setup.fake.storage.get("releasing/ses_dead")).toEqual(crashed)
      })

      test("a host that does not keep the fence refuses the release", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        const set = setup.fake.context.storage.set.bind(setup.fake.context.storage)
        Object.assign(setup.fake.context.storage, {
          set: async (key: string, value: unknown) => (key.startsWith("releasing/") ? undefined : set(key, value as never)),
        })
        const result = await release(setup, "ses_dead")
        expect(result.content).toMatch(/cannot fence its execution/)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
      })
    })

    describe("release on spawn, without a release call", () => {
      const exists = (setup: Setup, time: Record<string, number>) =>
        setup.fake.sessions.set("ses_dead", { id: "ses_dead", parentID: PARENT, projectID: "prj", location: { directory: OTHER }, time })

      test("a writer spawned into the caller's own worktree takes over the stopped writer's lane through the locked handover", async () => {
        const setup = await dead()
        setup.fake.sessions.set(PARENT, { ...(setup.fake.sessions.get(PARENT) as object), location: { directory: OTHER } } as never)
        const event = await spawn(setup, { agent: "pinned", worktree: "feat" })
        expect(sessionID(event)).toBe("ses_fake1")
        expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: OTHER })
        expect(lanes(setup.fake)).toEqual([{ ...owned, id: "ses_dead", child: "ses_fake1", handedOver: { from: "ses_dead", at: NOW } }])
        expect(claimant(setup)).toBe("ses_fake1")
        expect(setup.fake.storage.get("release/ses_dead")).toMatchObject({ reason: "released on spawn: its session is deleted", to: "ses_fake1" })
      })

      test("a deleted writer's lane goes to the next writer spawned into the worktree", async () => {
        const setup = await dead()
        await spawn(setup, { agent: "pinned", worktree: "feat" })
        expect(lanes(setup.fake)).toEqual([{ ...owned, id: "ses_dead", child: "ses_fake1", handedOver: { from: "ses_dead", at: NOW } }])
        expect(claimant(setup)).toBe("ses_fake1")
        expect(setup.fake.storage.get("release/ses_dead")).toMatchObject({ by: PARENT, reason: "released on spawn: its session is deleted", to: "ses_fake1" })
        expect(interrupts(setup)).toEqual([])
      })

      test("an idle writer's lane goes to the next writer once it has been idle for the age", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 32 * MINUTE, idle: NOW - 31 * MINUTE })
        await spawn(setup, { agent: "pinned", worktree: "feat" })
        expect(lane(setup.fake, "ses_fake1")?.handedOver).toEqual({ from: "ses_dead", at: NOW })
        expect(setup.fake.sessions.has("ses_dead")).toBe(true)
      })

      test.each([
        ["idle for less than the age", {}, { busy: NOW - 11 * MINUTE, idle: NOW - 10 * MINUTE }, /idle for only 10 min/],
        ["with unpushed work", { repo: { unpushed: 2 } }, undefined, /2 commits not pushed/],
        ["with uncommitted work", { repo: { dirty: true } }, undefined, /uncommitted changes/],
      ] as const)("a writer %s keeps its lane, and the spawn result says why", async (_name, options, time, reason) => {
        const setup = await dead(options)
        if (time) exists(setup, time)
        await spawn(setup, { agent: "pinned", worktree: "feat" })
        expect(lane(setup.fake, "ses_dead")).toEqual(owned)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
        const after = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
        expect(JSON.stringify(after)).toMatch(new RegExp(`stays with ses_dead: .*${reason.source}`))
      })

      test("a live writer refuses the spawn and keeps its lane", async () => {
        const setup = await dead()
        exists(setup, { busy: NOW - 40 * MINUTE, idle: NOW - 50 * MINUTE })
        await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/already has a live writer session ses_dead/)
        expect(lane(setup.fake, "ses_dead")).toEqual(owned)
      })

      test("a spawn by a session outside the writer's lineage does not release its lane", async () => {
        const setup = await dead()
        setup.fake.sessions.set("ses_lead2", { id: "ses_lead2", projectID: "prj", location: { directory: REPO }, model: { id: "m", providerID: "p" } })
        await spawn(setup, { agent: "pinned", worktree: "feat" }, "ses_lead2")
        expect(lane(setup.fake, "ses_dead")).toEqual(owned)
        expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
      })
    })

    test.each([
      ["uncommitted changes", { dirty: true }, /uncommitted changes/],
      ["commits missing from its upstream", { unpushed: 1 }, /1 commit not pushed/],
      ["a branch with no upstream", { upstream: false }, /no upstream/],
    ] as const)("a worktree with %s is not released", async (_name, repo, reason) => {
      const setup = await dead({ repo })
      const result = await release(setup, "ses_dead")
      expect(result.metadata.ok).toBe(false)
      expect(result.content).toMatch(reason)
      expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
    })

    test("a worktree that another session holds for its running work is not released", async () => {
      const setup = await dead()
      setHold(setup.common, OTHER, "ses_other", [{ kind: "shell", id: "sh_1" }], NOW)
      const result = await release(setup, "ses_dead")
      expect(result.content).toMatch(/work is still running on the worktree/)
      expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
    })

    test("a release is refused when the session lookup fails", async () => {
      const setup = await dead()
      const get = setup.fake.context.session.get.bind(setup.fake.context.session)
      Object.assign(setup.fake.context.session, {
        get: async (input: { sessionID: string }) => {
          if (input.sessionID === "ses_dead") throw new Error("database is locked")
          return get(input as never)
        },
      })
      expect((await release(setup, "ses_dead")).content).toMatch(/cannot read session state/)
      expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
    })

    test("a release fails, and records nothing, when the worktree cannot be locked", async () => {
      const setup = await dead({ commonDir: async () => undefined })
      await expect(release(setup, "ses_dead")).rejects.toThrow(/no git common directory to lock/)
      expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
    })

    test.each([
      ["HEAD moved", { heads: { [OTHER]: "1111111111111111111111111111111111111111" } }, /HEAD moved from fedcba987654 to 111111111111/],
      ["the tree has uncommitted changes", { dirty: true }, /uncommitted changes/],
      ["a commit is not pushed", { unpushed: 1 }, /not pushed/],
    ] as const)("when %s after the release, the next writer does not take over the lane, and the release is voided", async (_name, change, reason) => {
      const setup = await dead()
      await release(setup, "ses_dead")
      Object.assign(setup.repo, "heads" in change ? { heads: { ...setup.repo.heads, ...change.heads } } : change)
      await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(reason)
      expect(lane(setup.fake, "ses_dead")).toEqual(owned)
      expect(lane(setup.fake, "ses_fake1")).toBeUndefined()
      expect(setup.fake.storage.get("release/ses_dead")).toBeUndefined()
    })

    test("a released writer cannot be resumed", async () => {
      const setup = await dead()
      await release(setup, "ses_dead")
      await expect(spawn(setup, { agent: "pinned", sessionID: "ses_dead", prompt: "go on" })).rejects.toThrow(/ses_dead was released/)
    })

    test("a second release queued behind the first is refused under the lock", async () => {
      const setup = await dead()
      let open: () => void = () => {}
      const gate = new Promise<void>((done) => (open = done))
      let arrive: () => void = () => {}
      const reached = new Promise<void>((done) => (arrive = done))
      let held = false
      setup.repo.onCommand = async (cmd) => {
        if (held || cmd !== "status --porcelain") return
        held = true
        arrive()
        await gate
      }
      const first = release(setup, "ses_dead")
      await reached
      // It passed the check before the lock: the first had not written its record yet.
      const second = release(setup, "ses_dead")
      open()
      expect((await first).metadata.ok).toBe(true)
      expect((await second).content).toMatch(/already released/)
    })

    describe("a released writer's lane", () => {
      describe("the handover is one write of the same record", () => {
        // An empty lane (HEAD at its base): a removal through it would pass every tree proof.
        const empty: Lane = { ...owned, base: OTHER_HEAD }
        const record = { child: "ses_dead", directory: OTHER, by: PARENT, at: NOW, head: OTHER_HEAD, reason: "its server died" }
        /** The sweep only looks at lanes of the host's project. */
        const inProject = (fake: FakeContext) =>
          Object.assign(fake.context, { location: { ...(fake.context.location as object), directory: REPO, project: { id: "prj" } } })
        const prune = async (setup: Setup, lifecycle: Lifecycle) => {
          const tool = setup.fake.tools.get(SWEEP_TOOL) as unknown as { execute: (i: unknown, c: unknown) => Promise<{ content: string }> }
          await tool.execute({ mode: "prune" }, { sessionID: PARENT, agent: "build", messageID: "m", id: "c" })
          await lifecycle.settle()
        }
        const removals = (setup: Setup) => setup.worktree.calls.filter((call) => call.method === "remove")
        /** A writer that went idle in the worktree: live, so its lane keeps the worktree. */
        const idleIn = (fake: FakeContext, id: string) =>
          fake.sessions.set(id, { id, parentID: PARENT, projectID: "prj", location: { directory: OTHER }, time: { busy: NOW - 2, idle: NOW - 1 } })
        const claimFor = (common: string, sessionID: string) =>
          writeClaim(common, { directory: OTHER, branch: "feat", sessionID, parentID: PARENT, createdAt: NOW })
        const taken = (child: string, from = "ses_dead") => ({ ...empty, id: "ses_dead", child, parent: PARENT, handedOver: { from, at: NOW } })

        test("a restart before the write leaves the released lane as it was, and the next writer takes it over", async () => {
          let lifecycle!: Lifecycle
          const setup = await start({
            now: () => NOW,
            onLifecycle: (value) => (lifecycle = value),
            seed: (fake, common) => {
              fake.storage.set(laneKey("ses_dead"), empty)
              fake.storage.set("release/ses_dead", record)
              // The spawn that crashed had moved its child in and written the claim for it.
              idleIn(fake, "ses_next")
              claimFor(common, "ses_next")
            },
          })
          await lifecycle.settle()
          expect(lanes(setup.fake)).toEqual([empty])
          await spawn(setup, { agent: "pinned", worktree: "feat" })
          expect(lanes(setup.fake)).toEqual([taken("ses_fake1")])
          expect(claimant(setup)).toBe("ses_fake1")
        })

        test("a restart after the write leaves one lane, the successor's, and a prune keeps its worktree", async () => {
          let lifecycle!: Lifecycle
          const setup = await start({
            now: () => NOW,
            onLifecycle: (value) => (lifecycle = value),
            seed: (fake, common) => {
              inProject(fake)
              // The audit write of `to` after the handover was lost: nothing depends on it.
              fake.storage.set(laneKey("ses_dead"), taken("ses_next"))
              fake.storage.set("release/ses_dead", record)
              idleIn(fake, "ses_next")
              claimFor(common, "ses_next")
            },
          })
          await lifecycle.settle()
          await prune(setup, lifecycle)
          expect(removals(setup)).toEqual([])
          expect(setup.fake.sessions.get("ses_next")?.location).toEqual({ directory: OTHER })
          expect(lanes(setup.fake)).toEqual([taken("ses_next")])
          expect(claimant(setup)).toBe("ses_next")
        })

        test("a failed write of the lane record leaves the released lane and its claim, and the next spawn hands over", async () => {
          const setup = await dead()
          await release(setup, "ses_dead")
          // The handover's one record write fails once, after the claim was written for the new writer.
          let claimedFirst: string | undefined
          let fail = true
          const set = setup.fake.context.storage.set.bind(setup.fake.context.storage)
          Object.assign(setup.fake.context.storage, {
            set: async (key: string, value: { child?: string }) => {
              if (fail && key === laneKey("ses_dead") && value.child !== "ses_dead") {
                fail = false
                claimedFirst = claimant(setup)
                throw new Error("storage unavailable")
              }
              return set(key, value as never)
            },
          })
          await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/storage unavailable/)
          // No lane record without its claim: the claim named the new writer before the record's write.
          expect(claimedFirst).toBe("ses_fake1")
          expect(lanes(setup.fake)).toEqual([owned])
          expect(claimant(setup)).toBe("ses_dead")
          await spawn(setup, { agent: "pinned", worktree: "feat" })
          expect(lanes(setup.fake)).toEqual([{ ...owned, id: "ses_dead", child: "ses_fake2", handedOver: { from: "ses_dead", at: NOW } }])
          expect(claimant(setup)).toBe("ses_fake2")
        })

        test("a second writer cannot take a handed-over lane without a release of its current writer", async () => {
          const setup = await dead({ repo: {} })
          await release(setup, "ses_dead")
          await spawn(setup, { agent: "pinned", worktree: "feat" })
          idleIn(setup.fake, "ses_fake1")
          await expect(spawn(setup, { agent: "pinned", worktree: "feat" })).rejects.toThrow(/was handed to ses_fake1, whose lane it is/)
          expect(lanes(setup.fake)).toEqual([{ ...owned, id: "ses_dead", child: "ses_fake1", parent: PARENT, handedOver: { from: "ses_dead", at: NOW } }])
          expect(claimant(setup)).toBe("ses_fake1")
        })

        test("a successor whose spawn failed after the write is released by the normal rule, and the next writer takes the lane", async () => {
          const setup = await dead()
          await release(setup, "ses_dead")
          await spawn(setup, { agent: "pinned", worktree: "feat" })
          // The subagent call failed after the handover, and its session was deleted.
          await setup.fake.fire.tool("execute.after", {
            ...completed("ses_fake1"),
            status: "error",
            error: new ToolError({ message: "provider failed", metadata: { sessionID: "ses_fake1" } }),
          })
          setup.fake.sessions.delete("ses_fake1")
          expect((await release(setup, "ses_fake1")).metadata.ok).toBe(true)
          await spawn(setup, { agent: "pinned", worktree: "feat" })
          expect(lanes(setup.fake)).toEqual([{ ...owned, id: "ses_dead", child: "ses_fake2", parent: PARENT, handedOver: { from: "ses_fake1", at: NOW } }])
          expect(claimant(setup)).toBe("ses_fake2")
        })

        test("two plugin instances that hand the same release over race: one write wins, the other is refused and writes nothing", async () => {
          const a = await dead()
          await release(a, "ses_dead")
          // A second server of the same repository: the same plugin storage and the same git common directory.
          const b = await start({ now: () => NOW, commonDir: async () => a.common, seed: (fake) => Object.assign(fake.context.storage, a.fake.context.storage) })
          const create = b.fake.context.session.create.bind(b.fake.context.session)
          Object.assign(b.fake.context.session, { create: (input: Record<string, unknown>) => create({ ...input, id: "ses_b1" } as never) })
          // Both servers read one session database: each sees the other's new writer.
          const getA = a.fake.context.session.get.bind(a.fake.context.session)
          const getB = b.fake.context.session.get.bind(b.fake.context.session)
          Object.assign(b.fake.context.session, { get: (input: { sessionID: string }) => (a.fake.sessions.has(input.sessionID) ? getA(input as never) : getB(input as never)) })
          Object.assign(a.fake.context.session, { get: (input: { sessionID: string }) => (b.fake.sessions.has(input.sessionID) ? getB(input as never) : getA(input as never)) })
          const results = await Promise.allSettled([spawn(a, { agent: "pinned", worktree: "feat" }), spawn(b, { agent: "pinned", worktree: "feat" })])
          const won = results.flatMap((result, index) => (result.status === "fulfilled" ? [index === 0 ? "ses_fake1" : "ses_b1"] : []))
          const refused = results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []))
          expect(won).toHaveLength(1)
          expect(refused).toEqual([expect.stringMatching(/was handed to ses_(fake|b)1, whose lane it is|no longer belongs to the released ses_dead/)])
          const [winner = "none"] = won
          expect(lanes(a.fake)).toEqual([{ ...owned, id: "ses_dead", child: winner, parent: PARENT, handedOver: { from: "ses_dead", at: NOW } }])
          expect(claimant(a)).toBe(winner)
          expect((a.fake.storage.get("release/ses_dead") as { to?: string }).to).toBe(winner)
        })
      })
      test("a stale copy of the old lane, saved after the handover, does not come back or take the claim", async () => {
        let lifecycle!: Lifecycle
        const setup = await dead({ debounceMs: 1, onLifecycle: (value) => (lifecycle = value) })
        await release(setup, "ses_dead")
        await spawn(setup, { agent: "pinned", worktree: "feat" })
        // The lifecycle read the lanes before the handover: its scan still returns the old lane.
        const scan = setup.fake.context.storage.scan.bind(setup.fake.context.storage)
        Object.assign(setup.fake.context.storage, {
          scan: async (input: { prefix: string }) => {
            const page = await scan(input as never)
            return input.prefix === LANE_PREFIX ? { ...page, entries: [...page.entries, { key: laneKey("ses_dead"), value: owned }] } : page
          },
        })
        lifecycle.handleEvent({ id: "evt_1", type: "session.execution.interrupted", data: { sessionID: "ses_dead", reason: "user" } })
        await lifecycle.settle()
        expect(lane(setup.fake, "ses_dead")).toBeUndefined()
        expect(claimant(setup)).toBe("ses_fake1")
      })

      test("a lifecycle write of the old lane that waits on the handover's lock does not take the claim back", async () => {
        let lifecycle!: Lifecycle
        let waiting: () => void = () => {}
        const queued = new Promise<void>((done) => (waiting = done))
        // The lock's wait loop sleeps only while the lock is busy: its first sleep is the lifecycle waiting on the handover.
        // Each retry waits one event-loop turn instead of the lock's back-off, so the test waits on no clock.
        const sleep = () => {
          waiting()
          return new Promise<void>((done) => setImmediate(done))
        }
        const setup = await dead({ debounceMs: 1, onLifecycle: (value) => (lifecycle = value), lock: { sleep } })
        await release(setup, "ses_dead")
        let open: () => void = () => {}
        const gate = new Promise<void>((done) => (open = done))
        let arrive: () => void = () => {}
        const handingOver = new Promise<void>((done) => (arrive = done))
        const set = setup.fake.context.storage.set.bind(setup.fake.context.storage)
        Object.assign(setup.fake.context.storage, {
          // The handover's one write, made under the worktree's lock: held open while the lifecycle queues on that lock.
          set: async (key: string, value: { child?: string }) => {
            if (key === laneKey("ses_dead") && value.child === "ses_fake1") {
              arrive()
              await gate
            }
            return set(key, value as never)
          },
        })
        // The lifecycle read the lanes before the handover: its scan still returns the old lane.
        const scan = setup.fake.context.storage.scan.bind(setup.fake.context.storage)
        Object.assign(setup.fake.context.storage, {
          scan: async (input: { prefix: string }) => {
            const page = await scan(input as never)
            return input.prefix === LANE_PREFIX ? { ...page, entries: [...page.entries, { key: laneKey("ses_dead"), value: owned }] } : page
          },
        })
        const spawned = spawn(setup, { agent: "pinned", worktree: "feat" })
        await handingOver
        lifecycle.handleEvent({ id: "evt_1", type: "session.execution.interrupted", data: { sessionID: "ses_dead", reason: "user" } })
        await queued
        open()
        await spawned
        await lifecycle.settle()
        expect(lane(setup.fake, "ses_dead")).toBeUndefined()
        expect(claimant(setup)).toBe("ses_fake1")
      })
    })
  })

  describe("reservation of a worktree by an in-flight writer spawn", () => {
    const sessionID = (event: { input: unknown }) => (event.input as { sessionID?: string }).sessionID
    const second = (setup: Setup) => setup.fake.fire.tool("execute.before", { ...call({ agent: "pinned", worktree: "feat" }), id: "call_2" })
    const first = (setup: Setup) => spawn(setup, { agent: "pinned", worktree: "feat" })
    const failCreateOnce = (setup: Setup) => {
      const original = setup.fake.context.session.create.bind(setup.fake.context.session)
      let failed = false
      Object.assign(setup.fake.context.session, {
        create: async (input: never) => {
          if (!failed) {
            failed = true
            throw new Error("create failed")
          }
          return original(input)
        },
      })
    }

    test("two concurrent spawns: the second is refused", async () => {
      const setup = await start()
      const results = await Promise.allSettled([first(setup), second(setup)])
      const outcomes = results.map((result) => result.status).sort()
      expect(outcomes).toEqual(["fulfilled", "rejected"])
      const refused = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
      expect(String(refused?.reason)).toMatch(/already has a (live writer session|writer spawn in progress)/)
    })

    test("a later spawn is refused and names the reserving session", async () => {
      const setup = await start()
      await first(setup)
      await expect(second(setup)).rejects.toThrow(/live writer session ses_fake1/)
    })

    test("a spawn that finished releases the worktree", async () => {
      const setup = await start()
      await first(setup)
      await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect(sessionID(await second(setup))).toBe("ses_fake2")
    })

    test("a failed spawn releases the worktree", async () => {
      const setup = await start()
      failCreateOnce(setup)
      await expect(first(setup)).rejects.toThrow(/create failed/)
      expect(sessionID(await second(setup))).toBeDefined()
    })

    test("the reservation expires", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      await first(setup)
      clock += 59_000
      await expect(second(setup)).rejects.toThrow(/writer/)
      clock += 2_000
      expect(sessionID(await second(setup))).toBeDefined()
    })

    const backgroundDone = () => ({
      ...completed("ses_fake1"),
      result: { content: "started", metadata: { sessionID: "ses_fake1", status: "running" } } as Record<string, unknown>,
    })

    test("reserves before the liveness lookup, so a concurrent spawn is refused while it is pending", async () => {
      const setup = await start()
      let open: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      const list = setup.fake.context.session.list.bind(setup.fake.context.session)
      let listing: () => void = () => {}
      const listed = new Promise<void>((resolve) => {
        listing = resolve
      })
      Object.assign(setup.fake.context.session, {
        list: async (input: never) => {
          listing()
          await gate
          return list(input)
        },
      })
      const a = first(setup)
      await listed
      await expect(second(setup)).rejects.toThrow(/writer spawn in progress/)
      open()
      expect(sessionID(await a)).toBe("ses_fake1")
    })

    /** Holds every `session.list` until the returned `open` runs; `listed` resolves at the first one. */
    const gateList = (setup: Setup) => {
      let open: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      let listing: () => void = () => {}
      const listed = new Promise<void>((resolve) => {
        listing = resolve
      })
      const list = setup.fake.context.session.list.bind(setup.fake.context.session)
      Object.assign(setup.fake.context.session, {
        list: async (input: never) => {
          listing()
          await gate
          return list(input)
        },
      })
      return { open, listed }
    }
    const third = (setup: Setup) => setup.fake.fire.tool("execute.before", { ...call({ agent: "pinned", worktree: "feat" }), id: "call_3" })

    test("a refused spawn with the same provider call id in another message leaves the pending reservation in place", async () => {
      const setup = await start()
      const { open, listed } = gateList(setup)
      const a = first(setup)
      await listed
      // (PARENT, msg_2, call_1) collides with the pending spawn's provider id; its refusal must release only its own hold.
      await expect(setup.fake.fire.tool("execute.before", { ...call({ agent: "pinned", worktree: "feat" }), messageID: "msg_2" })).rejects.toThrow(/writer spawn in progress/)
      await expect(third(setup)).rejects.toThrow(/writer spawn in progress/)
      open()
      expect(sessionID(await a)).toBe("ses_fake1")
    })

    test("a background completion with the same provider call id in another message does not attach its child to another reservation", async () => {
      const setup = await start()
      setup.fake.sessions.set("ses_other", { id: "ses_other", projectID: "prj", location: { directory: OTHER }, time: { busy: 2000 } })
      const { open, listed } = gateList(setup)
      const a = first(setup)
      await listed
      // A busy child tied to the pending reservation would drop it; this completion is (PARENT, msg_2, call_1), not that spawn.
      await setup.fake.fire.tool("execute.after", {
        ...completed("ses_other"),
        messageID: "msg_2",
        result: { content: "started", metadata: { sessionID: "ses_other", status: "running" } } as Record<string, unknown>,
      })
      await expect(third(setup)).rejects.toThrow(/writer spawn in progress/)
      open()
      expect(sessionID(await a)).toBe("ses_fake1")
    })

    test("a background child keeps the worktree reserved until it is observed busy", async () => {
      const setup = await start()
      await first(setup)
      await setup.fake.fire.tool("execute.after", backgroundDone())
      await expect(second(setup)).rejects.toThrow(/live writer session ses_fake1/)
    })

    test("a background child that has started is caught by the live lookup, not the reservation", async () => {
      const setup = await start()
      await first(setup)
      await setup.fake.fire.tool("execute.after", backgroundDone())
      Object.assign(setup.fake.sessions.get("ses_fake1") ?? {}, { projectID: "prj", time: { busy: 2000 } })
      await expect(second(setup)).rejects.toThrow(/live writer session ses_fake1/)
      Object.assign(setup.fake.sessions.get("ses_fake1") ?? {}, { time: { busy: 2000, idle: 3000 } })
      expect(sessionID(await second(setup))).toBeDefined()
    })

    test("a background child that never starts frees the worktree when the hold expires", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      await first(setup)
      await setup.fake.fire.tool("execute.after", backgroundDone())
      clock += 59_000
      await expect(second(setup)).rejects.toThrow(/live writer session ses_fake1/)
      clock += 2_000
      expect(sessionID(await second(setup))).toBeDefined()
    })

    /** A first spawn stuck on its permission prompt; `open` lets it continue. */
    const stuckSpawn = async (setup: Setup) => {
      let open: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      let reached: () => void = () => {}
      const waiting = new Promise<void>((resolve) => {
        reached = resolve
      })
      const assertPermission = setup.fake.context.permission.assert.bind(setup.fake.context.permission)
      let waits = 0
      Object.assign(setup.fake.context.permission, {
        assert: async (input: never) => {
          if (waits++ === 0) {
            reached()
            await gate
          }
          return assertPermission(input)
        },
      })
      const outcome = first(setup).then(
        (event) => sessionID(event),
        (error: Error) => error.message,
      )
      await waiting
      return { open, outcome }
    }
    const creates = (setup: Setup) => setup.fake.calls.filter((entry) => entry.method === "session.create")

    test("a spawn whose reservation was replaced while it waited is fenced out and creates no child", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      const stuck = await stuckSpawn(setup)
      clock += 61_000
      expect(sessionID(await second(setup))).toBe("ses_fake1")
      stuck.open()
      expect(await stuck.outcome).toMatch(/took over this worktree/)
      expect(creates(setup)).toHaveLength(1)
    })

    test("a spawn whose reservation merely expired while it waited re-takes it and continues", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      const stuck = await stuckSpawn(setup)
      clock += 61_000
      stuck.open()
      expect(await stuck.outcome).toBe("ses_fake1")
      await expect(second(setup)).rejects.toThrow(/live writer session ses_fake1/)
    })

    test("a spawn that re-takes its expired slot after another writer came and went still releases it on completion", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      const stuck = await stuckSpawn(setup)
      clock += 61_000
      const other = (id: string) => ({ ...call({ agent: "pinned", worktree: "feat" }), id })
      await setup.fake.fire.tool("execute.before", other("call_2"))
      await setup.fake.fire.tool("execute.after", { ...completed("ses_fake1"), id: "call_2" })
      stuck.open()
      expect(await stuck.outcome).toMatch(/^ses_fake/)
      await setup.fake.fire.tool("execute.after", completed("ses_fake2"))
      await expect(setup.fake.fire.tool("execute.before", other("call_3"))).resolves.toBeDefined()
    })

    test("a spawn whose reservation expired is refused when a live writer appeared meanwhile", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      const stuck = await stuckSpawn(setup)
      clock += 61_000
      setup.fake.sessions.set("ses_late", { id: "ses_late", parentID: PARENT, projectID: "prj", location: { directory: OTHER }, time: { busy: 2000 } })
      stuck.open()
      expect(await stuck.outcome).toMatch(/live writer session ses_late/)
      expect(creates(setup)).toHaveLength(0)
    })

    test("a tool error on the first spawn releases the worktree for the next writer", async () => {
      const setup = await start()
      await first(setup)
      // A background spawn that fails still reports `status: "running"`; only a completed call may keep the hold.
      await setup.fake.fire.tool("execute.after", {
        ...completed("ses_fake1"),
        status: "error" as const,
        error: new ToolError({ message: "boom", metadata: { sessionID: "ses_fake1", status: "running" } }),
      } as never)
      expect(sessionID(await second(setup))).toBe("ses_fake2")
    })

    test("a background spawn into the caller's own worktree ties its child to the reservation", async () => {
      const setup = await start()
      const own = (id: string) => setup.fake.fire.tool("execute.before", { ...call({ agent: "pinned", worktree: "main" }), id })
      await own("call_1")
      setup.fake.sessions.set("ses_bg", { id: "ses_bg", parentID: PARENT, projectID: "prj", location: { directory: REPO }, time: { busy: 1000, idle: 2000 } })
      await setup.fake.fire.tool("execute.after", {
        ...completed("ses_bg"),
        input: { agent: "pinned", prompt: "x" },
        result: { content: "started", metadata: { sessionID: "ses_bg", status: "running" } },
      })
      // The child has finished: only the reservation could still block, and it follows the child.
      await expect(own("call_2")).resolves.toBeDefined()
    })

    test("a child lookup that never settles keeps the reservation without hanging the next spawn", async () => {
      const setup = await start()
      await first(setup)
      await setup.fake.fire.tool("execute.after", backgroundDone())
      const get = setup.fake.context.session.get.bind(setup.fake.context.session)
      Object.assign(setup.fake.context.session, {
        get: (input: { sessionID: string }) => (input.sessionID === "ses_fake1" ? new Promise(() => {}) : get(input)),
      })
      const started = Date.now()
      await expect(second(setup)).rejects.toThrow(/live writer session ses_fake1/)
      expect(Date.now() - started).toBeLessThan(1000)
    })

    test("a re-taken reservation keeps the warning when the fresh liveness lookup fails", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      const stuck = await stuckSpawn(setup)
      clock += 61_000
      Object.assign(setup.fake.context.session, {
        list: async () => {
          throw new Error("unavailable")
        },
      })
      stuck.open()
      expect(await stuck.outcome).toBe("ses_fake1")
      const result = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect((result.result as { content: string }).content).toContain("could not check whether the worktree already has a live writer")
    })

    test("a read-only agent neither reserves nor is blocked", async () => {
      const setup = await start()
      await spawn(setup, { agent: "reviewer", worktree: "feat" })
      expect(sessionID(await second(setup))).toBeDefined()
    })
  })

  test("a parent already in a worktree: children start there and writers branch from it", async () => {
    const setup = await start()
    const original = call({ agent: "explore" }, "ses_in_other")
    const event = await setup.fake.fire.tool("execute.before", { ...original, input: { ...original.input } })
    expect(event.input).toEqual(original.input)
    await spawn(setup, {}, "ses_in_other")
    expect(setup.worktree.calls[0]?.input).toEqual(expect.objectContaining({ branch: OTHER_HEAD }))
    expect(lane(setup.fake)).toEqual(expect.objectContaining({ parentDir: OTHER, target: "feat" }))
  })

  test("naming the caller's own worktree only drops the argument for a reader", async () => {
    const setup = await start()
    const event = await spawn(setup, { agent: "reviewer", worktree: "main" })
    expect(event.input).toEqual(call({ agent: "reviewer" }).input)
    expect(setup.fake.calls.some((entry) => entry.method === "session.create")).toBe(false)
  })

  test("a writer that joins the caller's own worktree is created by the plugin and stays in the caller's directory", async () => {
    const setup = await start()
    const event = await spawn(setup, { agent: "explore", worktree: "main" })
    expect(event.input).toEqual({ ...call({ agent: "explore" }).input, sessionID: "ses_fake1" } as never)
    expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: REPO })
    expect(setup.worktree.calls).toEqual([])
  })

  test.each([
    ["a path outside the project", { worktree: "/elsewhere" }, {}, "is not a worktree of this project"],
    ["a non-git caller", { agent: "explore", worktree: OTHER }, { git: false }, "not in a git checkout"],
  ] as const)("refuses %s", async (_name, input, repo, message) => {
    const setup = await start({ repo })
    await expect(spawn(setup, input)).rejects.toThrow(message)
    expect(setup.worktree.calls).toEqual([])
    expect(setup.fake.calls.some((entry) => entry.method === "session.create")).toBe(false)
  })

  test("a failed move removes the child session", async () => {
    const setup = await start()
    Object.assign(setup.fake.context.session, {
      move: async () => {
        throw new Error("move failed")
      },
    })
    await expect(spawn(setup, { agent: "explore", worktree: OTHER })).rejects.toThrow("subagent-worktree: move failed")
    expect(setup.fake.calls.some((entry) => entry.method === "session.remove")).toBe(true)
  })
})

describe("execute.after", () => {
  test("annotates the result and keeps a lane with commits", async () => {
    const setup = await start()
    await spawn(setup)
    setup.repo.ahead = 1
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    const result = event.result as { content: string; metadata: Record<string, unknown> }
    expect(result.content).toStartWith("<subagent>done</subagent>\n\n<subagent-worktree")
    expect(result.content).toContain("Commits ahead of base: 1")
    expect(result.content).toContain(`git -C ${REPO} diff ${BASE.slice(0, 12)}...subagent-write-hello-abc123`)
    expect(result.metadata.worktree).toEqual(expect.objectContaining({ branch: "subagent-write-hello-abc123" }))
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
    expect(lane(setup.fake)?.state).toBe("active")
  })

  test("removes an empty, clean lane and moves the child back", async () => {
    const setup = await start()
    await spawn(setup)
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect((event.result as { content: string }).content).toContain('state="removed"')
    expect(setup.worktree.calls.slice(-2)).toEqual([
      { method: "remove", input: { projectID: "prj", directory: "/wt/subagent-write-hello-abc123", force: false } },
      { method: "refresh", input: { projectID: "prj" } },
    ])
    expect(setup.fake.calls.filter((entry) => entry.method === "session.move").at(-1)?.input).toEqual({
      sessionID: "ses_fake1",
      directory: REPO,
    })
    expect(lane(setup.fake)?.state).toBe("removed")
  })

  test("a new lane is claimed on disk for every other remover to read", async () => {
    const setup = await start()
    await spawn(setup)
    const created = lane(setup.fake)
    expect(created?.state).toBe("active")
    expect(readClaim(setup.common, created?.directory ?? "")).toEqual({
      kind: "present",
      value: expect.objectContaining({
        directory: created?.directory,
        branch: created?.branch,
        sessionID: "ses_fake1",
        parentID: PARENT,
      }),
    })
  })

  test("the claim is deleted when the lane is retired", async () => {
    const setup = await start()
    await spawn(setup)
    const directory = lane(setup.fake)?.directory ?? ""
    await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect(lane(setup.fake)?.state).toBe("removed")
    expect(readClaim(setup.common, directory)).toEqual({ kind: "missing" })
  })

  test("a lane whose claim cannot be placed is not created", async () => {
    const setup = await start({ commonDir: async () => undefined })
    await expect(spawn(setup)).rejects.toThrow("cannot find the git common directory")
    expect(lane(setup.fake)).toBeUndefined()
  })

  test("a resume that races the removal of an empty foreground lane leaves it in place", async () => {
    const setup = await start()
    await spawn(setup)
    let resumed = false
    setup.repo.onCommand = async (cmd) => {
      if (cmd === "status --porcelain" && !resumed) {
        resumed = true
        await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "one more thing" }))
      }
    }
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect(resumed).toBe(true)
    expect((event.result as { content: string }).content).not.toContain('state="removed"')
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
    expect(lane(setup.fake)?.state).toBe("active")
  })

  test("a resume recorded before the call returned no longer holds an empty foreground lane", async () => {
    let clock = 1_000_000
    const setup = await start({ now: () => clock })
    await spawn(setup)
    await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "one more thing" }))
    clock += 1
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect((event.result as { content: string }).content).toContain('state="removed"')
    expect(setup.worktree.calls.filter((entry) => entry.method === "remove")).toHaveLength(1)
    expect(lane(setup.fake)?.state).not.toBe("active")
  })

  // A second resume stamped while a first long call still runs is not that call's own: the first call's end must not remove the lane under it.
  test("a resume stamped during a long call keeps the lane when that call ends", async () => {
    let clock = 1_000_000
    const setup = await start({ now: () => clock })
    await spawn(setup)
    await setup.fake.fire.tool("execute.before", { ...call({ sessionID: "ses_fake1", prompt: "long job" }), id: "call_a" })
    clock += 10
    await setup.fake.fire.tool("execute.before", { ...call({ sessionID: "ses_fake1", prompt: "second" }), id: "call_b" })
    clock += 10
    const event = await setup.fake.fire.tool("execute.after", { ...completed("ses_fake1"), id: "call_a" })
    expect((event.result as { content: string }).content).not.toContain('state="removed"')
    expect(setup.worktree.calls.filter((entry) => entry.method === "remove")).toEqual([])
    expect(lane(setup.fake)?.state).toBe("active")
  })

  test("a second resume with the same provider call id in another message keeps the lane when the first call ends", async () => {
    let clock = 1_000_000
    const setup = await start({ now: () => clock })
    await spawn(setup)
    await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "long job" }))
    clock += 10
    // Provider call ids repeat across messages: this call is (PARENT, msg_2, call_1), not the first one.
    await setup.fake.fire.tool("execute.before", { ...call({ sessionID: "ses_fake1", prompt: "second" }), messageID: "msg_2" })
    clock += 10
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect((event.result as { content: string }).content).not.toContain('state="removed"')
    expect(setup.worktree.calls.filter((entry) => entry.method === "remove")).toEqual([])
    expect(lane(setup.fake)?.state).toBe("active")
  })

  // The fence compares with `>=`: a resume stamped in the very millisecond the removal was decided cannot be ordered, so it keeps the lane.
  test("a resume stamped in the same millisecond as the removal's fence keeps the lane", async () => {
    const setup = await start({ now: () => 1_000_000 })
    await spawn(setup)
    await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "one more thing" }))
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect((event.result as { content: string }).content).not.toContain('state="removed"')
    expect(lane(setup.fake)?.state).toBe("active")
  })

  test("a commit that lands between the empty check and the HEAD read keeps the lane and its branch", async () => {
    const setup = await start()
    await spawn(setup)
    const directory = lane(setup.fake)?.directory ?? ""
    let landed = false
    setup.repo.onCommand = (cmd) => {
      if (cmd === "status --porcelain" && !landed) {
        landed = true
        setup.repo.heads[directory] = "9".repeat(40)
      }
    }
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect(landed).toBe(true)
    expect((event.result as { content: string }).content).not.toContain('state="removed"')
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
    expect(setup.log.some((argv) => argv.includes("update-ref"))).toBe(false)
    expect(lane(setup.fake)?.state).toBe("active")
  })

  test("a resume waiting on the lock revives the lane, and the revived lane and its claim survive the retirement", async () => {
    let resumed: Promise<unknown> | undefined
    let setup: Setup | undefined
    setup = await start({
      onRemove: () => {
        // The removal holds the directory lock; the resume has to queue behind it.
        resumed = setup?.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "again" }))
      },
    })
    // Storage takes a moment to write a retirement, as a real one does.
    const storage = setup.fake.context.storage as unknown as { set: (key: string, value: unknown) => Promise<void> }
    const write = storage.set.bind(storage)
    storage.set = async (key, value) => {
      if ((value as { state?: string })?.state !== undefined && (value as { state: string }).state !== "active") {
        await new Promise((done) => setTimeout(done, 15))
      }
      return write(key, value)
    }
    await spawn(setup)
    await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    await resumed
    const revived = lane(setup.fake)
    expect(setup.worktree.calls.map((entry) => entry.method).filter((method) => method === "create")).toHaveLength(2)
    expect(revived?.state).toBe("active")
    expect(readClaim(setup.common, revived?.directory ?? "").kind).toBe("present")
  })

  test("a resume in another plugin instance that arrives mid-removal waits on the disk lock, then revives the lane", async () => {
    let resumed: Promise<unknown> | undefined
    let b: Setup | undefined
    const a = await start({
      onRemove: () => {
        // Instance A holds the directory's disk lock here; instance B's resume has to queue behind it.
        resumed = outsideLocks(() => b?.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "again" })))
      },
    })
    b = await start({ commonDir: async () => a.common })
    // One lane store behind both instances, as the host has.
    Object.assign(b.fake.context.storage, a.fake.context.storage)
    await spawn(a)
    const session = a.fake.sessions.get("ses_fake1")
    if (session) b.fake.sessions.set("ses_fake1", session)
    await a.fake.fire.tool("execute.after", completed("ses_fake1"))
    await resumed
    expect(a.worktree.calls.map((entry) => entry.method)).toContain("remove")
    expect(b.worktree.calls.map((entry) => entry.method)).toContain("create")
    const revived = lane(a.fake)
    expect(revived?.state).toBe("active")
    expect(readClaim(a.common, revived?.directory ?? "").kind).toBe("present")
    await a.cleanup()
    await b.cleanup()
  })

  describe("the child session decides whether the foreground call removes an empty lane", () => {
    const errored = (child: string) => ({
      ...completed(child),
      status: "error" as const,
      error: new ToolError({ message: "service replaced", metadata: { sessionID: child } }),
    })
    const removed = (setup: Setup) => setup.worktree.calls.some((entry) => entry.method === "remove")
    const branchDeleted = (setup: Setup) => setup.log.some((argv) => argv.includes("update-ref") || argv.includes("branch"))
    const text = (event: unknown) => JSON.stringify(event)
    const failGet = (setup: Setup, error: unknown) => {
      const get = setup.fake.context.session.get.bind(setup.fake.context.session)
      Object.assign(setup.fake.context.session, {
        get: (input: { sessionID: string }) => (input.sessionID === "ses_fake1" ? Promise.reject(error) : get(input)),
      })
    }
    const setTime = (setup: Setup, time: Record<string, number>) => Object.assign(setup.fake.sessions.get("ses_fake1") ?? {}, { time })

    test.each([
      ["busy", { busy: 3000, idle: 2000 }],
      ["idle", { busy: 1000, idle: 2000 }],
      ["archived", { busy: 1000, idle: 2000, archived: 3000 }],
    ])("an error result keeps the lane of a %s child", async (_name, time) => {
      const setup = await start()
      await spawn(setup)
      setTime(setup, time)
      const event = await setup.fake.fire.tool("execute.after", errored("ses_fake1") as never)
      expect(removed(setup)).toBe(false)
      expect(branchDeleted(setup)).toBe(false)
      expect(lane(setup.fake)?.state).toBe("active")
      expect(text(event)).not.toContain('state=\\"removed\\"')
    })

    test("an error result keeps the lane even when the child session is deleted: the sweep decides", async () => {
      const setup = await start()
      await spawn(setup)
      // A recorder that works with a deleted child (the fixture's own removal asserts the child's location and would throw).
      const attempts: unknown[] = []
      Object.assign(setup.fake.context.worktree, { remove: async (input: unknown) => void attempts.push(input) })
      setup.fake.sessions.delete("ses_fake1")
      await setup.fake.fire.tool("execute.after", errored("ses_fake1") as never)
      expect(attempts).toEqual([])
      expect(removed(setup)).toBe(false)
      expect(lane(setup.fake)?.state).toBe("active")
    })

    test("a success removes the empty lane of an archived child", async () => {
      const setup = await start()
      await spawn(setup)
      setTime(setup, { busy: 1000, idle: 2000, archived: 3000 })
      const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect((event.result as { content: string }).content).toContain('state="removed"')
      expect(removed(setup)).toBe(true)
    })

    test("a success keeps the lane of a child that is running again", async () => {
      const setup = await start()
      await spawn(setup)
      setTime(setup, { busy: 3000, idle: 2000 })
      await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect(removed(setup)).toBe(false)
      expect(lane(setup.fake)?.state).toBe("active")
    })

    test("a new execution that starts while the removal waits for the lane lock keeps the lane", async () => {
      // The disk lock calls `sleep` each time it has to wait for another holder: that is the signal that the removal is queued.
      let queued!: () => void
      const waiting = new Promise<void>((done) => (queued = done))
      let armed = false
      const setup = await start({
        lock: {
          sleep: async (ms: number) => {
            if (armed) queued()
            await new Promise((done) => setTimeout(done, Math.min(ms, 5)))
          },
        },
      })
      await spawn(setup)
      const directory = lane(setup.fake)?.directory ?? ""
      // The child is archived when the foreground call returns, so the removal goes ahead; another holder has the lane lock, so it queues.
      setTime(setup, { busy: 1000, idle: 2000, archived: 3000 })
      let free!: () => void
      let taken!: () => void
      const acquired = new Promise<void>((done) => (taken = done))
      const held = withDiskLock(setup.common, directory, { sessionID: "ses_other", waitMs: 5_000 }, async () => {
        taken()
        await new Promise<void>((done) => (free = done))
      })
      await acquired
      armed = true
      const finishing = setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      await waiting
      // A resume unarchives the child and starts a new execution before the removal gets the lock.
      setTime(setup, { busy: 3000, idle: 2000 })
      free()
      await held
      await finishing
      expect(removed(setup)).toBe(false)
      expect(lane(setup.fake)?.state).toBe("active")
    })

    test("a session lookup that fails keeps the lane", async () => {
      const setup = await start()
      await spawn(setup)
      failGet(setup, new Error("503 unavailable"))
      await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect(removed(setup)).toBe(false)
      expect(lane(setup.fake)?.state).toBe("active")
    })

    test.each([
      ["a missing location", Object.assign(new Error("Location not found"), { status: 404 })],
      ["a missing service", Object.assign(new Error("Service not found: SessionService"), { name: "ServiceNotFound" })],
      ["a conflicting status", Object.assign(new Error("no session ses_fake1"), { status: 500 })],
    ])("%s is not a deleted child: the lane is kept", async (_name, error) => {
      const setup = await start()
      await spawn(setup)
      failGet(setup, error)
      await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect(removed(setup)).toBe(false)
      expect(lane(setup.fake)?.state).toBe("active")
    })

  })

  describe("a resume waits for the removal lock and then sees the lane as the removal left it", () => {
    test("a revived lane does not inherit a fence", async () => {
      const setup = await start()
      await spawn(setup)
      await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      const retired = lane(setup.fake)
      expect(retired?.state).toBe("removed")
      setup.fake.storage.set(laneKey("ses_fake1"), { ...retired, fenced: { reason: "host refused", at: 1 } })
      await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "again" }))
      expect(lane(setup.fake)?.state).toBe("active")
      expect(lane(setup.fake)?.fenced).toBeUndefined()
    })

    test("revive refuses a lane whose child cannot be returned: it never reaches the parent's checkout", async () => {
      const setup = await start()
      await spawn(setup)
      await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      setup.repo.git = false
      await expect(setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "again" }))).rejects.toThrow(/not resuming ses_fake1/)
    })
  })

  describe("a child that could not be moved back into its lane", () => {
    const resume = (setup: Setup) => setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "again" }))

    test("a resume of a child that is in the wrong place is restored even when no fence was recorded", async () => {
      const setup = await start()
      await spawn(setup)
      await setup.fake.context.session.move({ sessionID: "ses_fake1", directory: REPO } as never)
      await resume(setup)
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: lane(setup.fake)?.directory })
    })
  })

  describe("resuming a child whose lane was removed", () => {
    const retire = async (setup: Setup) => {
      await spawn(setup)
      await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
      expect(lane(setup.fake)?.state).toBe("removed")
    }
    const creates = (setup: Setup) => setup.worktree.calls.filter((entry) => entry.method === "create").length

    test("gets a fresh worktree, and the ignored `worktree` argument does not skip that", async () => {
      const setup = await start()
      await retire(setup)
      const event = await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "more", worktree: "main" }))
      expect(creates(setup)).toBe(2)
      expect(lane(setup.fake)?.state).toBe("active")
      expect((event.input as { prompt: string }).prompt).toContain("isolated git worktree")
    })

    test("a crash left a lane in removing with its checkout and claim: the resume finishes it and revives the lane", async () => {
      const setup = await start()
      await spawn(setup)
      const active = lane(setup.fake)
      if (!active) throw new Error("no lane")
      expect(readClaim(setup.common, active.directory).kind).toBe("present")
      setup.fake.storage.set(laneKey("ses_fake1"), { ...active, state: "removing", removal: { retireAs: "removed", head: active.base } })
      await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "more" }))
      expect(setup.worktree.calls.filter((entry) => entry.method === "remove")).toEqual([
        { method: "remove", input: { projectID: "prj", directory: active.directory, force: false } },
      ])
      const revived = lane(setup.fake)
      expect(revived?.state).toBe("active")
      expect(setup.worktree.calls.filter((entry) => entry.method === "create")).toHaveLength(2)
    })

    test("a lane left in removing is finished first, then the resume gets a fresh worktree", async () => {
      const setup = await start()
      await retire(setup)
      const retired = lane(setup.fake)
      setup.fake.storage.set(laneKey("ses_fake1"), { ...retired, state: "removing", removal: { retireAs: "removed", head: retired?.base } })
      await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "more" }))
      expect(creates(setup)).toBe(2)
      expect(lane(setup.fake)?.state).toBe("active")
      expect(lane(setup.fake)?.removal).toBeUndefined()
    })

    test("a lane whose removal still has sessions to move refuses the resume and keeps its record", async () => {
      const setup = await start()
      await retire(setup)
      const retired = lane(setup.fake)
      const stuck = { ...retired, state: "removing", removal: { retireAs: "removed", head: retired?.base, pending: ["ses_stuck"] } }
      setup.fake.storage.set(laneKey("ses_fake1"), stuck)
      // A descendant still recorded in the removed worktree, whose move the host fails.
      setup.fake.sessions.set("ses_stuck", { id: "ses_stuck", parentID: "ses_fake1", projectID: "prj", location: { directory: retired?.directory ?? "" }, time: { busy: 1, idle: 2 } })
      const move = setup.fake.context.session.move.bind(setup.fake.context.session)
      setup.fake.context.session.move = (async (input: { sessionID: string }) => {
        if (input.sessionID === "ses_stuck") throw new Error("host down")
        return move(input as never)
      }) as never
      await expect(setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "more" }))).rejects.toThrow(/earlier removal.*not finished/)
      expect(creates(setup)).toBe(1)
      expect(lane(setup.fake)?.state).toBe("removing")
      expect(lane(setup.fake)?.removal?.pending).toEqual(["ses_stuck"])
    })

    test("is refused when it belongs to another session, never run in the parent's checkout", async () => {
      const setup = await start()
      await retire(setup)
      await expect(
        setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "more" }, "ses_stranger")),
      ).rejects.toThrow(/not resuming ses_fake1/)
      expect(creates(setup)).toBe(1)
    })

    test("is refused when the calling checkout is not a git work tree", async () => {
      const setup = await start()
      await retire(setup)
      setup.repo.git = false
      await expect(setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "more" }))).rejects.toThrow(/not a git work tree/)
    })
  })

  test("without that resume the same foreground lane is removed", async () => {
    const setup = await start()
    await spawn(setup)
    const event = await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect((event.result as { content: string }).content).toContain('state="removed"')
  })

  test("a denial delivery recorded for the lane keeps even an empty foreground lane", async () => {
    const setup = await start()
    await spawn(setup)
    const directory = lane(setup.fake)?.directory ?? ""
    writeLanding(setup.common, {
      receiptId: "r1",
      worktree: directory,
      headRefOid: BASE,
      sessionID: PARENT,
      landedAt: 1,
      denied: { at: 2, sessionID: PARENT },
    })
    await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect(lane(setup.fake)?.state).toBe("active")
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
  })

  test("keeps a dirty lane and a background lane", async () => {
    const setup = await start()
    await spawn(setup)
    const running = completed("ses_fake1", "working")
    running.result.metadata = { sessionID: "ses_fake1", status: "running" }
    await setup.fake.fire.tool("execute.after", running)
    setup.repo.dirty = true
    await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
  })

  test("ignores sessions without a lane", async () => {
    const setup = await start()
    const event = await setup.fake.fire.tool("execute.after", completed("ses_none"))
    expect((event.result as { content: string }).content).toBe("<subagent>done</subagent>")
  })

  test("continuing a removed lane gives it a fresh worktree", async () => {
    const setup = await start()
    await spawn(setup)
    await setup.fake.fire.tool("execute.after", completed("ses_fake1"))
    const event = await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "again" }))
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create", "remove", "refresh", "create"])
    expect(lane(setup.fake)?.state).toBe("active")
    const prompt = (event.input as { prompt: string }).prompt
    expect(prompt.startsWith(SUBAGENT_PREAMBLE)).toBe(false)
    expect(prompt).toContain("isolated git worktree")
  })
})

describe(MERGE_TOOL, () => {
  const run = async (setup: Setup, input: Record<string, unknown>, sessionID = PARENT) => {
    const tool = setup.fake.tools.get(MERGE_TOOL) as unknown as {
      execute: (input: unknown, context: unknown) => Promise<{ content: string; metadata: Record<string, unknown> }>
    }
    return tool.execute(input, { sessionID, agent: "build", messageID: "msg_2", id: "call_2" })
  }

  test("merges with wt merge --no-squash --no-ff and retires the lane", async () => {
    const setup = await start()
    await spawn(setup)
    setup.repo.ahead = 2
    const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
    expect(result.metadata.ok).toBe(true)
    expect(setup.fake.asserts.at(-1)).toEqual(
      expect.objectContaining({ action: MERGE_TOOL, resources: ["subagent-write-hello-abc123"] }),
    )
    expect(setup.log).toContainEqual([
      "wt",
      "-C",
      "/wt/subagent-write-hello-abc123",
      "merge",
      "main",
      "--no-squash",
      "--no-ff",
      "--no-remove",
      "--no-hooks",
    ])
    expect(lane(setup.fake)?.state).toBe("merged")
    expect(setup.worktree.calls.at(-1)?.method).toBe("refresh")
  })

  test("a merge removes the checkout first, then moves the child home, and retires the lane as merged", async () => {
    let movesAtRemoval = -1
    let setup: Setup | undefined
    setup = await start({
      onRemove: () => {
        movesAtRemoval = setup?.fake.calls.filter((entry) => entry.method === "session.move").length ?? -1
      },
    })
    await spawn(setup)
    const before = setup.fake.calls.filter((entry) => entry.method === "session.move").length
    setup.repo.ahead = 2
    const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
    expect(result.metadata.removed).toBe(true)
    expect(movesAtRemoval).toBe(before)
    expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: REPO })
    expect(lane(setup.fake)?.state).toBe("merged")
  })

  describe("the merge removes the checkout only when the child is not running", () => {
    test.each([
      ["archived", { busy: 1000, idle: 2000, archived: 3000 }],
      ["deleted", undefined],
    ])("a %s child: the lane is removed under the lock and retired as merged", async (_name, time) => {
      const setup = await start()
      await spawn(setup)
      const directory = lane(setup.fake)?.directory ?? ""
      const attempts: Array<Record<string, unknown>> = []
      Object.assign(setup.fake.context.worktree, { remove: async (input: Record<string, unknown>) => void attempts.push(input) })
      if (time) Object.assign(setup.fake.sessions.get("ses_fake1") ?? {}, { time })
      else setup.fake.sessions.delete("ses_fake1")
      setup.repo.ahead = 2
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(result.metadata.ok).toBe(true)
      expect(attempts).toEqual([{ projectID: "prj", directory, force: false }])
      expect(lane(setup.fake)?.state).toBe("merged")
      expect(readClaim(setup.common, directory)).toEqual({ kind: "missing" })
    })

    test("a resume that lands while the merge collects its facts keeps the checkout and the child in it", async () => {
      let clock = 1_000_000
      const setup = await start({ now: () => clock })
      await spawn(setup)
      Object.assign(setup.fake.sessions.get("ses_fake1") ?? {}, { time: { busy: 1000, idle: 2000, archived: 3000 } })
      setup.repo.ahead = 2
      let resumed = false
      setup.repo.onCommand = async (cmd) => {
        if (cmd === "status --porcelain" && !resumed) {
          resumed = true
          await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "one more thing" }))
          clock += 10
        }
      }
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(resumed).toBe(true)
      expect(result.metadata.ok).toBe(true)
      expect(setup.worktree.calls.filter((entry) => entry.method === "remove")).toEqual([])
    })

    test("a resume that races the merge keeps the checkout and the child in it", async () => {
      const setup = await start()
      await spawn(setup)
      const directory = lane(setup.fake)?.directory ?? ""
      Object.assign(setup.fake.sessions.get("ses_fake1") ?? {}, { time: { busy: 1000, idle: 2000, archived: 3000 } })
      setup.repo.ahead = 2
      // The resume lands while `wt merge` is running, after the facts were collected.
      setup.repo.onWt = async () => {
        await setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "one more thing" }))
      }
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(result.metadata.ok).toBe(true)
      expect(setup.worktree.calls.filter((entry) => entry.method === "remove")).toEqual([])
      expect(lane(setup.fake)?.state).toBe("active")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory })
    })
  })

  test("list repairs externally deleted lanes and reports the moved session", async () => {
    let present = true
    // Only the worktree is gone: the repository's git common dir stays.
    const setup = await start({ exists: async (path) => present || !path.startsWith("/wt/") })
    await spawn(setup)
    present = false
    const result = await run(setup, { method: "list" })
    expect(result.content).toContain("moved child sessions back")
    expect(result.metadata.repaired).toEqual(["ses_fake1"])
    expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: REPO })
    expect(lane(setup.fake)?.state).toBe("removed")
    expect(setup.worktree.calls.map((call) => call.method)).toEqual(["create"])
  })

  test("a new lane records the identity of its repository", async () => {
    const setup = await start()
    await spawn(setup)
    expect(lane(setup.fake)?.repository).toEqual({ commonDir: realpathSync(setup.common), rootCommit: ROOT })
  })

  describe("a lane whose worktree and recorded parent checkout are gone is repaired only through its own repository", () => {
    const GONE_PARENT = "/gone-parent"
    /**
     * Spawns a lane, then takes its worktree and its recorded parent checkout away (`GONE_PARENT`, a checkout this
     * process never resolved, as after a restart) and puts the parent session in `parentNow`. `checkouts` names the
     * git common dir each checkout resolves to from then on: the lane's repository (`own`) or another one (`foreign`).
     * `legacy` drops the lane's repository identity; `repositoryGone` deletes the lane's git common dir;
     * `repositoryFlickers` makes the common dir look gone to the first existence check only; `keepParentDir` keeps the
     * recorded parent checkout (resolved, so its common dir is cached); `worktreeStays` keeps the worktree on disk;
     * `state` overrides the lane's state. `probe` lets a test bring the worktree back (`worktreeBack`) at a chosen step:
     * `onWorktreeCheck` runs before each existence check of a worktree, `onCommonDir` before each common dir lookup.
     */
    type Probe = { worktreeBack?: boolean; onWorktreeCheck?: () => void; onCommonDir?: (directory: string) => void }
    const vanish = async (
      parentNow: string,
      checkouts: Record<string, "own" | "foreign">,
      options: {
        legacy?: boolean
        repositoryGone?: boolean
        repositoryFlickers?: boolean
        keepParentDir?: boolean
        worktreeStays?: boolean
        state?: Lane["state"]
        lock?: Record<string, unknown>
        probe?: Probe
      } = {},
    ) => {
      let gone = false
      const goneDirs = new Set<string>()
      const flickering = new Set<string>()
      const probe = options.probe ?? {}
      const foreign = mkdtempSync(join(tmpdir(), "foreign-"))
      COMMONS.push(foreign)
      const own: { common?: string } = {}
      const setup = await start({
        ...(options.lock ? { lock: options.lock } : {}),
        exists: async (path) => {
          if (!gone) return true
          if (flickering.delete(path)) return false
          if (path.startsWith("/wt/")) {
            probe.onWorktreeCheck?.()
            return Boolean(options.worktreeStays || probe.worktreeBack)
          }
          return !goneDirs.has(path)
        },
        commonDir: async (directory) => {
          if (!gone) return own.common
          probe.onCommonDir?.(directory)
          const kind = checkouts[directory]
          return kind === "own" ? own.common : kind === "foreign" ? foreign : undefined
        },
      })
      own.common = setup.common
      setup.repo.foreign = Object.keys(checkouts).filter((directory) => checkouts[directory] === "foreign")
      await spawn(setup)
      const stored = lane(setup.fake) as Lane
      const { repository: _identity, ...legacy } = stored
      setup.fake.storage.set(laneKey(stored.child), {
        ...(options.legacy ? legacy : stored),
        ...(options.keepParentDir ? {} : { parentDir: GONE_PARENT }),
        ...(options.state ? { state: options.state } : {}),
      })
      if (options.repositoryGone) {
        goneDirs.add(realpathSync(setup.common))
        rmSync(setup.common, { recursive: true, force: true })
      }
      if (options.repositoryFlickers) flickering.add(realpathSync(setup.common))
      gone = true
      Object.assign(setup.fake.sessions.get(PARENT) ?? {}, { location: { directory: parentNow } })
      const before = { ...(setup.fake.sessions.get("ses_fake1")?.location ?? {}) }
      return { setup, foreign, directory: stored.directory, before }
    }

    test("the parent session's surviving checkout of the same repository takes the child home and the lane is retired", async () => {
      const { setup } = await vanish("/survivor", { "/survivor": "own" })
      const result = await run(setup, { method: "list" })
      expect(result.metadata.ok).toBe(true)
      expect(result.metadata.repaired).toEqual(["ses_fake1"])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: "/survivor" })
      // The retired lane names the checkout its child now runs in.
      expect(lane(setup.fake)).toMatchObject({ state: "removed", parentDir: "/survivor" })
    })

    test("the claim is removed through the verified git common dir", async () => {
      const { setup, directory } = await vanish("/survivor", { "/survivor": "own" })
      expect(readClaim(setup.common, directory).kind).toBe("present")
      await run(setup, { method: "list" })
      expect(lane(setup.fake)?.state).toBe("removed")
      expect(readClaim(setup.common, directory)).toEqual({ kind: "missing" })
    })

    test("a parent session now in another repository gets no child moved, and the lane is reported failed", async () => {
      const { setup, foreign, directory, before } = await vanish("/elsewhere", { "/elsewhere": "foreign" })
      const result = await run(setup, { method: "list" })
      expect(result.metadata.ok).toBe(true)
      expect(result.metadata.repaired).toEqual([])
      expect(result.metadata.failed).toEqual([expect.stringContaining("ses_fake1")])
      expect(result.content).toContain("Not repaired")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)?.state).toBe("active")
      expect(readClaim(setup.common, directory).kind).toBe("present")
      expect(readClaim(foreign, directory)).toEqual({ kind: "missing" })
    })

    test("nothing is moved before the lane lock another caller holds is taken", async () => {
      // The disk lock calls `sleep` each time it has to wait for another holder: that is the signal that the repair is queued.
      let queued!: () => void
      const waiting = new Promise<void>((done) => (queued = done))
      let armed = false
      const sleep = async (ms: number) => {
        if (armed) queued()
        await new Promise((done) => setTimeout(done, Math.min(ms, 5)))
      }
      const { setup, directory, before } = await vanish("/survivor", { "/survivor": "own" }, { lock: { sleep } })
      let free!: () => void
      let taken!: () => void
      const acquired = new Promise<void>((done) => (taken = done))
      const held = withDiskLock(setup.common, directory, { sessionID: "ses_other", waitMs: 5_000 }, async () => {
        taken()
        await new Promise<void>((done) => (free = done))
      })
      await acquired
      armed = true
      const listing = run(setup, { method: "list" })
      await Promise.race([waiting, listing])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)?.state).toBe("active")
      free()
      await held
      const result = await listing
      expect(result.metadata.repaired).toEqual(["ses_fake1"])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: "/survivor" })
    })

    test("a legacy lane without an identity is repaired through a checkout whose root commit holds the lane base", async () => {
      const { setup, directory } = await vanish("/survivor", { "/survivor": "own" }, { legacy: true })
      const result = await run(setup, { method: "list" })
      expect(result.metadata.repaired).toEqual(["ses_fake1"])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: "/survivor" })
      expect(readClaim(setup.common, directory)).toEqual({ kind: "missing" })
    })

    test("a legacy lane without an identity is not repaired through a checkout of another repository", async () => {
      const { setup, before } = await vanish("/elsewhere", { "/elsewhere": "foreign" }, { legacy: true })
      const result = await run(setup, { method: "list" })
      expect(result.metadata.ok).toBe(true)
      expect(result.metadata.failed).toEqual([expect.stringContaining("ses_fake1")])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)?.state).toBe("active")
    })

    test("a lane whose whole repository is gone is retired in the registry alone, and reported", async () => {
      const { setup, before } = await vanish("/survivor", {}, { repositoryGone: true })
      const result = await run(setup, { method: "list" })
      expect(result.metadata.ok).toBe(true)
      expect(result.metadata.repositoryGone).toEqual(["ses_fake1"])
      expect(result.content).toContain("repository is gone")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)?.state).toBe("removed")
      // No lock or claim write recreated the deleted git common dir.
      expect(existsSync(setup.common)).toBe(false)
    })

    test("a checkout that became another repository while the repair waited for the lane lock gets no child moved, and the lane is reported failed", async () => {
      let queued!: () => void
      const waiting = new Promise<void>((done) => (queued = done))
      let armed = false
      const sleep = async (ms: number) => {
        if (armed) queued()
        await new Promise((done) => setTimeout(done, Math.min(ms, 5)))
      }
      const checkouts: Record<string, "own" | "foreign"> = { "/survivor": "own" }
      const { setup, directory, before } = await vanish("/survivor", checkouts, { lock: { sleep } })
      let free!: () => void
      let taken!: () => void
      const acquired = new Promise<void>((done) => (taken = done))
      const held = withDiskLock(setup.common, directory, { sessionID: "ses_other", waitMs: 5_000 }, async () => {
        taken()
        await new Promise<void>((done) => (free = done))
      })
      await acquired
      armed = true
      const listing = run(setup, { method: "list" })
      await Promise.race([waiting, listing])
      // While the repair waits, the checkout it verified now belongs to another repository.
      checkouts["/survivor"] = "foreign"
      free()
      await held
      const result = await listing
      expect(result.metadata.repaired).toEqual([])
      expect(result.metadata.failed).toEqual([expect.stringContaining("ses_fake1")])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)).toMatchObject({ state: "active", parentDir: GONE_PARENT })
      expect(readClaim(setup.common, directory).kind).toBe("present")
    })

    test("a git common dir that is back before the registry write leaves the lane active", async () => {
      const { setup, before } = await vanish("/survivor", { "/survivor": "own" }, { repositoryFlickers: true })
      const result = await run(setup, { method: "list" })
      expect(result.metadata.repositoryGone).toEqual([])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)?.state).toBe("active")
    })

    const resume = (setup: Setup) => setup.fake.fire.tool("execute.before", call({ sessionID: "ses_fake1", prompt: "again" }))

    test("a resume of a lane whose repository and worktree are gone retires it in the registry alone, taking no lock", async () => {
      // The recorded parent checkout was resolved, so its gone common dir is cached: a lock through it would create that directory again.
      const { setup, before } = await vanish("/elsewhere", {}, { repositoryGone: true, keepParentDir: true })
      await resume(setup).catch(() => {})
      expect(lane(setup.fake)?.state).toBe("removed")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(existsSync(setup.common)).toBe(false)
    })

    test("a resume of a lane whose repository is gone but whose worktree is still there is refused, taking no lock and retiring nothing", async () => {
      const { setup, before } = await vanish("/elsewhere", {}, { repositoryGone: true, keepParentDir: true, worktreeStays: true })
      await expect(resume(setup)).rejects.toThrow("its repository is gone")
      expect(lane(setup.fake)?.state).toBe("active")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(existsSync(setup.common)).toBe(false)
    })

    test("a resume of a removing lane whose repository is gone is refused, taking no lock and retiring nothing", async () => {
      const { setup } = await vanish("/elsewhere", {}, { repositoryGone: true, keepParentDir: true, state: "removing" })
      await expect(resume(setup)).rejects.toThrow("its repository is gone")
      expect(lane(setup.fake)?.state).toBe("removing")
      expect(existsSync(setup.common)).toBe(false)
    })

    test("a resume whose registry-only retirement declines because the worktree came back is refused while the repository is gone, taking no lock", async () => {
      const probe: Probe = {}
      let checks = 0
      // The first check finds the worktree gone; it is back by the retirement's own check.
      probe.onWorktreeCheck = () => {
        if (++checks === 2) probe.worktreeBack = true
      }
      const { setup, before } = await vanish("/elsewhere", {}, { repositoryGone: true, keepParentDir: true, probe })
      await expect(resume(setup)).rejects.toThrow("its repository is gone")
      expect(lane(setup.fake)?.state).toBe("active")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(existsSync(setup.common)).toBe(false)
    })

    test("a worktree restored while the repair verifies its checkout under the lane lock keeps its child and its lane", async () => {
      const probe: Probe = {}
      let lookups = 0
      // The first lookup of the checkout is before the lock; the second is the verification under it.
      probe.onCommonDir = (directory) => {
        if (directory === "/survivor" && ++lookups === 2) probe.worktreeBack = true
      }
      const { setup, before } = await vanish("/survivor", { "/survivor": "own" }, { probe })
      const result = await run(setup, { method: "list" })
      expect(result.metadata.repaired).toEqual([])
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)?.state).toBe("active")
    })

    test("a worktree restored while the resume lock verifies the recorded checkout keeps its child and its lane", async () => {
      const probe: Probe = {}
      // Under the resume lock, the recorded parent checkout is verified; the worktree is back by then.
      probe.onCommonDir = (directory) => {
        if (directory === REPO) probe.worktreeBack = true
      }
      const { setup, before } = await vanish("/elsewhere", { [REPO]: "own" }, { keepParentDir: true, probe })
      await resume(setup)
      expect(lane(setup.fake)?.state).toBe("active")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
    })

    test("a resume whose recorded parent checkout is gone retires the lane through the parent session's surviving checkout of the same repository, then revives the child there", async () => {
      // The recorded parent checkout was resolved, so the resume lock is taken in its cached common dir, the lane's own.
      const { setup, directory } = await vanish("/survivor", { "/survivor": "own" }, { keepParentDir: true })
      const movesBefore = setup.fake.calls.filter((entry) => entry.method === "session.move").length
      await resume(setup)
      const revived = lane(setup.fake) as Lane
      expect(revived).toMatchObject({ state: "active", parentDir: "/survivor", directory })
      // Moved home to the surviving checkout under the resume lock, then into a fresh worktree (the fake reuses the same name).
      expect(setup.fake.calls.filter((entry) => entry.method === "session.move").slice(movesBefore).map((entry) => entry.input)).toEqual([
        { sessionID: "ses_fake1", directory: "/survivor" },
        { sessionID: "ses_fake1", directory },
      ])
      expect(setup.worktree.calls.filter((entry) => entry.method === "create")).toHaveLength(2)
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual({ directory: revived.directory })
    })

    test("a resume whose recorded parent checkout is gone, with the parent session in another repository, is refused and moves nothing", async () => {
      const { setup, foreign, directory, before } = await vanish("/elsewhere", { "/elsewhere": "foreign" }, { keepParentDir: true })
      await expect(resume(setup)).rejects.toThrow("its lane was not repaired")
      expect(setup.fake.sessions.get("ses_fake1")?.location).toEqual(before)
      expect(lane(setup.fake)).toMatchObject({ state: "active", directory, parentDir: REPO })
      expect(readClaim(setup.common, directory).kind).toBe("present")
      expect(readClaim(foreign, directory)).toEqual({ kind: "missing" })
    })
  })

  test("a lane is not created when its repository's git common dir cannot be read", async () => {
    let failNext = false
    const own: { common?: string } = {}
    const setup = await start({
      commonDir: async () => {
        if (!failNext) return own.common
        failNext = false
        return undefined
      },
    })
    own.common = setup.common
    // One lookup fails; the next would succeed, so a lane recorded without it would get a root-commit-only identity.
    failNext = true
    await expect(spawn(setup)).rejects.toThrow("git common directory")
    expect(lane(setup.fake)).toBeUndefined()
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create", "remove"])
  })

  test("an aborted signal stops before the merge and leaves the lane active", async () => {
    const setup = await start()
    await spawn(setup)
    setup.repo.ahead = 2
    const controller = new AbortController()
    controller.abort()
    const tool = setup.fake.tools.get(MERGE_TOOL) as unknown as {
      execute: (input: unknown, context: unknown) => Promise<{ content: string; metadata: Record<string, unknown> }>
    }
    const result = await tool.execute(
      { sessionID: "ses_fake1", method: "wt-merge" },
      { sessionID: PARENT, agent: "build", messageID: "msg_2", id: "call_2", signal: controller.signal },
    )
    expect(result.metadata).toMatchObject({ ok: false, stopped: true })
    expect(result.content).toContain("stopped")
    expect(setup.log.some((argv) => argv[0] === "wt")).toBe(false)
    expect(lane(setup.fake)?.state).toBe("active")
  })

  test("reports a conflict and keeps the worktree", async () => {
    const setup = await start({ repo: { merge: { code: 1, stdout: "", stderr: "CONFLICT (content): a.txt" } } })
    await spawn(setup)
    setup.repo.ahead = 1
    const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
    expect(result.metadata).toEqual({ ok: false, conflict: true, code: 1 })
    expect(result.content).toContain("merge conflict")
    expect(result.content).toContain("kept at /wt/subagent-write-hello-abc123")
    expect(lane(setup.fake)?.state).toBe("active")
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
  })

  describe("wt merge whose output a process it started kept open", () => {
    const cutOff = (exitCode: number): RunResult => ({
      code: 124,
      stdout: "Merged",
      stderr: `wt exited ${exitCode}, but a process it started kept its output open; the output is incomplete`,
      incomplete: { exitCode },
    })

    const directory = "/wt/subagent-write-hello-abc123"
    const laneRef = "refs/heads/subagent-write-hello-abc123"

    test("an exit 0 whose target contains the lane branch tip read after the merge is merged, and the lane retires", async () => {
      const mainTip = "d".repeat(40)
      const setup = await start({ repo: { merge: cutOff(0), mainTip } })
      await spawn(setup)
      setup.repo.ahead = 2
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(result.metadata.ok).toBe(true)
      expect(result.content).toContain("merged subagent-write-hello-abc123 into main")
      const after = setup.log.slice(setup.log.findIndex((argv) => argv[0] === "wt")).map((argv) => argv.join(" "))
      // The exact lane ref, read after `wt merge` (which may rebase it), against the exact target ref.
      expect(after).toContain(`git -C ${directory} symbolic-ref --quiet HEAD`)
      expect(after).toContain(`git -C ${directory} show-ref --verify --hash ${laneRef}`)
      expect(after).toContain(`git -C ${directory} show-ref --verify --hash refs/heads/main`)
      // The lane tip is the ancestor, the target tip the descendant.
      expect(after).toContain(`git -C ${directory} merge-base --is-ancestor ${"c".repeat(40)} ${mainTip}`)
      expect(lane(setup.fake)?.state).toBe("merged")
    })

    test("a tag that shares the lane branch's name does not make a cut-off merge a source mismatch", async () => {
      const setup = await start({ repo: { merge: cutOff(0) } })
      await spawn(setup)
      setup.repo.ahead = 2
      // The tag appears after the lane was made, so only the post-merge check sees `heads/<name>`.
      setup.repo.tagShadow = true
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(result.metadata.ok).toBe(true)
      expect(result.content).toContain("merged subagent-write-hello-abc123 into main")
      expect(lane(setup.fake)?.state).toBe("merged")
    })

    test("an exit 0 whose target does not contain the lane branch tip is unverified, and the lane stays", async () => {
      const setup = await start({ repo: { merge: cutOff(0), contained: false } })
      await spawn(setup)
      setup.repo.ahead = 2
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(result.metadata).toEqual({
        ok: false,
        unverified: true,
        code: 0,
        reason: `main was not seen to contain the tip of subagent-write-hello-abc123 (${"c".repeat(40)})`,
      })
      expect(result.content).toContain("merge unverified: wt merge exited 0")
      expect(result.content).not.toContain("not merged")
      expect(result.content).toContain(`kept at ${directory}`)
      expect(lane(setup.fake)?.state).toBe("active")
      expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
    })

    test("an exit 0 after the checkout switched to another branch is a source mismatch, and the lane stays", async () => {
      const setup = await start({ repo: { merge: cutOff(0) } })
      await spawn(setup)
      setup.repo.ahead = 2
      // The checkout moves to another branch after preflight, before `wt merge` picks its source.
      setup.repo.onWt = () => {
        setup.repo.branch[directory] = "other"
      }
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(result.metadata).toEqual({
        ok: false,
        unverified: true,
        code: 0,
        reason: "source mismatch: the checkout is on other, not subagent-write-hello-abc123",
      })
      expect(result.content).toContain("merge unverified: wt merge exited 0")
      expect(lane(setup.fake)?.state).toBe("active")
      expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
    })

    test("a nonzero exit is not merged and reports the exit code wt gave", async () => {
      const setup = await start({ repo: { merge: cutOff(1) } })
      await spawn(setup)
      setup.repo.ahead = 1
      const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
      expect(result.metadata).toEqual({ ok: false, conflict: false, code: 1 })
      expect(result.content).toContain("not merged (wt merge exited 1)")
      expect(lane(setup.fake)?.state).toBe("active")
    })
  })

  test("refuses when the target checkout has local changes to files the lane changes", async () => {
    const setup = await start({
      repo: { laneFiles: ["a.ts", "hello.txt"], local: { [REPO]: { changed: ["a.ts"], untracked: ["hello.txt", "x"] } } },
    })
    await spawn(setup, { worktree: "main" })
    setup.repo.ahead = 1
    const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
    expect(result.metadata.ok).toBe(false)
    expect(result.content).toContain("main checkout has uncommitted or untracked changes")
    expect(result.content).toEndWith(": a.ts, hello.txt")
    expect(setup.log.some((argv) => argv[0] === "wt")).toBe(false)
    expect(setup.log).toContainEqual(["git", "-C", REPO, "diff", "--name-only", "-z", "HEAD"])
    expect(lane(setup.fake)?.state).toBe("active")

    setup.repo.local = { [REPO]: { changed: ["other.ts"], untracked: [] } }
    expect((await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })).metadata.ok).toBe(true)
  })

  test.each(["--help", "-x", "main..x"])("refuses merge target %p without running wt", async (target) => {
    const setup = await start()
    await spawn(setup)
    setup.repo.ahead = 1
    const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge", target })
    expect(result.metadata.ok).toBe(false)
    expect(result.content).toContain("not a valid branch name")
    expect(setup.log.some((argv) => argv[0] === "wt")).toBe(false)
    // The target is checked before any git call that would take it as an argument.
    expect(setup.log.some((argv) => argv.includes("diff") || argv.some((part) => part.includes(target)))).toBe(false)
  })

  test("a target that is not checked out anywhere has no local changes", async () => {
    const setup = await start({ repo: { local: { [REPO]: { changed: ["hello.txt"], untracked: [] } } } })
    await spawn(setup, { worktree: "main" })
    setup.repo.ahead = 1
    const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge", target: "release" })
    expect(result.metadata.ok).toBe(true)
  })

  test("refuses an uncommitted-only lane and says to continue the subagent", async () => {
    const setup = await start()
    await spawn(setup)
    setup.repo.dirty = true
    const result = await run(setup, { sessionID: "ses_fake1", method: "wt-merge" })
    expect(result.content).toContain("exists only as uncommitted changes")
    expect(result.content).toContain("sessionID ses_fake1")
    expect(setup.log.some((argv) => argv[0] === "wt")).toBe(false)
  })

  test("list denial prevents lane and session reads", async () => {
    const setup = await start({
      assert: () => {
        throw new Error("list denied")
      },
    })
    Object.assign(setup.fake.context.storage, {
      scan: async () => {
        throw new Error("unexpected lane read")
      },
    })
    Object.assign(setup.fake.context.session, {
      get: async () => {
        throw new Error("unexpected session read")
      },
    })
    await expect(run(setup, { method: "list" })).rejects.toThrow("list denied")
    expect(setup.log).toEqual([])
  })

  test("list reports active lanes and flags orphans without removing anything", async () => {
    const orphan: Lane = {
      child: "ses_gone_child",
      parent: "ses_gone_parent",
      projectID: "prj",
      directory: "/wt/orphan",
      branch: "subagent-orphan",
      base: BASE,
      parentDir: REPO,
      state: "active",
    }
    const setup = await start()
    await spawn(setup)
    setup.repo.ahead = 1
    setup.fake.storage.set(laneKey(orphan.child), orphan)
    setup.fake.storage.set(laneKey("ses_other"), { ...orphan, child: "ses_other", projectID: "prj2" })
    setup.fake.storage.set(laneKey("ses_done"), { ...orphan, child: "ses_done", state: "merged" })
    const slow = setup.fake.context.session.get
    Object.assign(setup.fake.context.session, {
      get: (input: { sessionID: string }) =>
        input.sessionID === "ses_fake1" ? new Promise(() => {}) : slow(input as never),
    })
    const result = await run(setup, { method: "list" })
    expect(setup.fake.asserts.at(-1)).toEqual({
      sessionID: PARENT,
      agent: "build",
      action: MERGE_TOOL,
      resources: ["list"],
      source: { type: "tool", messageID: "msg_2", id: "call_2" },
    })
    expect(result.metadata.ok).toBe(true)
    expect(result.content).toContain('count="2"')
    expect(result.content).toContain(
      "- subagent-orphan (sessionID ses_gone_child, parent ses_gone_parent) /wt/orphan ahead=1 dirty=no child=gone parent=gone ORPHAN: child session gone, parent session gone",
    )
    expect(result.content).toContain("subagent-write-hello-abc123 (sessionID ses_fake1, yours)")
    expect(result.content).toContain("child=unknown parent=alive")
    expect(result.content).not.toContain("ses_other")
    expect(result.content).not.toContain("ses_done")
    expect(setup.worktree.calls.map((entry) => entry.method)).toEqual(["create"])
    expect(setup.fake.storage.get(laneKey(orphan.child))).toEqual(orphan)
  })

  test("wt-merge and none need a sessionID", async () => {
    const setup = await start()
    expect((await run(setup, { method: "none" })).content).toContain("sessionID is required")
  })

  test("refuses another session and an unknown lane; none only reports", async () => {
    const setup = await start()
    await spawn(setup)
    setup.repo.ahead = 1
    expect((await run(setup, { sessionID: "ses_fake1", method: "wt-merge" }, "ses_x")).content).toContain(
      "only the session",
    )
    expect((await run(setup, { sessionID: "ses_nope", method: "wt-merge" })).content).toContain("no worktree lane")
    const none = await run(setup, { sessionID: "ses_fake1", method: "none" })
    expect(none.content).toContain("Commits ahead of base: 1")
    expect(setup.log.some((argv) => argv[0] === "wt")).toBe(false)
  })
})
