import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AttestationCache, type GatePlan, type MachineTransport } from "./child-gates/attestation.ts"
import { buildLocalPlan } from "./child-gates/local-plan.ts"
import {
  buildRegistrationPlan,
  createPackageReader,
  DEFAULT_PACKAGES,
  gitCommit,
  type PackageReader,
  readExtraPackages,
  withFailureSentinel,
} from "./child-gates/registration.ts"
import { SENTINEL_SOURCE } from "./child-gates/sentinel-source.ts"
import { createChildGatesExtension } from "./child-gates.ts"

/** child-gates' own extension file, which children load too. */
const CHILD_GATES_EXTENSION = "/agent/npm/node_modules/@srobroek/pi-safety/extensions/child-gates.js"

type RegistrationInput = { sessionId: string; extensions: readonly { id: string; path: string }[]; requireForAllRunners?: boolean }

/** A fake pi-subagents registration that records each registration. */
function fakeRegistration(record: (input: RegistrationInput) => void = () => {}): (agentDir: string) => Promise<(input: RegistrationInput) => { dispose(): void }> {
  return async () => (input) => { record(input); return { dispose() {} } }
}
const id = (name: string, index: number) => `cg-${Buffer.from(name).toString("base64url")}-${index}`

/** A scratch agent directory holding `files` (paths relative to it); `run` gets its real path. */
function withAgentDir(files: Record<string, string>, run: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "child-gates-agent-")))
  try {
    writeFiles(dir, files)
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withAgentDirAsync(files: Record<string, string>, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "child-gates-agent-")))
  try {
    writeFiles(dir, files)
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    writeFileSync(path.join(dir, file), contents)
  }
}

const manifest = (extensions: string[]) => JSON.stringify({ name: "gates", pi: { extensions } })
const GIT_PACKAGE = {
  "git/github.com/acme/gates/package.json": manifest(["./gate.ts", "./plugins/rules/pi/_kit/rules.ts"]),
  "git/github.com/acme/gates/gate.ts": "export default () => {}",
  "git/github.com/acme/gates/plugins/rules/pi/_kit/rules.ts": "export default () => {}",
}

function readerFor(packages: Record<string, { root: string; extensions?: unknown; files?: Record<string, string>; error?: string }>): PackageReader {
  return (name) => {
    const pkg = packages[name]
    if (!pkg) return undefined
    return {
      piExtensions: pkg.extensions,
      error: pkg.error,
      resolveExtension: (extension) => pkg.files?.[extension],
    }
  }
}

type Handler = (...args: unknown[]) => unknown

/** A pi API that records handlers. `extra` adds members, such as a `getSettings` that child-gates must not consult. */
function fakePi(extra: Record<string, unknown> = {}) {
  const handlers = new Map<string, Handler>()
  return {
    api: { ...extra, on: (event: string, handler: Handler) => { handlers.set(event, handler) } },
    handler: (event: string): Handler => {
      const handler = handlers.get(event)
      if (!handler) throw new Error(`No handler for ${event}`)
      return handler
    },
  }
}

describe("child-gates registration plan", () => {
  test("resolves installed package extensions to absolute paths", () => {
    const plan = buildRegistrationPlan(readerFor({
      "cc-safety-net": {
        root: "/agent/npm/node_modules/cc-safety-net",
        extensions: ["./dist/pi/index.js"],
        files: { "./dist/pi/index.js": "/agent/npm/node_modules/cc-safety-net/dist/pi/index.js" },
      },
    }), [], ["cc-safety-net"])

    expect(plan.extensions).toEqual([{
      id: "cg-Y2Mtc2FmZXR5LW5ldA-0",
      path: "/agent/npm/node_modules/cc-safety-net/dist/pi/index.js",
    }])
    expect(plan.registeredPackages).toEqual(["cc-safety-net"])
    expect(plan.missingPackages).toEqual([])
    expect(plan.brokenPackages).toEqual([])
  })

  test("skips packages that are not installed", () => {
    const plan = buildRegistrationPlan(readerFor({}), [], ["cc-safety-net"])
    expect(plan.extensions).toEqual([])
    expect(plan.missingPackages).toEqual(["cc-safety-net"])
    expect(plan.brokenPackages).toEqual([])
  })

  test("marks an installed package without pi.extensions broken and requires a sentinel", () => {
    const plan = buildRegistrationPlan(readerFor({
      "cc-safety-net": { root: "/agent/npm/node_modules/cc-safety-net" },
    }), [], ["cc-safety-net"])
    expect(plan.brokenPackages).toEqual([{ name: "cc-safety-net", reason: "package.json has no pi.extensions entries" }])
    expect(withFailureSentinel(plan, "/plugin/sentinel.js").extensions).toEqual([
      { id: "cg-sentinel", path: "/plugin/sentinel.js" },
    ])
  })

  test("registers valid paths and requires a sentinel when an entry is unresolved", () => {
    const plan = buildRegistrationPlan(readerFor({
      "cc-safety-net": {
        root: "/agent/npm/node_modules/cc-safety-net",
        extensions: ["./valid.js", "./missing.js"],
        files: { "./valid.js": "/agent/npm/node_modules/cc-safety-net/valid.js" },
      },
    }), [], ["cc-safety-net"])
    expect(withFailureSentinel(plan, "/plugin/sentinel.js").extensions).toEqual([
      { id: "cg-Y2Mtc2FmZXR5LW5ldA-0", path: "/agent/npm/node_modules/cc-safety-net/valid.js" },
      { id: "cg-sentinel", path: "/plugin/sentinel.js" }
    ])
    expect(plan.brokenPackages).toEqual([{
      name: "cc-safety-net",
      reason: "pi.extensions[1] './missing.js' does not resolve to an installed file",
    }])
  })
  test("includes configured extra packages once, after the leading packages", () => {
    const plan = buildRegistrationPlan(readerFor({}), ["@acme/pi-gate", "cc-safety-net"], [])
    expect(DEFAULT_PACKAGES).toEqual([
      "cc-safety-net",
      "@srobroek/pi-safety",
      "@srobroek/pi-beads-enforcer",
      "@srobroek/pi-trunk-dev-policy",
      "@srobroek/pi-worktrunk-merge-policy",
      "@srobroek/pi-chezmoi-editor",
      "context-mode",
    ])
    expect(plan.missingPackages).toEqual(["@acme/pi-gate", "cc-safety-net"])
  })
})

