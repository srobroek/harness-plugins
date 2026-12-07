import { describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { AdmitPlacement } from "./child-gates/admission.ts"
import { AttestationCache, type GatePlan, type MachineTransport, selectorResolver } from "./child-gates/attestation.ts"
import { CREW_GATE_ENV, CREW_REFUSAL, underCrew } from "./child-gates/crew.ts"
import { type Discovery, discoverRegistries, FANOUT_CHILD_SOURCE, MIXED_SOURCES_REASON, type ToolInfo } from "./child-gates/discovery.ts"
import { buildLocalPlan } from "./child-gates/local-plan.ts"
import {
  buildRegistrationPlan,
  createPackageReader,
  DEFAULT_PACKAGES,
  gitCommit,
  type PackageReader,
  readExtraPackages,
  retiredNotice,
  withFailureSentinel,
} from "./child-gates/registration.ts"
import { SENTINEL_SOURCE } from "./child-gates/sentinel-source.ts"
import { createChildGatesExtension, type SentinelFailure } from "./child-gates.ts"

/** child-gates' own extension file, which children load too. */
const CHILD_GATES_EXTENSION = "/agent/npm/node_modules/@srobroek/pi-child-gates/extensions/child-gates.js"

type RegistrationInput = {
  sessionId: string
  extensions: readonly { id: string; path: string }[]
  requireForAllRunners?: boolean
  admitPlacement?: AdmitPlacement
}

/** A fake pi-subagents install that records each registration; `admitsPlacements` makes it offer admitPlacement. */
function fakeRegistration(
  record: (input: RegistrationInput) => void = () => {},
  { admitsPlacements = false, onDispose = () => {} }: { admitsPlacements?: boolean; onDispose?: () => void } = {},
): () => Promise<Discovery> {
  return async () => ({
    apis: [{ id: "fake", admitsPlacements, register: (input) => { record(input as RegistrationInput); return { dispose: onDispose } } }],
    problems: [],
    launchToolsFound: true,
  })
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
  test("a retired extension package listed in extraPackages is ignored with a notice, never broken", () => {
    const chezmoi = "@srobroek/pi-chezmoi-editor"
    const skillsOnly = { root: "/agent/npm/node_modules/chezmoi" }
    const plan = buildRegistrationPlan(readerFor({ [chezmoi]: skillsOnly }), [chezmoi, "@acme/pi-gate"])
    expect(DEFAULT_PACKAGES).not.toContain(chezmoi)
    expect(plan.retiredPackages).toEqual([chezmoi])
    expect(plan.brokenPackages).toEqual([])
    expect(plan.missingPackages).not.toContain(chezmoi)
    expect(plan.missingPackages).toContain("@acme/pi-gate")
  })

  describe("retired pi-safety", () => {
    const safety = "@srobroek/pi-safety"
    const installed = { [safety]: { root: "/agent/npm/node_modules/safety", extensions: ["./index.js"], files: { "./index.js": "/safety/index.js" } } }
    const expectNoticeOnly = (plan: ReturnType<typeof buildRegistrationPlan>) => {
      expect(DEFAULT_PACKAGES).not.toContain(safety)
      expect(plan.retiredPackages).toEqual([safety])
      expect(plan.brokenPackages).toEqual([])
      expect(plan.registeredPackages).not.toContain(safety)
      expect(plan.extensions.map((extension) => extension.path)).not.toContain("/safety/index.js")
      expect(plan.missingPackages).not.toContain(safety)
    }
    test("installed but not listed: noticed, never registered or blocking", () => {
      expectNoticeOnly(buildRegistrationPlan(readerFor(installed), []))
    })
    test("listed but not installed: noticed, never missing", () => {
      expectNoticeOnly(buildRegistrationPlan(readerFor({}), [safety]))
    })
    test("installed and listed: noticed once", () => {
      expectNoticeOnly(buildRegistrationPlan(readerFor(installed), [safety]))
    })
  })

  test("the notice matches the detected state", () => {
    const safety = "@srobroek/pi-safety"
    const chezmoi = "@srobroek/pi-chezmoi-editor"
    const listedOnly = retiredNotice({ listed: [safety], installed: [] })
    expect(listedOnly).toContain("remove it from child-gates.extraPackages")
    expect(listedOnly).not.toContain("pi remove")
    const installedOnly = retiredNotice({ listed: [], installed: [safety] })
    expect(installedOnly).toContain("pi remove npm:@srobroek/pi-safety")
    expect(installedOnly).not.toContain("extraPackages")
    const both = retiredNotice({ listed: [safety], installed: [safety] })
    expect(both).toContain("extraPackages")
    expect(both).toContain("pi remove")
    expect(retiredNotice({ listed: [], installed: [chezmoi] })).toBeUndefined()
    expect(retiredNotice({ listed: [], installed: [] })).toBeUndefined()
    expect(retiredNotice({ listed: [safety], installed: [] })).not.toContain("skills only")
  })

  test("other skills-only extras stay fail-closed", () => {
    const plan = buildRegistrationPlan(readerFor({ "@acme/skills": { root: "/x" } }), ["@acme/skills"])
    expect(plan.brokenPackages).toEqual([{ name: "@acme/skills", reason: "package.json has no pi.extensions entries" }])
  })

  test("includes configured extra packages once, after the leading packages", () => {
    const plan = buildRegistrationPlan(readerFor({}), ["@acme/pi-gate", "cc-safety-net"])
    expect(DEFAULT_PACKAGES).toEqual([
      "cc-safety-net",
      "@srobroek/pi-child-gates",
      "@srobroek/pi-beads-enforcer",
      "@srobroek/pi-trunk-dev-policy",
      "@srobroek/pi-worktrunk-merge-policy",
      "context-mode",
    ])
    expect(plan.missingPackages).toEqual(["cc-safety-net", "@acme/pi-gate", ...DEFAULT_PACKAGES.filter((name) => name !== "cc-safety-net")])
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

describe("child-gates start invalidated during discovery", () => {
  /** An extension whose discovery waits on `release`; `live` holds the registrations the registry still has. */
  function pending() {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const live = new Set<number>()
    let registered = 0
    const discover = async (): Promise<Discovery> => {
      await gate
      return {
        apis: [
          {
            id: "fake",
            admitsPlacements: false,
            register: () => {
              const n = ++registered
              live.add(n)
              return { dispose: () => void live.delete(n) }
            },
          },
        ],
        problems: [],
        launchToolsFound: true,
      }
    }
    const pi = fakePi()
    createChildGatesExtension({
      agentDir: "/agent",
      readPackage: readerFor({}),
      readExtras: () => [],
      discover,
      ownExtension: CHILD_GATES_EXTENSION,
      log: () => {},
    })(pi.api as never)
    return { pi, release, live }
  }

  test("a shutdown while discovery is pending leaves no registration behind", async () => {
    const { pi, release, live } = pending()
    const started = pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "s1" } })
    await pi.handler("session_shutdown")()
    release()
    await started
    expect(live.size).toBe(0)
  })

  test("a superseded start keeps only the newest registration", async () => {
    const { pi, release, live } = pending()
    const first = pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "s1" } })
    const second = pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "s2" } })
    release()
    await Promise.all([first, second])
    expect(live.size).toBe(1)
    await pi.handler("session_shutdown")()
    expect(live.size).toBe(0)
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
      discover: fakeRegistration((input) => { calls.push(input) }, { onDispose: () => { disposed++ } }),
      ownExtension: CHILD_GATES_EXTENSION,
      log: (message) => logs.push(message),
    })
    extension(pi.api as never)
    await pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "session" } })
    expect(calls).toHaveLength(1)
    // requireForAllRunners false: a machine child runs with the gates installed on its host.
    expect(calls[0]).toEqual({
      sessionId: "session",
      extensions: [
        { id: "cg-Y2Mtc2FmZXR5LW5ldA-0", path: "/agent/npm/node_modules/cc-safety-net/index.js" },
        { id: "cg-self", path: CHILD_GATES_EXTENSION },
      ],
      requireForAllRunners: false,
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
      discover: fakeRegistration((input) => calls.push(input as (typeof calls)[number])),
      writeSentinel: async (_agentDir, failure) => { sentinels.push(failure.problems.map((problem) => problem.package)); return "/agent/sentinel.ts" },
      ownExtension: CHILD_GATES_EXTENSION,
      log: (message) => logs.push(message),
    })
    extension(pi.api as never)
    await pi.handler("session_start")({}, { sessionManager: { getSessionId: () => "session" } })
    expect(sentinels).toEqual([["broken-package"]])
    expect(calls[0]?.extensions).toEqual([{ id: "cg-sentinel", path: "/agent/sentinel.ts" }, { id: "cg-self", path: CHILD_GATES_EXTENSION }])
    expect(logs[0]).toContain("broken-package: does not resolve")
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
      discover: fakeRegistration((input) => calls.push(input as (typeof calls)[number])),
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
function gatesIn(dir: string, register?: () => Promise<Discovery>) {
  const pi = fakePi()
  const calls: RegistrationInput[] = []
  const sentinels: SentinelFailure[] = []
  // A builtin `coder` agent with no machine, so launches resolve to local children.
  writeFiles(dir, { "builtin-agents/coder.md": "---\nname: coder\n---\nbody\n" })
  createChildGatesExtension({
    agentDir: dir,
    home: dir,
    builtinAgentDirs: [path.join(dir, "builtin-agents")],
    discover: register ?? fakeRegistration((input) => { calls.push(input) }),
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

// pi-subagents refuses every machine and external child on every launch route while a registration requires its gates.
describe("no registration requires the gates for non-local runners", () => {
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
      expect(gates.calls[0]?.requireForAllRunners).toBe(false)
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
    ["an npm package that is not installed", { "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }) }, "@acme/pi-gate: is named in extraPackages but not installed"],
    ["a git package that is not cloned", { "settings.json": settings({ extraPackages: ["git:github.com/acme/gates"] }) }, "git:github.com/acme/gates: is named in extraPackages but not installed"],
    [
      "an installed package whose listed file is missing",
      { "settings.json": settings({ extraPackages: ["@acme/pi-gate"] }), "npm/node_modules/@acme/pi-gate/package.json": manifest(["./gone.ts"]) },
      "@acme/pi-gate: does not resolve: pi.extensions[0] './gone.ts'",
    ],
  ]

  describe.each(INVALID)("%s", (_name, files, detail) => {
    test.each(LAUNCHES)("refuses %s, naming the key and the fix but no path", async (_launch, toolName, input) => {
      await withAgentDirAsync(files, async (dir) => {
        const gates = gatesIn(dir)
        await gates.start()
        const verdict = await gates.launch(toolName, input)
        expect(verdict?.block).toBe(true)
        expect(verdict?.reason).toContain("without its required safety gates")
        expect(verdict?.reason).toContain(detail)
        expect(verdict?.reason).toContain('the "child-gates" key in pi\'s user settings')
        expect(verdict?.reason).toContain("/reload")
        expect(verdict?.reason).not.toContain(dir)
      })
    })

    test("registers the sentinel too, so a child started without a tool call fails", async () => {
      await withAgentDirAsync(files, async (dir) => {
        const gates = gatesIn(dir)
        await gates.start()
        expect(gates.calls[0]?.extensions).toContainEqual({ id: "cg-sentinel", path: path.join(dir, "sentinel.ts") })
        expect(gates.sentinels[0]?.problems.map((problem) => `${problem.package}: ${problem.reason}`).join("\n")).toContain(detail)
        expect(JSON.stringify(gates.sentinels[0])).not.toContain(dir)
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
      expect((await gates.launch("subagent", { agent: "coder", task: "t" }, "fresh"))?.reason).toContain("@acme/pi-gate: is named in extraPackages but not installed")
      expect((await gates.launch("subagent", { agent: "coder", task: "t" }, "fresh"))?.block).toBe(true)
      expect(gates.calls).toHaveLength(1)
    })
  })

  test("a discovery that throws refuses every launch without leaking its error", async () => {
    await withAgentDirAsync({}, async (dir) => {
      const gates = gatesIn(dir, async () => { throw new Error(`pi-subagents is installed but its required child-extension API is unavailable at ${dir}`) })
      await gates.start()
      const verdict = await gates.launch("subagent", { agent: "coder", task: "t" })
      expect(verdict?.reason).toContain("pi-subagents: child-gates could not look up the pi-subagents pi loaded")
      expect(verdict?.reason).toContain("are not protected")
      expect(verdict?.reason).not.toContain(dir)
    })
  })

  test("pi reporting no launch tools refuses a launch that arrives anyway", async () => {
    await withAgentDirAsync({}, async (dir) => {
      const gates = gatesIn(dir, async () => ({ apis: [], problems: [], launchToolsFound: false }))
      await gates.start()
      for (const [, toolName, input] of LAUNCHES) expect((await gates.launch(toolName, input))?.reason).toContain("pi reports no pi-subagents that registered the launch tools")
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
  test("fails child startup with each package and reason it was written for, naming no path", async () => {
    await withAgentDirAsync({}, async (dir) => {
      writeFileSync(path.join(dir, "failure-x.ts"), SENTINEL_SOURCE)
      writeFileSync(path.join(dir, "failure-x.json"), JSON.stringify({ problems: [{ package: "@acme/pi-gate", reason: "is named in extraPackages but not installed" }, { package: "broken-package", reason: "is broken" }] }))
      const { default: sentinel } = await import(path.join(dir, "failure-x.ts"))
      let start: (() => void) | undefined
      sentinel({ on: (_event: string, handler: () => void) => { start = handler } })
      expect(() => start?.()).toThrow("- @acme/pi-gate: is named in extraPackages but not installed")
      expect(() => start?.()).toThrow("- broken-package: is broken")
      expect(() => start?.()).toThrow('the "child-gates" key in pi\'s user settings')
    })
  })

  test("an unreadable failure record still fails the child", async () => {
    await withAgentDirAsync({}, async (dir) => {
      writeFileSync(path.join(dir, "failure-y.ts"), SENTINEL_SOURCE)
      const { default: sentinel } = await import(path.join(dir, "failure-y.ts"))
      let start: (() => void) | undefined
      sentinel({ on: (_event: string, handler: () => void) => { start = handler } })
      expect(() => start?.()).toThrow("its failure record cannot be read")
    })
  })
})

/** An agent directory with installed gates, the settings that load them, and builtin agents: local, placed, delegating and external. */
const MACHINE_FILES = {
  "settings.json": JSON.stringify({ packages: ["npm:cc-safety-net", "npm:@srobroek/pi-child-gates"] }),
  "npm/node_modules/cc-safety-net/package.json": JSON.stringify({ name: "cc-safety-net", version: "2.9.0", pi: { extensions: ["./index.js"] } }),
  "npm/node_modules/cc-safety-net/index.js": "export default () => {}",
  "npm/node_modules/@srobroek/pi-child-gates/package.json": JSON.stringify({
    name: "@srobroek/pi-child-gates",
    version: "1.0.0",
    pi: { extensions: ["./extensions/child-gates.js"] },
  }),
  "npm/node_modules/@srobroek/pi-child-gates/extensions/child-gates.js": "export default () => {}",
  "builtin-agents/coder.md": "---\nname: coder\ntools: read, bash\n---\nbody\n",
  "builtin-agents/remote-coder.md": "---\nname: remote-coder\nmachine: box\n---\nbody\n",
  "builtin-agents/lead.md": "---\nname: lead\ntools: read, subagent\n---\nbody\n",
  "builtin-agents/claude.md": "---\nname: claude\nrunner:\n  type: external-cli\n  command: claude\n---\nbody\n",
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

/** child-gates over `dir`, registered with a fake pi-subagents that offers admitPlacement when `admitsPlacements`. */
function machineGates(dir: string, transport: MachineTransport, { admitsPlacements = false, probeTimeoutMs }: { admitsPlacements?: boolean; probeTimeoutMs?: number } = {}) {
  const pi = fakePi()
  const calls: RegistrationInput[] = []
  createChildGatesExtension({
    agentDir: dir,
    home: dir,
    builtinAgentDirs: [path.join(dir, "builtin-agents")],
    readExtras: () => [],
    discover: fakeRegistration((input) => { calls.push(input) }, { admitsPlacements }),
    machines: { resolve: selectorResolver, transport },
    cache: new AttestationCache(),
    ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    isAncestor: () => undefined,
    ownExtension: CHILD_GATES_EXTENSION,
    log: () => {},
  })(pi.api as never)
  const launch = (input: Record<string, unknown>, toolName = "subagent") =>
    pi.handler("tool_call")({ toolName, input }, session("session", dir)) as Promise<{ block: true; reason: string } | undefined>
  const admit = (request: Parameters<AdmitPlacement>[0]) => {
    const callback = calls[0]?.admitPlacement
    if (!callback) throw new Error("no admitPlacement was registered")
    return callback(request)
  }
  return { start: () => pi.handler("session_start")({}, session("session", dir)), launch, admit, calls }
}

describe("the plan command", () => {
  test("the built child-gates-plan.js prints this machine's gate plan with --json", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const script = path.join(import.meta.dir, "..", "pi", "child-gates-plan.js")
      const run = Bun.spawnSync([process.execPath, script, "--json"], { env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: dir } })
      expect(run.exitCode).toBe(0)
      const printed = JSON.parse(run.stdout.toString())
      expect(printed).toMatchObject({ version: 2, childGates: true, problemCount: 0 })
      expect(printed.packages.map((entry: { name: string; version?: string }) => [entry.name, entry.version])).toEqual([
        ["cc-safety-net", "2.9.0"],
        ["@srobroek/pi-child-gates", "1.0.0"],
      ])
      expect(run.stdout.toString()).not.toContain(dir)
    })
  })

  test("a project that filters child-gates off makes the plan say so", async () => {
    await withAgentDirAsync(
      { ...MACHINE_FILES, "work/.pi/settings.json": JSON.stringify({ packages: [{ source: "npm:@srobroek/pi-child-gates", extensions: ["!child-gates.js"] }] }) },
      async (dir) => {
        const script = path.join(import.meta.dir, "..", "pi", "child-gates-plan.js")
        const cwd = Buffer.from(path.join(dir, "work"), "utf8").toString("base64url")
        const run = Bun.spawnSync([process.execPath, script, "--json", "--cwd-b64", cwd], { env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: dir } })
        expect(JSON.parse(run.stdout.toString()).childGates).toBe(false)
      },
    )
  })
})

/** The pi-subagents 0.90.0 install in this repository's node_modules. */
const PI_SUBAGENTS_DIR = path.join(import.meta.dir, "..", "..", "..", "node_modules", "pi-subagents")

/** The real registry module; every copy of pi-subagents in this process shares its global registry. */
const realRegistry = () => import(path.join(PI_SUBAGENTS_DIR, "src", "shared", "required-child-extensions.js"))

/** Copies the parts of pi-subagents 0.90.0 that its required-child-extensions export needs to `dest`, as another install. */
function copyPiSubagents(dest: string): string {
  const bundle = path.join(PI_SUBAGENTS_DIR, "bundle")
  const entry = readFileSync(path.join(bundle, "required-child-extensions.js"), "utf8")
  const files = ["required-child-extensions.js", ...[...entry.matchAll(/from "\.\/([^"]+)"/g)].map((match) => match[1] as string)]
  mkdirSync(path.join(dest, "bundle"), { recursive: true })
  for (const file of files) copyFileSync(path.join(bundle, file), path.join(dest, "bundle", file))
  copyFileSync(path.join(PI_SUBAGENTS_DIR, "package.json"), path.join(dest, "package.json"))
  writeFileSync(path.join(dest, "bundle", "index.js"), "export default () => {}")
  return path.join(dest, "bundle", "index.js")
}

/** The launch tools as pi reports them, registered by the extension files given. */
const launchTools = (subagent: string | undefined, subagentLaunch = subagent) => [
  { name: "read", sourceInfo: { path: "builtin:read" } },
  { name: "subagent", sourceInfo: subagent === undefined ? {} : { path: subagent } },
  { name: "subagent_launch", sourceInfo: subagentLaunch === undefined ? {} : { path: subagentLaunch } },
]

/** child-gates over `dir` with the default discovery (or the one given), given the tools pi reports. */
function realGates(dir: string, tools: readonly ToolInfo[], discover?: (tools: readonly ToolInfo[]) => Promise<Discovery>) {
  const pi = fakePi({ getAllTools: () => tools })
  const sessionId = `real-${path.basename(dir)}-${Math.random().toString(36).slice(2)}`
  writeFileSync(path.join(dir, "own.ts"), "export default () => {}")
  createChildGatesExtension({
    agentDir: dir,
    home: dir,
    builtinAgentDirs: [path.join(dir, "builtin-agents")],
    readExtras: () => [],
    ownExtension: path.join(dir, "own.ts"),
    log: () => {},
    ...(discover ? { discover } : {}),
  })(pi.api as never)
  const launch = (input: Record<string, unknown>, toolName = "subagent", toolCallId?: string) =>
    pi.handler("tool_call")({ toolName, input, ...(toolCallId ? { toolCallId } : {}) }, session(sessionId, dir)) as Promise<{ block: true; reason: string } | undefined>
  const result = (toolCallId: string, details: Record<string, unknown>, toolName = "subagent") =>
    pi.handler("tool_result")({ toolName, toolCallId, input: {}, content: [], details, isError: false }, session(sessionId, dir))
  return {
    sessionId,
    start: () => pi.handler("session_start")({}, session(sessionId, dir)),
    stop: () => pi.handler("session_shutdown")(),
    launch,
    result,
  }
}

describe("the real pi-subagents 0.90.0 registry", () => {
  test("the registration leaves machine, pane and external children to the tool call and their hosts, and admits local ones", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const gates = realGates(dir, launchTools(path.join(PI_SUBAGENTS_DIR, "bundle", "index.js")))
      await gates.start()
      const snapshot = shared.resolveRequiredChildExtensions(gates.sessionId)
      const admit = (launch: Record<string, unknown>) => () => shared.assertRequiredChildExtensionsAdmitted([snapshot], { agent: "coder", ...launch })
      // requireForAllRunners false: pi-subagents no longer refuses a non-local runner for these gates.
      expect(admit({ runnerType: "pi" })).not.toThrow()
      expect(admit({ runnerType: "pi", machine: "box" })).not.toThrow()
      expect(admit({ runnerType: "pi", machine: "local" })).not.toThrow()
      expect(admit({ runnerType: "external-cli" })).not.toThrow()
      expect(await gates.launch({ agent: "coder", task: "t" })).toBeUndefined()
      await gates.stop()
      expect(shared.resolveRequiredChildExtensions(gates.sessionId)).toEqual([])
    })
  })

  // P1 install discovery: the package comes from the provenance pi reports, wherever pi installed it.
  test.each([
    ["a project git install", "project/.pi/git/github.com/acme/pi-subagents"],
    ["a local package source", "vendor/forks/pi-subagents"],
    ["a legacy global npm install", "global/lib/node_modules/pi-subagents"],
  ])("%s that pi loaded is found and registered with", async (_name, where) => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const gates = realGates(dir, launchTools(copyPiSubagents(path.join(dir, where))))
      await gates.start()
      expect(shared.resolveRequiredChildExtensions(gates.sessionId).map((entry: { id: string }) => entry.id)).toContain("cg-self")
      expect(await gates.launch({ agent: "coder", task: "t" })).toBeUndefined()
      await gates.stop()
    })
  })

  test("an unreadable candidate does not stop the others, and the launch tools still fail closed", async () => {
    await withAgentDirAsync({ ...MACHINE_FILES, "broken/pi-subagents/package.json": "{", "broken/pi-subagents/bundle/index.js": "" }, async (dir) => {
      const shared = await realRegistry()
      const good = copyPiSubagents(path.join(dir, "good/pi-subagents"))
      const gates = realGates(dir, launchTools(path.join(dir, "broken/pi-subagents/bundle/index.js"), good))
      await gates.start()
      const ids = shared.resolveRequiredChildExtensions(gates.sessionId).map((entry: { id: string }) => entry.id)
      expect(ids).toContain("cg-self")
      // The sentinel fails a local child that starts on a route the tool call does not see.
      expect(ids).toContain("cg-sentinel")
      const verdict = await gates.launch({ agent: "coder", task: "t" })
      expect(verdict?.reason).toContain("pi-subagents: the package that registered the subagent tool offers no usable registry: its package.json cannot be read")
      expect(verdict?.reason).not.toContain(dir)
      await gates.stop()
    })
  })

  // P1 duplicate installs: two installs share the process-global registry, so child-gates registers once.
  test("two installs of 0.90.0 that share one registry get one registration, and local launches pass", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const gates = realGates(dir, launchTools(copyPiSubagents(path.join(dir, "npm/node_modules/pi-subagents")), copyPiSubagents(path.join(dir, "project/.pi/npm/node_modules/pi-subagents"))))
      await gates.start()
      expect(shared.resolveRequiredChildExtensions(gates.sessionId).map((entry: { id: string }) => entry.id)).toContain("cg-self")
      expect(await gates.launch({ agent: "coder", task: "t" })).toBeUndefined()
      await gates.stop()
      expect(shared.resolveRequiredChildExtensions(gates.sessionId)).toEqual([])
    })
  })

  test("a registry that refuses partway keeps the registrations already made, and shutdown releases them", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const real = await import(path.join(PI_SUBAGENTS_DIR, "bundle", "required-child-extensions.js"))
      const pi = fakePi()
      const sessionId = `partial-${Math.random().toString(36).slice(2)}`
      writeFileSync(path.join(dir, "own.ts"), "export default () => {}")
      createChildGatesExtension({
        agentDir: dir,
        home: dir,
        builtinAgentDirs: [path.join(dir, "builtin-agents")],
        readExtras: () => [],
        discover: async () => ({
          apis: [
            { id: "real", admitsPlacements: false, register: real.registerRequiredChildExtensions },
            { id: "other", admitsPlacements: false, register: () => { throw new Error("refused") } },
          ],
          problems: [],
          launchToolsFound: true,
        }),
        ownExtension: path.join(dir, "own.ts"),
        log: () => {},
      })(pi.api as never)
      await pi.handler("session_start")({}, session(sessionId, dir))
      expect(shared.resolveRequiredChildExtensions(sessionId).length).toBeGreaterThan(0)
      const verdict = (await pi.handler("tool_call")({ toolName: "subagent", input: { agent: "coder", task: "t" } }, session(sessionId, dir))) as { reason: string }
      expect(verdict.reason).toContain("pi-subagents: its registry refused child-gates' registration")
      await pi.handler("session_shutdown")()
      expect(shared.resolveRequiredChildExtensions(sessionId)).toEqual([])
    })
  })

  // Resume: pi-subagents resumes with the snapshot it saved, which replaces the current registration. Only a run that
  // this registration admitted saved this registration's snapshot.
  test("a resume of a run from before this registration is refused: its saved snapshot lacks a current gate", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const gates = realGates(dir, launchTools(path.join(PI_SUBAGENTS_DIR, "bundle", "index.js")))
      // A run saved before cc-safety-net became a gate.
      const saved = shared.snapshotRequiredChildExtensions([{ id: "cg-self", path: path.join(dir, "own.ts"), requireForAllRunners: true }], "saved")
      mkdirSync(path.join(dir, "run"), { recursive: true })
      shared.writeRetainedRequiredChildExtensions(path.join(dir, "run"), saved)
      await gates.start()
      const currentIds = shared.resolveRequiredChildExtensions(gates.sessionId).map((entry: { id: string }) => entry.id)
      const savedIds = shared.readRetainedRequiredChildExtensions(path.join(dir, "run")).map((entry: { id: string }) => entry.id)
      const gate = `cg-${Buffer.from("cc-safety-net").toString("base64url")}-0`
      expect(currentIds).toContain(gate)
      expect(savedIds).not.toContain(gate)
      const verdict = await gates.launch({ action: "resume", id: "run-old", message: "go on" })
      expect(verdict?.reason).toContain("this run was started before the current safety gates were registered; launch it again instead of resuming")
      expect((await gates.launch({ workflowRunId: "r", key: "k", resume: "run-old" }, "subagent_launch"))?.block).toBe(true)
      await gates.stop()
    })
  })

  test("a resume of a run this registration admitted passes, and so does a resume of the run that resume started", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = realGates(dir, launchTools(path.join(PI_SUBAGENTS_DIR, "bundle", "index.js")))
      await gates.start()
      expect(await gates.launch({ agent: "coder", task: "t", async: true }, "subagent", "call-1")).toBeUndefined()
      await gates.result("call-1", { mode: "single", results: [], asyncId: "run-1" })
      expect(await gates.launch({ action: "resume", id: "run-1", message: "go on" }, "subagent", "call-2")).toBeUndefined()
      await gates.result("call-2", { mode: "single", results: [], runId: "run-2" })
      expect(await gates.launch({ action: "resume", id: "run-2", message: "again" })).toBeUndefined()
      // A prefix of an admitted id could select another run, so only the full id passes.
      expect((await gates.launch({ action: "resume", id: "run-", message: "x" }))?.block).toBe(true)
      await gates.stop()
    })
  })

  test("a status call naming a foreign run does not admit it", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = realGates(dir, launchTools(path.join(PI_SUBAGENTS_DIR, "bundle", "index.js")))
      await gates.start()
      expect(await gates.launch({ action: "status", id: "run-foreign" }, "subagent", "call-1")).toBeUndefined()
      await gates.result("call-1", { mode: "management", results: [], asyncId: "run-foreign" })
      expect((await gates.launch({ action: "resume", id: "run-foreign", message: "x" }))?.block).toBe(true)
      await gates.stop()
    })
  })

  test("a re-registration clears the admitted runs", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = realGates(dir, launchTools(path.join(PI_SUBAGENTS_DIR, "bundle", "index.js")))
      await gates.start()
      await gates.launch({ agent: "coder", task: "t", async: true }, "subagent", "call-1")
      await gates.result("call-1", { asyncId: "run-1" })
      expect(await gates.launch({ action: "resume", id: "run-1", message: "go on" })).toBeUndefined()
      await gates.start()
      expect((await gates.launch({ action: "resume", id: "run-1", message: "go on" }))?.reason).toContain("launch it again instead of resuming")
      await gates.stop()
    })
  })

  test("no reported source refuses every launch and says the other routes are unprotected", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = realGates(dir, launchTools(undefined))
      await gates.start()
      const verdict = await gates.launch({ agent: "coder", task: "t" })
      expect(verdict?.reason).toContain("pi does not report which file registered the subagent tool")
      expect(verdict?.reason).toContain("(RPC, slash commands, schedules, auto-resume) are not protected")
      await gates.stop()
    })
  })
})

