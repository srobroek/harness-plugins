import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { SupervisedRun } from "@srobroek/opencode-lib/subprocess"
import { NPX_RUNNER, SCAN_TOOL } from "../shared/impeccable.ts"
import { IMPECCABLE_INSTALL, registerDesign, scanConsent } from "./design.ts"
import { hostBrowserMode, PLAYWRIGHT_MCP_VERSION, PLAYWRIGHT_SERVER, playwrightMcp } from "./playwright.ts"

type Tool = Parameters<ExtensionAPI["registerTool"]>[0]
type Execute = NonNullable<Tool["execute"]>

const clean: SupervisedRun = { kind: "exited", exitCode: 0, signalCode: null, stdout: "[]", stderr: "" }

function load(which: (bin: string) => string | null, makeWorkspace: () => string = () => "/scratch") {
  const tools: Tool[] = []
  const servers = new Map<string, unknown>()
  const handlers = new Map<string, () => unknown>()
  const runs: string[][] = []
  const pi = {
    registerTool: (tool: Tool) => tools.push(tool),
    registerMcpServer: (name: string, config: unknown) => servers.set(name, config),
    on: (event: string, handler: () => unknown) => handlers.set(event, handler),
  } as unknown as ExtensionAPI
  registerDesign(pi, {
    makeWorkspace,
    which,
    exec: async (argv) => {
      runs.push(argv)
      return clean
    },
  })
  const execute = tools[0]?.execute as Execute
  const call = (input: unknown, ctx: Record<string, unknown>) =>
    execute("call", input as never, new AbortController().signal, () => {}, { cwd: "/project", ...ctx } as never)
  const fire = (event: string) => handlers.get(event)?.()
  return { tools, servers, runs, call, fire }
}

const textOf = (result: Awaited<ReturnType<Execute>>) =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")

test("loading registers only the scan tool and creates no directory", () => {
  let made = 0
  const { tools, servers } = load(
    () => null,
    () => {
      made++
      return "/scratch"
    },
  )
  expect(tools.map(({ name }) => name)).toEqual([SCAN_TOOL])
  expect([...servers.keys()]).toEqual([])
  expect(made).toBe(0)
})

test("the session start registers the Playwright server in a new workspace that shutdown removes", () => {
  const workspace = mkdtempSync(join(tmpdir(), "design-pi-workspace-"))
  writeFileSync(join(workspace, "page.png"), "")
  let made = 0
  const { servers, fire } = load(
    () => null,
    () => {
      made++
      return workspace
    },
  )
  fire("session_start")
  fire("session_start")
  expect(made).toBe(1)
  expect([...servers.keys()]).toEqual([PLAYWRIGHT_SERVER])
  expect(servers.get(PLAYWRIGHT_SERVER)).toEqual(playwrightMcp(workspace, hostBrowserMode(process.env, process.platform, existsSync)))
  fire("session_shutdown")
  expect(existsSync(workspace)).toBe(false)
  fire("session_shutdown")
})

test("the README pins the same @playwright/mcp release as the extension", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  const pins = [...readme.matchAll(/@playwright\/mcp@(\d+\.\d+\.\d+)/g)].map((match) => match[1])
  expect(pins.length).toBeGreaterThan(0)
  expect(new Set(pins)).toEqual(new Set([PLAYWRIGHT_MCP_VERSION]))
})

test("the install hint is the prerequisite's mise route", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    "agent-plugins": { prerequisites: { bin: string; install: { mise: string } }[] }
  }
  const impeccable = manifest["agent-plugins"].prerequisites.find((entry) => entry.bin === "impeccable")
  expect(IMPECCABLE_INSTALL).toBe(`mise use -g ${impeccable?.install.mise}`)
})

test("scanConsent runs an installed impeccable, asks before npx, and refuses npx without a UI", () => {
  expect(scanConsent({ kind: "path", argv: ["/bin/impeccable"] }, false)).toBe("run")
  expect(scanConsent(NPX_RUNNER, true)).toBe("confirm")
  expect(scanConsent(NPX_RUNNER, false)).toBe("refuse")
})

test("an installed impeccable scans without a prompt, even in a session without a UI", async () => {
  const { runs, call } = load(() => "/usr/local/bin/impeccable")
  const result = await call({ targets: ["src"] }, { hasUI: false })
  expect(result.details).toMatchObject({ ok: true, status: "clean", runner: "path" })
  expect(runs).toEqual([["/usr/local/bin/impeccable", "detect", "--json", "/project/src"]])
})

test("without impeccable on PATH a session without a UI is refused before npx runs", async () => {
  const { runs, call } = load(() => null)
  const result = await call({ targets: ["src"] }, { hasUI: false })
  expect(result.details).toMatchObject({ ok: false, status: "refused", runner: "npx" })
  expect(textOf(result)).toContain(IMPECCABLE_INSTALL)
  expect(runs).toEqual([])
})