describe("child-gates registration order", () => {
  // pi-beads-enforcer prefixes every bash command with store exports; a gate that reads the literal command must load first.
  test("registers an extra package after cc-safety-net and before pi-beads-enforcer", () => {
    const installed = { root: "/agent/npm/node_modules/x", extensions: ["./index.js"], files: { "./index.js": "/x/index.js" } }
    const other = { root: "/agent/npm/node_modules/y", extensions: ["./index.js"], files: { "./index.js": "/y/index.js" } }
    const third = { root: "/agent/npm/node_modules/z", extensions: ["./index.js"], files: { "./index.js": "/z/index.js" } }
    const plan = buildRegistrationPlan(readerFor({ "cc-safety-net": installed, "@acme/push-gate": other, "@srobroek/pi-beads-enforcer": third }), ["@acme/push-gate"])
    expect(plan.registeredPackages).toEqual(["cc-safety-net", "@acme/push-gate", "@srobroek/pi-beads-enforcer"])
  })
})

describe("child-gates package revisions", () => {
  test("an npm package reports its manifest version", () => {
    withAgentDir({
      "npm/node_modules/cc-safety-net/package.json": JSON.stringify({ name: "cc-safety-net", version: "2.9.0", pi: { extensions: ["./index.js"] } }),
      "npm/node_modules/cc-safety-net/index.js": "",
    }, (agentDir) => {
      expect(createPackageReader(agentDir)("cc-safety-net")?.version).toBe("2.9.0")
    })
  })

  test("a git source reports the commit its branch points at, loose or packed", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567"
    withAgentDir({
      "git/github.com/acme/gates/package.json": manifest(["./gate.ts"]),
      "git/github.com/acme/gates/gate.ts": "",
      "git/github.com/acme/gates/.git/HEAD": "ref: refs/heads/main\n",
      "git/github.com/acme/gates/.git/packed-refs": `# pack-refs\n${sha} refs/heads/main\n`,
    }, (agentDir) => {
      expect(createPackageReader(agentDir)("git:github.com/acme/gates")?.commit).toBe(sha)
      writeFiles(agentDir, { "git/github.com/acme/gates/.git/refs/heads/main": `${sha.replace("0", "f")}\n` })
      expect(gitCommit(path.join(agentDir, "git/github.com/acme/gates"))).toBe(sha.replace("0", "f"))
    })
  })
})