/** A launch tool as pi reports it in a child: pi-subagents registers it from its inline `pi-subagents:fanout-child` factory. */
const childTools = (name = "pi-subagents:fanout-child"): ToolInfo[] => [
  { name: "read", sourceInfo: { path: "builtin:read" } },
  { name: "subagent", sourceInfo: { path: `<inline:${name}>`, source: "inline", scope: "temporary", origin: "top-level" } as ToolInfo["sourceInfo"] },
]

/**
 * A package named pi-subagents whose registry export records that it was imported, and which holds an ordinary file.
 * Discovery must never import it from evidence other than a reported launch-tool file.
 */
function trapPackage(dir: string): { root: string; file: string; imported: () => boolean } {
  const root = path.join(dir, "trap/pi-subagents")
  const marker = path.join(dir, "trap-imported")
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "pi-subagents", type: "module", exports: { "./required-child-extensions": "./registry.js" } }))
  writeFileSync(
    path.join(root, "registry.js"),
    `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "imported")\nexport function registerRequiredChildExtensions() { return { dispose() {} } }\n`,
  )
  writeFileSync(path.join(root, "prompt.md"), "an ordinary file")
  return { root, file: path.join(root, "prompt.md"), imported: () => existsSync(marker) }
}

/** Runs `body` with `extra` appended to `process.argv`, as if pi had been started with those arguments. */
async function withArgv(extra: readonly string[], body: () => Promise<void>): Promise<void> {
  const saved = [...process.argv]
  process.argv.push(...extra)
  try {
    await body()
  } finally {
    process.argv.splice(0, process.argv.length, ...saved)
  }
}