test("npx runs only after the user confirms the download", async () => {
  const { runs, call } = load(() => null)
  const questions: string[] = []
  const declined = await call({ targets: ["src"] }, { hasUI: true, ui: { confirm: async () => false } })
  expect(declined.details).toMatchObject({ ok: false, status: "cancelled" })
  expect(runs).toEqual([])
  const accepted = await call(
    { targets: ["src"] },
    {
      hasUI: true,
      ui: {
        confirm: async (_title: string, message: string) => {
          questions.push(message)
          return true
        },
      },
    },
  )
  expect(accepted.details).toMatchObject({ ok: true, status: "clean", runner: "npx" })
  expect(questions[0]).toContain("/project/src")
  expect(runs).toEqual([["npx", "--yes", "impeccable", "detect", "--json", "/project/src"]])
})

test("invalid input is reported without running anything", async () => {
  const { runs, call } = load(() => "/bin/impeccable")
  const result = await call({ targets: ["--help"] }, { hasUI: true })
  expect(result.details).toMatchObject({ ok: false })
  expect(textOf(result)).toContain('starts with "-"')
  expect(runs).toEqual([])
})

test("council-product resolves each advisor from the package that ships it", () => {
  const prompt = readFileSync(new URL("../pi/commands/council-product.md", import.meta.url), "utf8")
  for (const advisor of ["council-ux", "council-user"]) {
    expect(existsSync(new URL(`../pi/agents/${advisor}.md`, import.meta.url))).toBe(true)
  }
  for (const advisor of ["council-advocate", "council-skeptic"]) {
    expect(existsSync(new URL(`../pi/agents/${advisor}.md`, import.meta.url))).toBe(false)
    expect(existsSync(new URL(`../../debate/pi/agents/${advisor}.md`, import.meta.url))).toBe(true)
  }
  expect(prompt).toContain("`council-advocate` and `council-skeptic` ship in the debate package (`@srobroek/pi-debate`")
})

test("ui-ux-specialist routes its intent questions through the launch table", () => {
  const agent = readFileSync(new URL("../pi/agents/ui-ux-specialist.md", import.meta.url), "utf8")
  const gate = agent.slice(agent.indexOf("2. GATE INTENT."), agent.indexOf("3. SPECIFY."))
  expect(gate).toContain("`ask your supervisor` row of Launch tools")
  expect(gate).toContain("`spawn_continue`")
  expect(gate).not.toMatch(/send the open questions to your\s+supervisor with `contact_supervisor`/)
})

// Invariant: every child a Crew launch names either ships in this package's
// agents/ (so `Act as <package>/agents/<name>.md` resolves) or gets a
// self-contained brief.
test("every child the Crew launch tables name ships here or has a self-contained brief", () => {
  const tables: [string, string][] = [
    ["../pi/agents/ui-ux-specialist.md", "## Launch tools"],
    ["../pi/skills/design-guide/SKILL.md", "## Under Kiro Crew"],
  ]
  for (const [path, heading] of tables) {
    const text = readFileSync(new URL(path, import.meta.url), "utf8")
    const start = text.indexOf(heading)
    const end = text.indexOf("\n## ", start + 1)
    const section = text.slice(start, end === -1 ? undefined : end)
    for (const row of section.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| ---"))) {
      const need = row.split("|")[1] ?? ""
      for (const [, name] of need.matchAll(/`([a-z0-9-]+)`/g)) {
        if (existsSync(new URL(`../pi/agents/${name}.md`, import.meta.url))) continue
        expect(`${name}: ${row}`).toContain("self-contained brief")
      }
    }
  }
})

// Invariant: a child a Crew launch briefs must be able to drive the browser
// with only the Crew `browser` tool mounted.
test("every shipped agent that drives a browser has a Crew browser path", () => {
  const dir = new URL("../pi/agents/", import.meta.url)
  for (const file of readdirSync(dir)) {
    const agent = readFileSync(new URL(file, dir), "utf8")
    if (!agent.includes("mcp__playwright__")) continue
    const browser = agent.slice(agent.indexOf("## Browser"), agent.indexOf("\n## ", agent.indexOf("## Browser") + 1))
    expect(`${file}: ${browser}`).toContain("when it is mounted and Playwright is not")
    for (const op of ["navigate", "snapshot", "js", "resize", "press_key", "console", "screenshot"]) {
      expect(`${file}: ${browser}`).toContain(`\`op: "${op}"\``)
    }
    if (agent.includes("browser_emulate_media")) expect(`${file}: ${agent}`).toContain("Emulation.setEmulatedMedia")
  }
})