describe("child-gates package sources", () => {
  test("resolves an npm name under npm/node_modules", () => {
    withAgentDir({
      "npm/node_modules/@acme/pi-gate/package.json": manifest(["./index.ts"]),
      "npm/node_modules/@acme/pi-gate/index.ts": "export default () => {}",
    }, (dir) => {
      const plan = buildRegistrationPlan(createPackageReader(dir), ["@acme/pi-gate"], [])
      expect(plan.extensions).toEqual([{ id: id("@acme/pi-gate", 0), path: path.join(dir, "npm/node_modules/@acme/pi-gate/index.ts") }])
      expect(plan.registeredPackages).toEqual(["@acme/pi-gate"])
    })
  })

  test("registers every root pi.extensions entry of a git source from git/<host>/<owner>/<repo>", () => {
    withAgentDir(GIT_PACKAGE, (dir) => {
      const source = "git:github.com/acme/gates"
      const plan = buildRegistrationPlan(createPackageReader(dir), [source], [])
      expect(plan.extensions).toEqual([
        { id: id(source, 0), path: path.join(dir, "git/github.com/acme/gates/gate.ts") },
        { id: id(source, 1), path: path.join(dir, "git/github.com/acme/gates/plugins/rules/pi/_kit/rules.ts") },
      ])
      expect(plan.registeredPackages).toEqual([source])
      expect(plan.brokenPackages).toEqual([])
    })
  })

  // pi's getGitInstallPath: <agentDir>/git/<host>/<owner>/<repo>, `.git` dropped; a ref is only checked out there.
  test.each(["git:github.com/acme/gates@0123abcd", "git:github.com/acme/gates.git", "git:github.com/acme/gates.git@v1.2.0"])(
    "%s resolves to the same clone as the unpinned source",
    (source) => {
      withAgentDir(GIT_PACKAGE, (dir) => {
        const plan = buildRegistrationPlan(createPackageReader(dir), [source], [])
        expect(plan.extensions.map((entry) => entry.path)).toEqual([
          path.join(dir, "git/github.com/acme/gates/gate.ts"),
          path.join(dir, "git/github.com/acme/gates/plugins/rules/pi/_kit/rules.ts"),
        ])
      })
    },
  )

  // pi 1.6.0 parses a source with parseGitUrl -> splitRef -> parseGenericGitUrl -> buildGitSource and clones it to
  // <agentDir>/git/<host>/<path>: `git@<host>:<path>` and ssh:// or https:// URLs too. The ref comes off the path only,
  // a URL's port is not part of the host, and a trailing `.git` is dropped.
  test.each([
    "git:git@git.example.com:acme/gates",
    "git:git@git.example.com:acme/gates.git",
    "git:git@git.example.com:acme/gates@0123abcd",
    "git:git@git.example.com:acme/gates.git@v1.2.0",
    "git:ssh://git@git.example.com/acme/gates.git",
    "git:ssh://git@git.example.com:2222/acme/gates@v1",
    "ssh://git@git.example.com/acme/gates",
    "https://git.example.com/acme/gates@v1",
  ])("%s resolves to the clone in git/git.example.com/acme/gates", (source) => {
    withAgentDir({
      "git/git.example.com/acme/gates/package.json": manifest(["./gate.ts"]),
      "git/git.example.com/acme/gates/gate.ts": "export default () => {}",
    }, (dir) => {
      const plan = buildRegistrationPlan(createPackageReader(dir), [source], [])
      expect(plan.extensions).toEqual([{ id: id(source, 0), path: path.join(dir, "git/git.example.com/acme/gates/gate.ts") }])
      expect(plan.registeredPackages).toEqual([source])
    })
  })

  test("a GitLab subgroup path keeps every part", () => {
    withAgentDir({
      "git/gitlab.example.com/group/sub/repo/package.json": manifest(["./gate.ts"]),
      "git/gitlab.example.com/group/sub/repo/gate.ts": "export default () => {}",
    }, (dir) => {
      const plan = buildRegistrationPlan(createPackageReader(dir), ["git:git@gitlab.example.com:group/sub/repo.git"], [])
      expect(plan.extensions.map((entry) => entry.path)).toEqual([path.join(dir, "git/gitlab.example.com/group/sub/repo/gate.ts")])
    })
  })

  test("a git source that pi has not installed is missing, not broken", () => {
    withAgentDir({}, (dir) => {
      const plan = buildRegistrationPlan(createPackageReader(dir), ["git:github.com/acme/gates"], [])
      expect(plan.missingPackages).toEqual(["git:github.com/acme/gates"])
      expect(plan.brokenPackages).toEqual([])
    })
  })

  test("a git package whose listed file is missing is broken, so children get the sentinel", () => {
    withAgentDir({
      "git/github.com/acme/gates/package.json": manifest(["./gate.ts", "./gone.ts"]),
      "git/github.com/acme/gates/gate.ts": "export default () => {}",
    }, (dir) => {
      const plan = buildRegistrationPlan(createPackageReader(dir), ["git:github.com/acme/gates"], [])
      expect(plan.brokenPackages).toEqual([{ name: "git:github.com/acme/gates", reason: "pi.extensions[1] './gone.ts' does not resolve to an installed file" }])
      expect(withFailureSentinel(plan, "/agent/sentinel.ts").extensions.at(-1)).toEqual({ id: "cg-sentinel", path: "/agent/sentinel.ts" })
    })
  })

  test("a path that an earlier package registered, or that the caller skips, is not registered again", () => {
    const plan = buildRegistrationPlan(readerFor({
      "cc-safety-net": { root: "/repo", extensions: ["./net.ts"], files: { "./net.ts": "/repo/net.ts" } },
      "git:github.com/acme/gates": {
        root: "/repo",
        extensions: ["./child-gates.ts", "./net.ts", "./rules.ts"],
        files: { "./child-gates.ts": "/repo/child-gates.ts", "./net.ts": "/repo/net.ts", "./rules.ts": "/repo/rules.ts" },
      },
    }), ["git:github.com/acme/gates"], ["cc-safety-net"], ["/repo/child-gates.ts"])
    expect(plan.extensions).toEqual([
      { id: id("cc-safety-net", 0), path: "/repo/net.ts" },
      { id: id("git:github.com/acme/gates", 2), path: "/repo/rules.ts" },
    ])
    expect(plan.registeredPackages).toEqual(["cc-safety-net", "git:github.com/acme/gates"])
  })

  test("keeps every id within pi-subagents' safe-id pattern for a long pinned source", () => {
    const source = `git:github.com/acme/gates@${"0123456789abcdef".repeat(6)}`
    const plan = buildRegistrationPlan(readerFor({ [source]: { root: "/repo", extensions: ["./a.ts"], files: { "./a.ts": "/repo/a.ts" } } }), [source], [])
    expect(plan.extensions[0]?.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
  })
})

/** A user-scope `settings.json` that holds `value` under the `child-gates` key, beside a key of pi's own. */
const settings = (value: unknown) => JSON.stringify({ defaultThinkingLevel: "high", "child-gates": value })

describe("the child-gates key", () => {
  test("accepts git sources next to npm names", () => {
    const extras = [
      "@acme/pi-gate",
      "git:github.com/acme/gates",
      "git:github.com/acme/gates@v1",
      "git:git@github.com:acme/gates",
      "git:git@git.example.com:acme/gates.git@v1",
      "ssh://git@git.example.com/acme/gates",
    ]
    withAgentDir({ "settings.json": settings({ extraPackages: extras }) }, (dir) => {
      expect(readExtraPackages(dir)).toEqual(extras)
    })
  })

  test.each([
    "git:github.com/acme",
    "git:github.com/../etc/passwd",
    "git:/abs/acme/gates",
    "git:git@git.example.com:../etc/passwd",
    "git:git@git.example.com:acme/../../etc",
    "git:git@git.example.com:/abs/repo",
    "git:git@git.example.com:repo",
    "git:git@ho/st:acme/repo",
    "git:ssh://git@git.example.com/acme/..",
  ])("rejects the git source %s", (source) => {
    withAgentDir({ "settings.json": settings({ extraPackages: [source] }) }, (dir) => {
      expect(() => readExtraPackages(dir)).toThrow("is not a git source that pi installs")
    })
  })

  test.each([
    ["no settings.json", {}],
    ["an empty settings.json", { "settings.json": "" }],
    ["a settings.json without the key", { "settings.json": '{"defaultThinkingLevel":"high"}' }],
    ["a key without extraPackages", { "settings.json": settings({}) }],
  ])("%s adds no package", (_name, files: Record<string, string>) => {
    withAgentDir(files, (dir) => {
      expect(readExtraPackages(dir)).toEqual([])
    })
  })

  test("ignores a stale child-gates.json", () => {
    withAgentDir({ "child-gates.json": '{"extraPackages":["stale"]}', "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }) }, (dir) => {
      expect(readExtraPackages(dir)).toEqual(["@acme/pi-gate"])
    })
    withAgentDir({ "child-gates.json": "{" }, (dir) => {
      expect(readExtraPackages(dir)).toEqual([])
    })
  })
})

describe("child-gates extension", () => {
  test("registers one snapshot, logs missing packages, and disposes on shutdown", async () => {
    const pi = fakePi()
    const calls: unknown[] = []
    let disposed = 0
    const logs: string[] = []
    const extension = createChildGatesExtension({
      agentDir: "/agent",
      readPackage: readerFor({
        "cc-safety-net": {
          root: "/agent/npm/node_modules/cc-safety-net",
          extensions: ["./index.js"],
          files: { "./index.js": "/agent/npm/node_modules/cc-safety-net/index.js" },
        },
      }),
      readExtras: () => [],
      registerRequiredChildExtensions: async () => (input) => { calls.push(input); return { dispose: () => { disposed++ } } },
      ownExtension: CHILD_GATES_EXTENSION,
      log: (message) => logs.push(message),
    })
    extension(pi.api as never)
    await pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "session" } })
    expect(calls).toHaveLength(1)
    // No requireForAllRunners: child-gates refuses runners and machines itself, in its tool_call gate.
    expect(calls[0]).toEqual({
      sessionId: "session",
      extensions: [
        { id: "cg-Y2Mtc2FmZXR5LW5ldA-0", path: "/agent/npm/node_modules/cc-safety-net/index.js" },
        { id: "cg-self", path: CHILD_GATES_EXTENSION },
      ],
    })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("registered [cc-safety-net]")
    expect(logs[0]).toContain("missing [")
    await pi.handler("session_shutdown")()
    expect(disposed).toBe(1)
  })
  test("lists a broken package once when multiple extension files are unresolved", async () => {
    const pi = fakePi()
    const calls: { extensions: readonly { id: string; path: string }[] }[] = []
    const sentinels: string[][] = []
    const logs: string[] = []
    const extension = createChildGatesExtension({
      agentDir: "/agent",
      readPackage: readerFor({
        "broken-package": { root: "/agent/npm/node_modules/broken-package", extensions: ["./one.js", "./two.js"] },
      }),
      readExtras: () => ["broken-package"],
      registerRequiredChildExtensions: fakeRegistration((input) => calls.push(input as (typeof calls)[number])),
      writeSentinel: async (_agentDir, failure) => { sentinels.push(failure.packages); return "/agent/sentinel.ts" },
      ownExtension: CHILD_GATES_EXTENSION,
      log: (message) => logs.push(message),
    })
    extension(pi.api as never)
    await pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "session" } })
    expect(sentinels).toEqual([["broken-package"]])
    expect(calls[0]?.extensions).toEqual([{ id: "cg-sentinel", path: "/agent/sentinel.ts" }, { id: "cg-self", path: CHILD_GATES_EXTENSION }])
    expect(logs[0]).toContain("broken [broken-package]")
  })

  test("registers its own file once, so a child's own launches are gated too", async () => {
    const pi = fakePi()
    const calls: { extensions: readonly { id: string; path: string }[] }[] = []
    const source = "git:github.com/acme/gates"
    const extension = createChildGatesExtension({
      agentDir: "/agent",
      readPackage: readerFor({
        [source]: {
          root: "/repo",
          extensions: ["./child-gates.ts", "./rules.ts"],
          files: { "./child-gates.ts": CHILD_GATES_EXTENSION, "./rules.ts": "/repo/rules.ts" },
        },
      }),
      readExtras: () => [source],
      registerRequiredChildExtensions: fakeRegistration((input) => calls.push(input as (typeof calls)[number])),
      ownExtension: CHILD_GATES_EXTENSION,
      log: () => {},
    })
    extension(pi.api as never)
    await pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "session" } })
    expect(calls[0]?.extensions).toEqual([
      { id: id(source, 0), path: CHILD_GATES_EXTENSION },
      { id: id(source, 1), path: "/repo/rules.ts" },
    ])
  })
})