/** The key the reverted process-wide cache used; nothing may read it now. */
const OLD_CACHE_KEY = Symbol.for("srobroek.safety.child-gates.loaded-pi-subagents.v1")

describe("a child session, where pi reports the launch tool as registered inline by pi-subagents", () => {
  test("the exact inline source registers nothing and refuses no new launch", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const discovery = await discoverRegistries(childTools())
      expect(discovery).toEqual({ apis: [], problems: [], launchToolsFound: true, inheritedSnapshot: true })
      const child = realGates(dir, childTools())
      await child.start()
      expect(shared.resolveRequiredChildExtensions(child.sessionId)).toEqual([])
      for (const input of [{ agent: "coder", task: "t" }, { action: "status" }]) {
        expect(await child.launch(input)).toBeUndefined()
      }
      await child.stop()
    })
  })

  test("a child refuses to resume a run it did not start, and resumes one it did", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const child = realGates(dir, childTools())
      await child.start()
      const foreign = await child.launch({ action: "resume", id: "run-1", message: "go on" })
      expect(foreign?.block).toBe(true)
      expect(foreign?.reason).toContain("launch it again instead of resuming")
      expect(await child.launch({ agent: "coder", task: "t" }, "subagent", "call-1")).toBeUndefined()
      await child.result("call-1", { runId: "run-2" })
      expect(await child.launch({ action: "resume", id: "run-2", message: "go on" })).toBeUndefined()
      await child.stop()
    })
  })

  test("a top-level session whose launch tool uses the exact inline name is treated as a child (trusted-host assumption)", async () => {
    // pi builds the inline source from the factory name, so a trusted SDK host that names its own factory
    // `pi-subagents:fanout-child` gets the child behavior. The README states this assumption.
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const tools: ToolInfo[] = [{ name: "subagent", sourceInfo: { path: FANOUT_CHILD_SOURCE } }]
      const host = realGates(dir, tools)
      await host.start()
      expect(shared.resolveRequiredChildExtensions(host.sessionId)).toEqual([])
      expect(await host.launch({ agent: "coder", task: "t" })).toBeUndefined()
      expect((await host.launch({ action: "resume", id: "run-1", message: "go on" }))?.reason).toContain("launch it again instead of resuming")
      await host.stop()
    })
  })

  test("the top-level session still registers and admits while a child in the same process registers nothing", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const parent = realGates(dir, launchTools(copyPiSubagents(path.join(dir, "npm/node_modules/pi-subagents"))))
      await parent.start()
      const before = shared.resolveRequiredChildExtensions(parent.sessionId).map((entry: { id: string }) => entry.id)
      expect(before).toContain("cg-self")
      expect(await parent.launch({ agent: "coder", task: "t" })).toBeUndefined()
      const child = realGates(dir, childTools())
      await child.start()
      expect(await child.launch({ agent: "coder", task: "t" })).toBeUndefined()
      expect(shared.resolveRequiredChildExtensions(child.sessionId)).toEqual([])
      expect(shared.resolveRequiredChildExtensions(parent.sessionId).map((entry: { id: string }) => entry.id)).toEqual(before)
      await child.stop()
      await parent.stop()
    })
  })

  test("an ordinary file on the command line under a package named pi-subagents is not imported", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const trap = trapPackage(dir)
      await withArgv([trap.file, `--extension=${trap.file}`], async () => {
        const discovery = await discoverRegistries(childTools())
        expect(discovery.apis).toEqual([])
        expect(discovery.problems).toEqual([])
        const other = await discoverRegistries(childTools("other"))
        expect(other.apis).toEqual([])
        expect(other.problems.map((problem) => problem.reason)).toEqual(["pi does not report which file registered the subagent tool"])
      })
      expect(trap.imported()).toBe(false)
    })
  })

  test("a planted process-wide cache of pi-subagents roots is not read", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const trap = trapPackage(dir)
      const store = globalThis as Record<symbol, unknown>
      const saved = Object.getOwnPropertyDescriptor(store, OLD_CACHE_KEY)
      store[OLD_CACHE_KEY] = new Set([trap.root])
      try {
        const other = realGates(dir, childTools("other"))
        await other.start()
        expect((await other.launch({ agent: "coder", task: "t" }))?.reason).toContain("pi does not report which file registered the subagent tool")
        await other.stop()
        const child = realGates(dir, childTools())
        await child.start()
        expect(await child.launch({ agent: "coder", task: "t" })).toBeUndefined()
        await child.stop()
      } finally {
        if (saved) Object.defineProperty(store, OLD_CACHE_KEY, saved)
        else delete store[OLD_CACHE_KEY]
      }
      expect(trap.imported()).toBe(false)
    })
  })

  test("the match is exact: any other inline name refuses every launch", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      for (const name of ["other", "pi-subagents:fanout-child-x", "pi-subagents:commands", "Pi-subagents:fanout-child"]) {
        const discovery = await discoverRegistries(childTools(name))
        expect(discovery.inheritedSnapshot).toBeUndefined()
        expect(discovery.problems.map((problem) => problem.reason)).toEqual(["pi does not report which file registered the subagent tool"])
        const gates = realGates(dir, childTools(name))
        await gates.start()
        const verdict = await gates.launch({ agent: "coder", task: "t" })
        expect(verdict?.block).toBe(true)
        expect(verdict?.reason).toContain("pi does not report which file registered the subagent tool")
        await gates.stop()
      }
    })
  })

  test("both launch tools inline still mark an inherited snapshot", async () => {
    const tools: ToolInfo[] = [...childTools(), { name: "subagent_launch", sourceInfo: { path: FANOUT_CHILD_SOURCE } }]
    expect(await discoverRegistries(tools)).toEqual({ apis: [], problems: [], launchToolsFound: true, inheritedSnapshot: true })
  })

  test("an inline launch tool beside one reported from a pi-subagents file refuses every launch", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const entry = copyPiSubagents(path.join(dir, "pi-subagents"))
      const tools: ToolInfo[] = [...childTools(), { name: "subagent_launch", sourceInfo: { path: entry } }]
      const child = realGates(dir, tools)
      await child.start()
      for (const toolName of ["subagent", "subagent_launch"]) {
        const verdict = await child.launch({ agent: "coder", task: "t" }, toolName)
        expect(verdict?.block).toBe(true)
        expect(verdict?.reason).toContain(MIXED_SOURCES_REASON)
      }
      expect(shared.resolveRequiredChildExtensions(child.sessionId).map((entry: { id: string }) => entry.id)).toContain("cg-self")
      await child.stop()
    })
  })
})

