import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"

import {
  CATALOG_URL,
  EXTENSIONS,
  ensureGitignore,
  FORMULAS,
  GITIGNORE_ENTRY,
  installFormulas,
  output,
  PHASE_TIMEOUT_MS,
  parseSpecifyMajorMinor,
  run,
  runSetup,
  STOPPED,
  setPluginRootForTests,
  setSpawnForTests,
  specifyVersionOk,
} from "./setup.ts"
import { executeSetup } from "./tools.ts"

// Real child processes; 30 s leaves headroom for a loaded machine (AGENTS.md, Testing).
setDefaultTimeout(30_000)

type Metadata = { ok: boolean; phases?: { phase: string; status: string }[] }
/** The `speckit_setup` execute as the plugin registers it, in session directory `cwd`. */
const registeredExecute = () => async (_id: string, params: Record<string, unknown>, cwd: string) =>
  (await executeSetup(params, cwd)).metadata as Metadata

const SAFE_TMPDIR = realpathSync(tmpdir())

test("attempts the core and community extension ids without bypassing catalog trust", () => {
  expect(EXTENSIONS).toEqual([
    "agent-context",
    "bugfix",
    "cleanup",
    "critique",
    "fix-findings",
    "iterate",
    "qa",
    "refine",
    "retro",
    "security-review",
    "status-report",
    "tinyspec",
  ])
})

test("a failed phase reports both streams, since specify puts its error on stdout", () => {
  expect(
    output({ exitCode: 1, stderr: "Warning: Using non-default extension catalog.", stdout: "Validation Error: bad script" }),
  ).toBe("Warning: Using non-default extension catalog.\nValidation Error: bad script")
  expect(output({ exitCode: 3, stderr: "", stdout: "" })).toBe("exit 3")
})

describe("specifyVersionOk", () => {
  test("accepts 1.4.0 and later, as the manifest and README require", () => {
    expect(specifyVersionOk("specify-cli 1.4.0")).toBe(true)
    expect(specifyVersionOk("1.4.2")).toBe(true)
    expect(specifyVersionOk("2.0.0")).toBe(true)
    expect(specifyVersionOk("specify-cli 1.3.0")).toBe(false)
    expect(specifyVersionOk("1.3.9")).toBe(false)
    expect(specifyVersionOk("0.12.0")).toBe(false)
    expect(parseSpecifyMajorMinor("nope")).toBeNull()
  })
})

describe("ensureGitignore + formulas", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(SAFE_TMPDIR, "sk-"))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test("appends once", () => {
    ensureGitignore(dir)
    ensureGitignore(dir)
    expect(
      readFileSync(join(dir, ".gitignore"), "utf8")
        .split("\n")
        .filter((line) => line === GITIGNORE_ENTRY),
    ).toHaveLength(1)
  })

  test("copies formulas from plugin root", () => {
    const src = join(dir, "src-formulas")
    mkdirSync(src)
    for (const name of FORMULAS) {
      writeFileSync(join(src, `${name}.formula.toml`), "formula = true\n")
    }
    installFormulas(dir, src)
    for (const name of FORMULAS) {
      expect(readFileSync(join(dir, ".beads/formulas", `${name}.formula.toml`), "utf8")).toBe("formula = true\n")
    }
  })
})