/** A session context as pi hands it to `session_start` and `tool_call` handlers. */
const session = (id = "session", cwd?: string) => ({ sessionManager: { getSessionId: () => id }, hasUI: false, ...(cwd ? { cwd } : {}) })

/** child-gates over a real agent directory, with pi-subagents' registration and the sentinel writer recorded. */
function gatesIn(dir: string, register?: () => Promise<never>) {
  const pi = fakePi()
  const calls: RegistrationInput[] = []
  const sentinels: { packages: string[]; problems: string[] }[] = []
  // A builtin `coder` agent with no machine, so launches resolve to local children.
  writeFiles(dir, { "builtin-agents/coder.md": "---\nname: coder\n---\nbody\n" })
  createChildGatesExtension({
    agentDir: dir,
    home: dir,
    builtinAgentDirs: [path.join(dir, "builtin-agents")],
    registerRequiredChildExtensions: register ?? fakeRegistration((input) => { calls.push(input) }),
    writeSentinel: async (_agentDir, failure) => { sentinels.push(failure); return path.join(dir, "sentinel.ts") },
    ownExtension: CHILD_GATES_EXTENSION,
    log: () => {},
  })(pi.api as never)
  const launch = (toolName: string, input: Record<string, unknown>, id?: string) =>
    pi.handler("tool_call")({ toolName, toolCallId: "call-1", input }, session(id, dir)) as Promise<{ block: true; reason: string } | undefined>
  return { start: (id?: string) => pi.handler("session_start")({ reason: "startup" }, session(id, dir)), launch, calls, sentinels }
}