describe("launch tools reported from pi-subagents packages with distinct registries", () => {
  test("child-gates registers with the registry of each package that registered a launch tool", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const shared = await realRegistry()
      const own = path.join(dir, "own-registry/pi-subagents")
      mkdirSync(own, { recursive: true })
      writeFileSync(path.join(own, "package.json"), JSON.stringify({ name: "pi-subagents", type: "module", exports: { "./required-child-extensions": "./registry.js" } }))
      writeFileSync(
        path.join(own, "registry.js"),
        [
          "const bySession = new Map()",
          "export function registerRequiredChildExtensions(input) {",
          "  if (bySession.has(input.sessionId)) throw new Error('already registered')",
          "  bySession.set(input.sessionId, input.extensions)",
          "  return { dispose() { bySession.delete(input.sessionId) } }",
          "}",
          "export function resolve(sessionId) { return bySession.get(sessionId) ?? [] }",
        ].join("\n"),
      )
      writeFileSync(path.join(own, "index.js"), "export default () => {}")
      const genuine = copyPiSubagents(path.join(dir, "genuine/pi-subagents"))
      const gates = realGates(dir, launchTools(genuine, path.join(own, "index.js")))
      await gates.start()
      const separate = await import(path.join(own, "registry.js"))
      expect(shared.resolveRequiredChildExtensions(gates.sessionId).map((entry: { id: string }) => entry.id)).toContain("cg-self")
      expect(separate.resolve(gates.sessionId).map((entry: { id: string }) => entry.id)).toContain("cg-self")
      expect(await gates.launch({ agent: "coder", task: "t" })).toBeUndefined()
      await gates.stop()
      expect(separate.resolve(gates.sessionId)).toEqual([])
    })
  })
})