describe("installFormulas and symlinks", () => {
  let dir: string
  let src: string

  beforeEach(() => {
    dir = mkdtempSync(join(SAFE_TMPDIR, "sk-"))
    src = join(dir, "src-formulas")
    mkdirSync(src)
    for (const name of FORMULAS) writeFileSync(join(src, `${name}.formula.toml`), "formula = true\n")
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test("installs into a repo reached through a symlinked ancestor", () => {
    const real = join(dir, "real")
    mkdirSync(join(real, "repo"), { recursive: true })
    symlinkSync(real, join(dir, "link"))
    expect(installFormulas(join(dir, "link", "repo"), src)).toHaveLength(FORMULAS.length)
    expect(existsSync(join(real, "repo", ".beads", "formulas", `${FORMULAS[0]}.formula.toml`))).toBe(true)
  })

  test("installs from a formulas directory reached through a symlinked ancestor", () => {
    const repo = join(dir, "repo")
    mkdirSync(repo)
    symlinkSync(dir, join(dir, "link"))
    expect(installFormulas(repo, join(dir, "link", "src-formulas"))).toHaveLength(FORMULAS.length)
  })

  test.each([[".beads"], [join(".beads", "formulas")]])("refuses a repo %s that is a symlink", (rel) => {
    const repo = join(dir, "repo")
    const outside = join(dir, "outside")
    mkdirSync(join(repo, ".beads"), { recursive: true })
    mkdirSync(outside)
    rmSync(join(repo, rel), { recursive: true, force: true })
    symlinkSync(outside, join(repo, rel))
    expect(() => installFormulas(repo, src)).toThrow("unsafe symlink")
    expect(existsSync(join(outside, `${FORMULAS[0]}.formula.toml`))).toBe(false)
  })

  test("stops at the first refusal in formula order, whatever kind the later destinations are", () => {
    const repo = join(dir, "repo")
    const formulas = join(repo, ".beads", "formulas")
    mkdirSync(formulas, { recursive: true })
    const [first, second] = FORMULAS.map((name) => join(formulas, `${name}.formula.toml`))
    const refusal = (): string => {
      try {
        installFormulas(repo, src)
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
      return "no refusal"
    }
    const target = join(dir, "elsewhere.toml")
    writeFileSync(target, "formula = true\n")
    // A symlink first and a directory second: only the symlink is named, as a symlink.
    symlinkSync(target, first as string)
    mkdirSync(second as string)
    expect(refusal()).toBe(`unsafe symlink: ${first}`)
    // A directory first and a symlink second: the directory is named as a divergent destination.
    rmSync(first as string)
    rmSync(second as string, { recursive: true })
    mkdirSync(first as string)
    symlinkSync(target, second as string)
    expect(refusal()).toBe(`refusing divergent formula destination: ${first}`)
    // A divergent file first and a symlink second: the divergent file is the refusal.
    rmSync(first as string, { recursive: true })
    writeFileSync(first as string, "edited\n")
    expect(refusal()).toBe(`refusing divergent formula destination: ${first}`)
    expect(readFileSync(first as string, "utf8")).toBe("edited\n")
  })

  test.skipIf(process.getuid?.() === 0)("an unsearchable formulas directory throws a readable message, not the raw error", () => {
    const repo = join(dir, "repo")
    const formulas = join(repo, ".beads", "formulas")
    mkdirSync(formulas, { recursive: true })
    chmodSync(formulas, 0)
    try {
      let message = "no refusal"
      try {
        installFormulas(repo, src)
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message).toBe(`cannot read formula destination (EACCES): ${join(formulas, `${FORMULAS[0]}.formula.toml`)}`)
    } finally {
      chmodSync(formulas, 0o755) // check-test-executables: directory permission, not a script
    }
  })

  test("a symlinked destination is named before a missing source", () => {
    const repo = join(dir, "repo")
    const formulas = join(repo, ".beads", "formulas")
    mkdirSync(formulas, { recursive: true })
    const name = `${FORMULAS[0]}.formula.toml`
    writeFileSync(join(dir, "elsewhere.toml"), "formula = true\n")
    symlinkSync(join(dir, "elsewhere.toml"), join(formulas, name))
    rmSync(join(src, name))
    let message = "no refusal"
    try {
      installFormulas(repo, src)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toBe(`unsafe symlink: ${join(formulas, name)}`)
  })

  test.skipIf(process.getuid?.() === 0)("a shipped directory that cannot be searched is refused before a symlinked destination", () => {
    const repo = join(dir, "repo")
    const formulas = join(repo, ".beads", "formulas")
    mkdirSync(formulas, { recursive: true })
    const name = `${FORMULAS[0]}.formula.toml`
    writeFileSync(join(dir, "elsewhere.toml"), "formula = true\n")
    symlinkSync(join(dir, "elsewhere.toml"), join(formulas, name))
    chmodSync(src, 0)
    try {
      expect(() => installFormulas(repo, src)).toThrow(`required formula missing or unsafe: ${join(src, name)} (EACCES)`)
    } finally {
      chmodSync(src, 0o755) // check-test-executables: directory permission, not a script
    }
  })

  test("a .beads that is a regular file is refused with a message, not ENOTDIR", () => {
    const repo = join(dir, "repo")
    mkdirSync(repo)
    writeFileSync(join(repo, ".beads"), "x\n")
    expect(() => installFormulas(repo, src)).toThrow(`formula destination is not a directory: ${join(repo, ".beads", "formulas")}`)
  })

  test("refuses a formula source that is a symlink", () => {
    const repo = join(dir, "repo")
    mkdirSync(repo)
    const target = join(dir, "elsewhere.toml")
    writeFileSync(target, "formula = true\n")
    rmSync(join(src, `${FORMULAS[0]}.formula.toml`))
    symlinkSync(target, join(src, `${FORMULAS[0]}.formula.toml`))
    expect(() => installFormulas(repo, src)).toThrow("unsafe symlink")
  })
})

describe("runSetup skipSpecify", () => {
  let dir: string
  let plugin: string

  beforeEach(() => {
    dir = mkdtempSync(join(SAFE_TMPDIR, "sks-"))
    plugin = mkdtempSync(join(SAFE_TMPDIR, "skp-"))
    mkdirSync(join(plugin, "formulas"))
    for (const name of FORMULAS) {
      writeFileSync(join(plugin, "formulas", `${name}.formula.toml`), "# test\n")
    }
    setPluginRootForTests(plugin)
    setSpawnForTests((argv) => {
      if (argv[0] === "bd" && argv.at(-1) === "where") return { exitCode: 0, stdout: dir, stderr: "" }
      if (argv[0] === "specify") return { exitCode: 1, stdout: "", stderr: "" }
      return { exitCode: 0, stdout: "", stderr: "" }
    })
  })
  afterEach(() => {
    setSpawnForTests(null)
    setPluginRootForTests(null)
    rmSync(dir, { recursive: true, force: true })
    rmSync(plugin, { recursive: true, force: true })
  })

  test("copies formulas and gitignore without specify", async () => {
    const out = await runSetup({ workspace: dir, skipSpecify: true }, "/unused")
    expect(out.ok).toBe(true)
    expect(existsSync(join(dir, ".beads/formulas/mol-speckit-bugfix.formula.toml"))).toBe(true)
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(GITIGNORE_ENTRY)
  })

  test("reports missing specify when not skipped", async () => {
    setSpawnForTests(() => ({ exitCode: 1, stdout: "", stderr: "" }))
    const out = await runSetup({ workspace: dir, skipSpecify: false }, "/unused")
    expect(out.ok).toBe(false)
    expect(out.text).toContain("specify not on PATH or does not run")
  })

  test("reports a PATH shim that resolves but cannot run as missing", async () => {
    // A mise shim for an uninstalled tool: `which` finds it, every invocation fails.
    // A child bun, because Bun resolves PATH at startup.
    const bin = mkdtempSync(join(SAFE_TMPDIR, "skb-"))
    try {
      writeExecutable(join(bin, "specify"), "#!/bin/sh\necho 'mise ERROR specify is not installed' >&2\nexit 127\n")
      const script = `import { runSetup } from ${JSON.stringify(join(import.meta.dir, "setup.ts"))};\nconst out = await runSetup({ workspace: ${JSON.stringify(dir)}, skipSpecify: false }, "/unused");\nconsole.log(JSON.stringify(out));`
      const proc = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      const out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
      expect(stderr).toBe("")
      expect(out.ok).toBe(false)
      expect(out.text).toContain("specify not on PATH or does not run")
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  test("marks required-operation failures as tool errors", async () => {
    const out = await registeredExecute()("test", { workspace: dir, skipSpecify: false }, "/unused")
    expect(out.ok).toBe(false)
    expect(out.phases?.at(-1)).toMatchObject({ phase: "specify", status: "failed" })
  })

  test("defaults the workspace to the caller's cwd and resolves a relative one against it", async () => {
    const probes: string[][] = []
    setSpawnForTests((argv) => {
      if (argv[0] === "bd" && argv.at(-1) === "where") probes.push(argv)
      return { exitCode: 0, stdout: "", stderr: "" }
    })
    expect((await registeredExecute()("test", { skipSpecify: true }, dir)).ok).toBe(true)
    expect(existsSync(join(dir, ".beads/formulas/mol-speckit-bugfix.formula.toml"))).toBe(true)
    mkdirSync(join(dir, "sub"))
    expect((await runSetup({ workspace: "sub", skipSpecify: true }, dir)).ok).toBe(true)
    expect(existsSync(join(dir, "sub", ".beads/formulas/mol-speckit-bugfix.formula.toml"))).toBe(true)
    // `-C` pins the probe to the workspace: a bare `bd where` can find a store elsewhere and skip `bd init`.
    expect(probes).toEqual([
      ["bd", "-C", dir, "where"],
      ["bd", "-C", join(dir, "sub"), "where"],
    ])
  })
})

describe("runSetup specify phases", () => {
  let dir: string
  let plugin: string
  let calls: { argv: string[]; timeout: number }[]
  let onCall: (argv: string[]) => void
  const envCatalog = process.env.SPECKIT_CATALOG_URL

  const specifyCalls = () =>
    calls
      .map((call) => call.argv)
      .filter((argv) => argv[0] === "specify")
      .map((argv) => argv.slice(1).join(" "))

  beforeEach(() => {
    dir = mkdtempSync(join(SAFE_TMPDIR, "skx-"))
    plugin = mkdtempSync(join(SAFE_TMPDIR, "skq-"))
    mkdirSync(join(plugin, "formulas"))
    for (const name of FORMULAS) writeFileSync(join(plugin, "formulas", `${name}.formula.toml`), "# test\n")
    mkdirSync(join(dir, ".specify", "extensions"), { recursive: true })
    // The host may set this override; each test opts in to it explicitly.
    delete process.env.SPECKIT_CATALOG_URL
    setPluginRootForTests(plugin)
    calls = []
    onCall = () => {}
    setSpawnForTests((argv, opts) => {
      calls.push({ argv, timeout: opts.timeout })
      onCall(argv)
      return { exitCode: 0, stdout: argv[1] === "--version" ? "specify 1.4.0" : "", stderr: "" }
    })
  })
  afterEach(() => {
    setSystemTime()
    if (envCatalog === undefined) delete process.env.SPECKIT_CATALOG_URL
    else process.env.SPECKIT_CATALOG_URL = envCatalog
    setSpawnForTests(null)
    setPluginRootForTests(null)
    rmSync(dir, { recursive: true, force: true })
    rmSync(plugin, { recursive: true, force: true })
  })

  test("scaffolds with the requested integration and skips the agent CLI check", async () => {
    rmSync(join(dir, ".specify"), { recursive: true })
    await runSetup({ workspace: dir }, "/unused")
    expect(specifyCalls()).toContain("init --here --force --integration codex --script sh --ignore-agent-tools")
    calls = []
    rmSync(join(dir, ".specify"), { recursive: true, force: true })
    await runSetup({ workspace: dir, integration: "claude" }, "/unused")
    expect(specifyCalls()).toContain("init --here --force --integration claude --script sh --ignore-agent-tools")
  })

  test("never registers the community catalog as an install source unless opted in", async () => {
    const out = await runSetup({ workspace: dir }, "/unused")
    expect(out.ok).toBe(true)
    expect(calls.some(({ argv }) => argv.includes("--install-allowed"))).toBe(false)
    expect(specifyCalls().some((call) => call.startsWith("extension catalog"))).toBe(false)
    expect(out.phases.find((row) => row.phase === "catalog community")?.status).toBe("skipped")
  })

  test("registers the opted-in catalog once and skips it when already registered", async () => {
    await runSetup({ workspace: dir, installAllowed: true }, "/unused")
    expect(specifyCalls()).toContain(`extension catalog add --name community --install-allowed ${CATALOG_URL}`)
    writeFileSync(
      join(dir, ".specify", "extension-catalogs.yml"),
      `catalogs:\n- name: community\n  url: ${CATALOG_URL}\n  priority: 10\n  install_allowed: true\n  description: ''\n`,
    )
    calls = []
    const rerun = await runSetup({ workspace: dir, installAllowed: true }, "/unused")
    expect(rerun.ok).toBe(true)
    expect(specifyCalls().some((call) => call.startsWith("extension catalog"))).toBe(false)
  })

  test("refuses to change a community catalog entry with other settings", async () => {
    writeFileSync(
      join(dir, ".specify", "extension-catalogs.yml"),
      `catalogs:\n- name: community\n  url: ${CATALOG_URL}\n  install_allowed: false\n`,
    )
    const out = await runSetup({ workspace: dir, installAllowed: true }, "/unused")
    expect(out.ok).toBe(false)
    expect(out.phases.at(-1)).toMatchObject({ phase: "catalog community", status: "failed" })
    expect(specifyCalls().some((call) => call.startsWith("extension"))).toBe(false)
  })

  test("defers to a SPECKIT_CATALOG_URL override instead of registering a catalog", async () => {
    process.env.SPECKIT_CATALOG_URL = CATALOG_URL
    setSpawnForTests((argv, opts) => {
      calls.push({ argv, timeout: opts.timeout })
      if (argv[2] === "add" && argv[3] === "qa")
        return { exitCode: 1, stdout: "", stderr: "Error: Extension 'qa' not found in catalog" }
      return { exitCode: 0, stdout: argv[1] === "--version" ? "specify 1.4.0" : "", stderr: "" }
    })
    const out = await runSetup({ workspace: dir, installAllowed: true }, "/unused")
    expect(specifyCalls().some((call) => call.startsWith("extension catalog"))).toBe(false)
    expect(out.phases.find((row) => row.phase === "catalog community")).toMatchObject({
      status: "skipped",
      detail: expect.stringContaining("SPECKIT_CATALOG_URL"),
    })
    expect(out.ok).toBe(true)
    expect(out.phases.find((row) => row.phase === "extension qa")).toMatchObject({
      phase: "extension qa",
      status: "skipped",
      detail: "not installed: Error: Extension 'qa' not found in catalog",
    })
    expect(specifyCalls()).toContain("extension add tinyspec")
    expect(out.phases.at(-1)?.phase).toBe("gitignore")
  })

  test("default discovery-only extension failures do not prevent beads init or formulas, and reruns retry them", async () => {
    setSpawnForTests((argv, opts) => {
      calls.push({ argv, timeout: opts.timeout })
      if (argv[0] === "bd" && argv.at(-1) === "where") return { exitCode: 1, stdout: "", stderr: "no workspace" }
      if (argv[0] === "specify" && argv[2] === "add" && argv[3] !== "agent-context")
        return { exitCode: 1, stdout: `${argv[3]} is discovery-only`, stderr: "catalog warning" }
      return { exitCode: 0, stdout: argv[1] === "--version" ? "specify 1.4.0" : "", stderr: "" }
    })
    const out = await runSetup({}, dir)
    expect(out.ok).toBe(true)
    expect(
      out.phases.filter((row) => row.phase.startsWith("extension ") && row.detail.startsWith("not installed:")),
    ).toHaveLength(11)
    expect(out.phases.find((row) => row.phase === "extension bugfix")).toMatchObject({
      status: "skipped",
      detail: expect.stringContaining("catalog warning\nbugfix is discovery-only"),
    })
    expect(calls.some(({ argv }) => argv.join(" ") === "bd init --skip-hooks")).toBe(true)
    for (const name of FORMULAS) expect(existsSync(join(dir, ".beads", "formulas", `${name}.formula.toml`))).toBe(true)
    writeFileSync(join(dir, ".specify", "extensions", ".registry"), JSON.stringify({ extensions: { "agent-context": {} } }))
    calls = []
    const rerun = await runSetup({}, dir)
    expect(rerun.ok).toBe(true)
    expect(specifyCalls()).not.toContain("extension add agent-context")
    expect(specifyCalls()).toContain("extension add bugfix")
    expect(rerun.phases.find((row) => row.phase === "formulas")?.detail).toBe(
      "every formula already present; beads-feature is not installed; run the beads plugin's beads_formulas tool to split user stories into features",
    )
    writeFileSync(join(dir, ".beads", "formulas", "beads-feature.formula.toml"), 'formula = "beads-feature"\n')
    const installed = await runSetup({}, dir)
    expect(installed.phases.find((row) => row.phase === "formulas")?.detail).toBe("every formula already present")
  })

  test("installs status-report by its catalog id like every other extension", async () => {
    const out = await runSetup({ workspace: dir }, "/unused")
    expect(out.ok).toBe(true)
    expect(specifyCalls()).toContain("extension add status-report")
    expect(calls.some(({ argv }) => argv.includes("--from"))).toBe(false)
  })

  test("skips extensions specify already records as installed", async () => {
    writeFileSync(
      join(dir, ".specify", "extensions", ".registry"),
      JSON.stringify({ schema_version: "1.0", extensions: { "agent-context": {}, bugfix: {}, "status-report": {} } }),
    )
    const out = await runSetup({ workspace: dir }, "/unused")
    expect(out.ok).toBe(true)
    const adds = specifyCalls().filter((call) => call.startsWith("extension add"))
    expect(adds.map((call) => call.split(" ")[2])).toEqual(
      EXTENSIONS.filter((ext) => !["agent-context", "bugfix", "status-report"].includes(ext)),
    )
    expect(out.phases.filter((row) => row.status === "skipped").map((row) => row.phase)).toContain(
      "extension status-report",
    )
  })

  test("gives every phase its own timeout", async () => {
    rmSync(join(dir, ".specify"), { recursive: true })
    onCall = (argv) => {
      // A slow phase: each call takes most of a phase budget.
      if (argv[0] === "specify" && argv[1] !== "--version")
        setSystemTime(new Date(Date.now() + PHASE_TIMEOUT_MS - 1_000))
    }
    const out = await runSetup({ workspace: dir }, "/unused")
    expect(out.ok).toBe(true)
    expect(calls.filter(({ argv }) => argv[0] === "specify" && argv[1] !== "--version").length).toBeGreaterThan(10)
    for (const { argv, timeout } of calls)
      if (argv[1] !== "--version") expect(timeout).toBeGreaterThan(PHASE_TIMEOUT_MS - 1_000)
  })
})

describe("a stop through the tool call's signal", () => {
  test("kills the running command and reports it stopped", async () => {
    setSpawnForTests(null)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    const started = Date.now()
    const result = await run(["sleep", "30"], undefined, Date.now() + 60_000, controller.signal)
    expect(result.exitCode).toBe(130)
    expect(result.stderr).toContain(STOPPED)
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  test("an aborted signal starts nothing and the setup fails as stopped", async () => {
    const spawned: string[][] = []
    setSpawnForTests((argv) => {
      spawned.push(argv)
      return { exitCode: 0, stdout: "", stderr: "" }
    })
    const controller = new AbortController()
    controller.abort()
    try {
      const out = await runSetup({ workspace: SAFE_TMPDIR }, "/unused", controller.signal)
      expect(out.ok).toBe(false)
      expect(out.text).toContain(STOPPED)
      expect(spawned).toEqual([])
    } finally {
      setSpawnForTests(null)
    }
  })
})