const LAUNCHES = [
  ["a foreground subagent", "subagent", { agent: "coder", task: "t" }],
  ["a background subagent", "subagent", { agent: "coder", task: "t", async: true }],
  ["a workflow child", "subagent_launch", { workflowRunId: "r", key: "k", agent: "coder", task: "t", cwd: "/project" }],
] as const

// Local native children load every gate; child-gates decides about runners and machines in its own tool_call gate.
describe("no registration asks pi-subagents to require the gates for every runner", () => {
  test.each([
    ["built-in gates only", {}],
    ["an extra package", {
      "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }),
      "npm/node_modules/@acme/pi-gate/package.json": manifest(["./index.ts"]),
      "npm/node_modules/@acme/pi-gate/index.ts": "export default () => {}",
    }],
    ["an invalid child-gates key, which adds the sentinel", { "settings.json": settings({ extraPackages: "@acme/pi-gate" }) }],
    ["a broken package, which adds the sentinel", {
      "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }),
      "npm/node_modules/@acme/pi-gate/package.json": manifest(["./gone.ts"]),
    }],
  ])("%s", async (_name, files: Record<string, string>) => {
    await withAgentDirAsync(files, async (dir) => {
      const gates = gatesIn(dir)
      await gates.start()
      expect(gates.calls).toHaveLength(1)
      expect(gates.calls[0]?.requireForAllRunners).toBeUndefined()
    })
  })
})