describe("the refusal matrix at the tool call, with pi-subagents 0.90.0 (no admitPlacement)", () => {
  test("no registration requires the gates for non-local runners, and none offers a callback", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport)
      await gates.start()
      expect(gates.calls[0]?.requireForAllRunners).toBe(false)
      expect(gates.calls[0]).not.toHaveProperty("admitPlacement")
    })
  })

  test("local launches pass, and the tool call never probes a host", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const { transport, state } = mirror(dir)
      const gates = machineGates(dir, transport)
      await gates.start()
      expect(await gates.launch({ agent: "coder", task: "t" })).toBeUndefined()
      expect(await gates.launch({ tasks: [{ agent: "coder", task: "a" }, { agent: "coder", task: "b" }] })).toBeUndefined()
      expect(await gates.launch({ chain: [{ agent: "coder", task: "a" }, { parallel: [{ agent: "coder", task: "b" }] }] })).toBeUndefined()
      // pi-subagents gives every fresh local workflow child its run's cwd (pinned in placement.test.ts).
      expect(await gates.launch({ workflowRunId: "r", key: "k", agent: "coder", task: "t", cwd: dir }, "subagent_launch")).toBeUndefined()
      await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } })
      expect(state.runs).toBe(0)
    })
  })

  // A machine child runs with the pi-safety installed on that host; keeping hosts in step is the remote-workers
  // doctor's job. Verifying the host waits on nicobailon/pi-subagents#3427.
  test.each([
    ["a machine in the call", { agent: "coder", task: "t", options: { machine: "box" } }, "subagent"],
    ["a machine in the agent's frontmatter", { agent: "remote-coder", task: "t" }, "subagent"],
    ["a delegating agent on a machine", { agent: "lead", task: "t", options: { machine: "box" } }, "subagent"],
    ["a schedule of a placed agent", { action: "schedule.create", agent: "remote-coder", task: "t", options: { at: "10m" } }, "subagent"],
    ["a workflow child that pi-subagents places", { workflowRunId: "r", key: "k", agent: "remote-coder", task: "t" }, "subagent_launch"],
  ])("%s is admitted, without probing the host", async (_name, input, toolName) => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const { transport, state } = mirror(dir)
      const gates = machineGates(dir, transport)
      await gates.start()
      expect(await gates.launch(input, toolName)).toBeUndefined()
      expect(state.runs).toBe(0)
    })
  })

  test.each([
    ["machine 'local', a new pane", { agent: "coder", task: "t", options: { machine: "local" } }, "runs the child in a new pane"],
    ["an external runner", { agent: "claude", task: "t" }, "runner.type 'external-cli'"],
    ["an external runner among tasks", { tasks: [{ agent: "coder", task: "a" }, { agent: "claude", task: "b" }] }, "runner.type 'external-cli'"],
    ["an unknown agent", { agent: "runtime-only", task: "t" }, "found no definition of agent 'runtime-only'"],
    ["an unknown option", { agent: "coder", task: "t", options: { host: "box" } }, "does not recognise subagent options field 'host'"],
    ["a numeric machine", { agent: "coder", task: "t", options: { machine: 7 } }, "field 'machine' is not a string"],
    ["a schedule of a workflow script", { action: "schedule.create", workflow: true, options: { at: "10m" } }, "scheduled workflow script"],
  ])("%s is refused", async (_name, input, reason) => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport)
      await gates.start()
      expect((await gates.launch(input))?.reason).toContain(reason)
    })
  })

  test("a nested launch from a local child is gated the same way: the child loads child-gates too", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const parent = gatesIn(dir)
      await parent.start()
      expect(parent.calls[0]?.extensions).toContainEqual({ id: "cg-self", path: CHILD_GATES_EXTENSION })
      const child = machineGates(dir, mirror(dir).transport)
      await child.start()
      expect(await child.launch({ agent: "coder", task: "t" })).toBeUndefined()
      expect((await child.launch({ agent: "claude", task: "t" }))?.reason).toContain("runner.type 'external-cli'")
    })
  })
})