describe("child-gates fails closed on an invalid child-gates key", () => {
  const INVALID: Array<[string, Record<string, string>, string]> = [
    ["an unparseable settings.json", { "settings.json": "{" }, "settings.json is not valid JSON"],
    ["a settings.json that is not an object", { "settings.json": "[]" }, "settings.json is not a JSON object"],
    ["a settings.json that cannot be read", { "settings.json/not-a-file": "" }, "settings.json could not be read"],
    ["a key that is a JSON array", { "settings.json": settings([]) }, 'the "child-gates" key in'],
    ["a key that is null", { "settings.json": settings(null) }, 'the "child-gates" key in'],
    ["extraPackages that is not an array", { "settings.json": settings({ extraPackages: "@acme/pi-gate" }) }, "extraPackages must be an array"],
    ["a padded name", { "settings.json": settings({ extraPackages: [" @acme/pi-gate"] }) }, "extraPackages must be an array of non-empty package names"],
    ["a refused git source", { "settings.json": settings({ extraPackages: ["git:github.com/acme"] }) }, "entry 'git:github.com/acme' is not a git source"],
    ["an npm package that is not installed", { "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }) }, 'key "child-gates": extraPackages entry \'@acme/pi-gate\' is not installed'],
    ["a git package that is not cloned", { "settings.json": settings({ extraPackages: ["git:github.com/acme/gates"] }) }, "entry 'git:github.com/acme/gates' is not installed"],
    [
      "an installed package whose listed file is missing",
      { "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }), "npm/node_modules/@acme/pi-gate/package.json": manifest(["./gone.ts"]) },
      "entry '@acme/pi-gate' does not resolve: pi.extensions[0] './gone.ts'",
    ],
  ]

  describe.each(INVALID)("%s", (_name, files, detail) => {
    test.each(LAUNCHES)("refuses %s, naming settings.json, the key, the problem and the fix", async (_launch, toolName, input) => {
      await withAgentDirAsync(files, async (dir) => {
        const gates = gatesIn(dir)
        await gates.start()
        const verdict = await gates.launch(toolName, input)
        expect(verdict?.block).toBe(true)
        expect(verdict?.reason).toContain(`Fix the "child-gates" key in ${path.join(dir, "settings.json")}:`)
        expect(verdict?.reason).toContain(detail)
        expect(verdict?.reason).toContain("/reload")
      })
    })

    test("registers the sentinel too, so a child started without a tool call fails", async () => {
      await withAgentDirAsync(files, async (dir) => {
        const gates = gatesIn(dir)
        await gates.start()
        expect(gates.calls[0]?.extensions).toContainEqual({ id: "cg-sentinel", path: path.join(dir, "sentinel.ts") })
        expect(gates.sentinels[0]?.problems.join("\n")).toContain(detail)
      })
    })
  })

  test.each([
    ["no settings.json", {}],
    ["a settings.json without the key", { "settings.json": '{"defaultThinkingLevel":"high"}' }],
    ["a stale, invalid child-gates.json and no key", { "child-gates.json": "{" }],
    ["a stale child-gates.json that names a missing package", { "child-gates.json": '{"extraPackages":["@acme/pi-gate"]}', "settings.json": settings({}) }],
  ])("%s keeps the built-in gates and lets every launch through", async (_name, files: Record<string, string>) => {
    await withAgentDirAsync(files, async (dir) => {
      const gates = gatesIn(dir)
      await gates.start()
      for (const [, toolName, input] of LAUNCHES) expect(await gates.launch(toolName, input)).toBeUndefined()
      expect(gates.calls[0]?.extensions).toEqual([{ id: "cg-self", path: CHILD_GATES_EXTENSION }])
      expect(gates.sentinels).toEqual([])
    })
  })

  test("a valid key registers its packages and lets launches through", async () => {
    await withAgentDirAsync({
      "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }),
      "npm/node_modules/@acme/pi-gate/package.json": manifest(["./index.ts"]),
      "npm/node_modules/@acme/pi-gate/index.ts": "export default () => {}",
    }, async (dir) => {
      const gates = gatesIn(dir)
      await gates.start()
      expect(await gates.launch("subagent", { agent: "coder", task: "t" })).toBeUndefined()
      expect(gates.calls[0]?.extensions.map((entry) => entry.path)).toContain(path.join(dir, "npm/node_modules/@acme/pi-gate/index.ts"))
    })
  })

  test("ignores the key in a project's .pi/settings.json", async () => {
    await withAgentDirAsync({ "project/.pi/settings.json": settings({ extraPackages: ["@acme/pi-gate"] }) }, async (dir) => {
      const previous = process.cwd()
      process.chdir(path.join(dir, "project"))
      try {
        const gates = gatesIn(dir)
        await gates.start()
        for (const [, toolName, input] of LAUNCHES) expect(await gates.launch(toolName, input)).toBeUndefined()
        expect(gates.calls[0]?.extensions).toEqual([{ id: "cg-self", path: CHILD_GATES_EXTENSION }])
      } finally {
        process.chdir(previous)
      }
    })
  })

  test("a launch in a session child-gates has not started registers first, once", async () => {
    await withAgentDirAsync({ "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }) }, async (dir) => {
      const gates = gatesIn(dir)
      expect((await gates.launch("subagent", { agent: "coder", task: "t" }, "fresh"))?.reason).toContain("entry '@acme/pi-gate' is not installed")
      expect((await gates.launch("subagent", { agent: "coder", task: "t" }, "fresh"))?.block).toBe(true)
      expect(gates.calls).toHaveLength(1)
    })
  })

  test("a registration that throws refuses every launch with its error", async () => {
    await withAgentDirAsync({}, async (dir) => {
      const gates = gatesIn(dir, async () => { throw new Error("pi-subagents is installed but its required child-extension API is unavailable") })
      await gates.start()
      expect((await gates.launch("subagent", { agent: "coder", task: "t" }))?.reason).toContain("required child-extension API is unavailable")
    })
  })

  test("other tools pass", async () => {
    await withAgentDirAsync({ "settings.json": "{" }, async (dir) => {
      const gates = gatesIn(dir)
      await gates.start()
      expect(await gates.launch("bash", { command: "ls" })).toBeUndefined()
    })
  })
})

describe("the sentinel", () => {
  test("fails child startup with the problems and the broken packages it was written for", async () => {
    await withAgentDirAsync({}, async (dir) => {
      writeFileSync(path.join(dir, "failure-x.ts"), SENTINEL_SOURCE)
      writeFileSync(path.join(dir, "failure-x.json"), JSON.stringify({ packages: ["broken-package"], problems: ["/agent/settings.json key \"child-gates\": extraPackages entry '@acme/pi-gate' is not installed"] }))
      const { default: sentinel } = await import(path.join(dir, "failure-x.ts"))
      let start: (() => void) | undefined
      sentinel({ on: (_event: string, handler: () => void) => { start = handler } })
      expect(() => start?.()).toThrow("entry '@acme/pi-gate' is not installed")
      expect(() => start?.()).toThrow("broken for broken-package")
      expect(() => start?.()).toThrow('Fix the "child-gates" key in settings.json in the Pi agent directory')
    })
  })
})

/** An agent directory with one installed gate and builtin agents: local, placed on `box`, delegating, and external. */
const MACHINE_FILES = {
  "npm/node_modules/cc-safety-net/package.json": JSON.stringify({ name: "cc-safety-net", version: "2.9.0", pi: { extensions: ["./index.js"] } }),
  "npm/node_modules/cc-safety-net/index.js": "export default () => {}",
  "builtin-agents/coder.md": "---\nname: coder\ntools: read, bash\n---\nbody\n",
  "builtin-agents/remote-coder.md": "---\nname: remote-coder\nmachine: box\n---\nbody\n",
  "builtin-agents/lead.md": "---\nname: lead\ntools: read, subagent\n---\nbody\n",
  "builtin-agents/claude.md": "---\nname: claude\nrunner:\n  type: external-cli\n  command: claude\n---\nbody\n",
}

/** child-gates over `dir` whose machines answer through `transport`. */
function machineGates(dir: string, transport: MachineTransport) {
  const pi = fakePi()
  createChildGatesExtension({
    agentDir: dir,
    home: dir,
    builtinAgentDirs: [path.join(dir, "builtin-agents")],
    readExtras: () => [],
    registerRequiredChildExtensions: fakeRegistration(),
    transport,
    cache: new AttestationCache(),
    ownExtension: CHILD_GATES_EXTENSION,
    log: () => {},
  })(pi.api as never)
  const launch = (input: Record<string, unknown>, toolName = "subagent") =>
    pi.handler("tool_call")({ toolName, input }, session("session", dir)) as Promise<{ block: true; reason: string } | undefined>
  return { start: () => pi.handler("session_start")({}, session("session", dir)), launch }
}

/** A transport that answers with the plan of `dir` as this machine sees it, changed by `edit`, counting its runs. */
function mirror(dir: string, edit: (plan: GatePlan) => GatePlan = (plan) => plan) {
  const state = { runs: 0 }
  const transport: MachineTransport = async () => {
    state.runs++
    const local = buildLocalPlan({ agentDir: dir, readPackage: createPackageReader(dir), readExtras: () => [] })
    return { exitCode: 0, stdout: JSON.stringify(edit(local.gatePlan())) }
  }
  return { transport, state }
}

describe("the plan command", () => {
  test("the built child-gates-plan.js prints this machine's gate plan with --json", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const script = path.join(import.meta.dir, "..", "pi", "child-gates-plan.js")
      const run = Bun.spawnSync([process.execPath, script, "--json"], { env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: dir } })
      expect(run.exitCode).toBe(0)
      const printed = JSON.parse(run.stdout.toString())
      expect(printed).toMatchObject({ version: 2, childGates: true, problemCount: 0 })
      expect(printed.packages.map((entry: { name: string; version?: string }) => [entry.name, entry.version])).toEqual([["cc-safety-net", "2.9.0"]])
      expect(run.stdout.toString()).not.toContain(dir)
    })
  })
})

describe("the refusal matrix", () => {
  test("a local launch runs no probe and passes", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const { transport, state } = mirror(dir)
      const gates = machineGates(dir, transport)
      await gates.start()
      expect(await gates.launch({ agent: "coder", task: "t" })).toBeUndefined()
      expect(await gates.launch({ agent: "coder", task: "t", options: { machine: "local" } })).toBeUndefined()
      expect(state.runs).toBe(0)
    })
  })

  test("a local parallel and chain whose steps give no cwd and no machine pass, and so do their workflow children", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport)
      await gates.start()
      expect(await gates.launch({ tasks: [{ agent: "coder", task: "a" }, { agent: "coder", task: "b" }] })).toBeUndefined()
      expect(await gates.launch({ chain: [{ agent: "coder", task: "a" }, { parallel: [{ agent: "coder", task: "b" }] }] })).toBeUndefined()
      // pi-subagents gives every fresh local workflow child its run's cwd (pinned in placement.test.ts).
      expect(await gates.launch({ workflowRunId: "r", key: "k", agent: "coder", task: "t", cwd: dir }, "subagent_launch")).toBeUndefined()
    })
  })

  test("a workflow child that pi-subagents places is refused: the call does not say where", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport)
      await gates.start()
      const verdict = await gates.launch({ workflowRunId: "r", key: "k", agent: "remote-coder", task: "t" }, "subagent_launch")
      expect(verdict?.reason).toContain("place remote children with a direct subagent call".replace("place", "Place"))
    })
  })

  test("an attested machine passes, and a second launch within ten minutes is not probed again", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const { transport, state } = mirror(dir)
      const gates = machineGates(dir, transport)
      await gates.start()
      expect(await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } })).toBeUndefined()
      expect(await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } })).toBeUndefined()
      expect(state.runs).toBe(1)
    })
  })

  test("the agent's frontmatter machine and the user's agentOverrides machine are attested", async () => {
    await withAgentDirAsync({ ...MACHINE_FILES, "settings.json": JSON.stringify({ subagents: { agentOverrides: { coder: { machine: "far" } } } }) }, async (dir) => {
      const asked: string[] = []
      const transport: MachineTransport = async (machine) => {
        asked.push(machine)
        return { exitCode: 255, stdout: "" }
      }
      const gates = machineGates(dir, transport)
      await gates.start()
      expect((await gates.launch({ agent: "remote-coder", task: "t" }))?.reason).toContain("machine 'box' is unreachable")
      expect((await gates.launch({ agent: "coder", task: "t" }))?.reason).toContain("machine 'far' is unreachable")
      expect(asked).toEqual(["box", "far"])
    })
  })

  test("a machine whose gates are older is refused, naming the package, the versions and the fix", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const older = mirror(dir, (plan) => ({ ...plan, packages: plan.packages.map((entry) => ({ ...entry, version: "2.8.0" })) }))
      const gates = machineGates(dir, older.transport)
      await gates.start()
      const verdict = await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } })
      expect(verdict?.reason).toContain("cc-safety-net: older there (here 2.9.0, there 2.8.0)")
      expect(verdict?.reason).toContain("`offload doctor box --fix`")
      expect(verdict?.reason).not.toContain(dir)
    })
  })

  test("a machine without child-gates is refused", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, async () => ({ exitCode: 3, stdout: "" }))
      await gates.start()
      expect((await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } }))?.reason).toContain("child-gates is not installed on machine 'box'")
    })
  })

  test("a delegating agent is refused on a machine without a probe, whichever way it gets there", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const { transport, state } = mirror(dir)
      const gates = machineGates(dir, transport)
      await gates.start()
      const verdict = await gates.launch({ agent: "lead", task: "t", options: { machine: "box" } })
      expect(verdict?.reason).toContain("Launch it locally, or broker its helpers through the orchestrator (offload skill)")
      expect(state.runs).toBe(0)
      // The same agent runs locally.
      expect(await gates.launch({ agent: "lead", task: "t" })).toBeUndefined()
    })
  })

  test("an agentOverrides tools entry that adds subagent makes the agent a delegator", async () => {
    await withAgentDirAsync({ ...MACHINE_FILES, "settings.json": JSON.stringify({ subagents: { agentOverrides: { coder: { tools: ["read", "subagent"] } } } }) }, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport)
      await gates.start()
      expect((await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } }))?.reason).toContain("offload skill")
    })
  })

  test("an external runner is refused, here or on a machine", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport)
      await gates.start()
      expect((await gates.launch({ agent: "claude", task: "t" }))?.reason).toContain("runner.type 'external-cli'")
      expect((await gates.launch({ tasks: [{ agent: "coder", task: "a" }, { agent: "claude", task: "b" }] }))?.reason).toContain("runner.type 'external-cli'")
    })
  })

  test("an ambiguous placement is refused: an unknown agent or a field child-gates does not know", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport)
      await gates.start()
      expect((await gates.launch({ agent: "runtime-only", task: "t" }))?.reason).toContain("found no definition of agent 'runtime-only'")
      expect((await gates.launch({ agent: "coder", task: "t", options: { host: "box" } }))?.reason).toContain("does not recognise subagent options field 'host'")
    })
  })

  test("a machine that does not answer within the probe deadline is refused", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const pi = fakePi()
      createChildGatesExtension({
        agentDir: dir,
        home: dir,
        builtinAgentDirs: [path.join(dir, "builtin-agents")],
        readExtras: () => [],
        registerRequiredChildExtensions: fakeRegistration(),
        transport: (_machine, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: null, stdout: "" }))),
        probeTimeoutMs: 20,
        ownExtension: CHILD_GATES_EXTENSION,
        log: () => {},
      })(pi.api as never)
      await pi.handler("session_start")({}, session("session", dir))
      const verdict = (await pi.handler("tool_call")({ toolName: "subagent", input: { agent: "coder", task: "t", options: { machine: "box" } } }, session("session", dir))) as
        | { reason: string }
        | undefined
      expect(verdict?.reason).toContain("machine 'box' did not report its gate plan within 1 s")
    })
  })

  test("a nested launch from a local child is gated the same way: the child loads child-gates too", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const parent = gatesIn(dir)
      await parent.start()
      expect(parent.calls[0]?.extensions).toContainEqual({ id: "cg-self", path: CHILD_GATES_EXTENSION })
      // The child's session runs its own copy of child-gates.
      const child = machineGates(dir, mirror(dir).transport)
      await child.start()
      expect(await child.launch({ agent: "coder", task: "t" })).toBeUndefined()
      expect((await child.launch({ agent: "lead", task: "t", options: { machine: "box" } }))?.reason).toContain("offload skill")
      expect((await child.launch({ agent: "claude", task: "t" }))?.reason).toContain("runner.type 'external-cli'")
    })
  })

  test("a launch whose machine is filtered off there is refused", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const filtered = mirror(dir, (plan) => ({ ...plan, packages: plan.packages.map((entry) => ({ ...entry, filter: [], filteredOff: true })) }))
      const gates = machineGates(dir, filtered.transport)
      await gates.start()
      expect((await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } }))?.reason).toContain("filtered off by that machine's package settings")
    })
  })
})