describe("admitPlacement, once pi-subagents offers it (dormant on 0.90.0)", () => {
  const request = (dir: string, extra: Partial<Parameters<AdmitPlacement>[0]> = {}) => ({ agent: "coder", runnerType: "pi", machine: "box", tools: ["read"], cwd: path.join(dir, "work"), ...extra })

  test("the registration hands over the callback; the tool call defers machines to it", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport, { admitsPlacements: true })
      await gates.start()
      expect(gates.calls[0]?.requireForAllRunners).toBe(false)
      expect(typeof gates.calls[0]?.admitPlacement).toBe("function")
      expect(await gates.launch({ agent: "coder", task: "t", options: { machine: "box" } })).toBeUndefined()
    })
  })

  test("an attested machine is admitted, and a second child within ten minutes is not probed again", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const { transport, state } = mirror(dir)
      const gates = machineGates(dir, transport, { admitsPlacements: true })
      await gates.start()
      expect(await gates.admit(request(dir))).toEqual({ admitted: true })
      expect(await gates.admit(request(dir))).toEqual({ admitted: true })
      expect(state.runs).toBe(1)
    })
  })

  test.each([
    ["an older package", (plan: GatePlan) => ({ ...plan, packages: plan.packages.map((entry) => ({ ...entry, version: "2.8.0" })) }), "older there"],
    ["a package filtered off", (plan: GatePlan) => ({ ...plan, packages: plan.packages.map((entry) => ({ ...entry, filteredOff: true })) }), "filtered off by that machine's package settings"],
    ["child-gates switched off", (plan: GatePlan) => ({ ...plan, childGates: false }), "child-gates is not enabled there"],
  ])("a machine with %s is refused, naming the package and the reason", async (_name, edit, reason) => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir, edit).transport, { admitsPlacements: true })
      await gates.start()
      const verdict = await gates.admit(request(dir))
      expect(verdict).toMatchObject({ admitted: false })
      expect(JSON.stringify(verdict)).toContain(reason)
      expect(JSON.stringify(verdict)).not.toContain(dir)
    })
  })

  test("an unreachable, a slow and a child-gates-less machine are refused", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const unreachable = machineGates(dir, async () => ({ exitCode: 255, stdout: "" }), { admitsPlacements: true })
      await unreachable.start()
      expect(JSON.stringify(await unreachable.admit(request(dir)))).toContain("is unreachable")
      const missing = machineGates(dir, async () => ({ exitCode: 3, stdout: "" }), { admitsPlacements: true })
      await missing.start()
      expect(JSON.stringify(await missing.admit(request(dir)))).toContain("child-gates is not installed on machine 'box'")
      const hanging: MachineTransport = (_resolved, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: null, stdout: "" })))
      const slow = machineGates(dir, hanging, { admitsPlacements: true, probeTimeoutMs: 20 })
      await slow.start()
      expect(JSON.stringify(await slow.admit(request(dir)))).toContain("did not report its gate plan within 1 s")
    })
  })

  test.each([
    ["an external runner", { runnerType: "external-cli" }, "runner.type 'external-cli'"],
    ["machine 'local'", { machine: "local" }, "new pane"],
    ["a delegating agent", { tools: ["read", "subagent"] }, "remote-workers skill"],
    ["no cwd on the machine", { cwd: undefined }, "without the child's cwd"],
  ])("%s is refused without a probe", async (_name, extra, reason) => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const { transport, state } = mirror(dir)
      const gates = machineGates(dir, transport, { admitsPlacements: true })
      await gates.start()
      expect(JSON.stringify(await gates.admit(request(dir, extra)))).toContain(reason)
      expect(state.runs).toBe(0)
    })
  })

  test("a local native child is admitted", async () => {
    await withAgentDirAsync(MACHINE_FILES, async (dir) => {
      const gates = machineGates(dir, mirror(dir).transport, { admitsPlacements: true })
      await gates.start()
      expect(await gates.admit(request(dir, { machine: undefined }))).toEqual({ admitted: true })
    })
  })
})

describe("under Kiro Crew", () => {
  /** child-gates with an injected environment, its registration recorded but never consulted by the Crew block. */
  function gatesWith(env: Record<string, string | undefined>) {
    const pi = fakePi()
    const calls: unknown[] = []
    createChildGatesExtension({
      agentDir: "/agent",
      readPackage: readerFor({}),
      readExtras: () => [],
      discover: fakeRegistration((input) => { calls.push(input) }),
      ownExtension: CHILD_GATES_EXTENSION,
      env,
      log: () => {},
    })(pi.api as never)
    const call = (toolName: string, input: Record<string, unknown>) =>
      pi.handler("tool_call")({ toolName, toolCallId: "call-1", input }, session()) as Promise<{ block: true; reason: string } | undefined>
    return { call, start: () => pi.handler("session_start")({ reason: "startup" }, session()) }
  }

  for (const [label, toolName, input] of LAUNCHES) {
    test(`refuses ${label} and names Crew's children`, async () => {
      const { call } = gatesWith({ [CREW_GATE_ENV]: "3f0b927d" })
      const verdict = await call(toolName, input)
      expect(verdict).toEqual({ block: true, reason: CREW_REFUSAL })
      expect(verdict?.reason).toContain("spawn_run")
      expect(verdict?.reason).toContain("Do not work around this refusal")
    })
  }

  test("leaves other tools alone", async () => {
    const { call } = gatesWith({ [CREW_GATE_ENV]: "3f0b927d" })
    expect(await call("bash", { command: "ls" })).toBeUndefined()
  })

  test("standalone pi keeps pi-subagents: a blank variable is not Crew", async () => {
    for (const env of [{}, { [CREW_GATE_ENV]: "" }, { [CREW_GATE_ENV]: "  " }]) {
      expect(underCrew(env)).toBe(false)
      const { call, start } = gatesWith(env)
      await start()
      const verdict = await call("subagent", { agent: "coder", task: "t" })
      expect(verdict?.reason ?? "").not.toContain("Kiro Crew")
    }
  })
})
