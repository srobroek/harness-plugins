import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { PROBE_SCRIPT, PROVISION_SCRIPT } from "./commands.ts"
import { createExtension, remoteAgentsTools } from "./remote-workers.ts"
import type { Machine, RunResult, Transport } from "./transport.ts"

const PLAN_HEX = Buffer.from('{"packages":[],"extensions":[],"settingsKey":false}').toString("hex")
const PROBE = (pi = "1.7.0", load = "0.5") =>
  ["probe\t1", `pi\t${pi}`, "pkg\tuser\tnpm:pi-subagents\t0.90.0", "child_gates_settings\tno", `disk_kb\t${50 * 1024 * 1024}`, `load\t${load}`, "cpus\t8", "gate_plan_state\treported", `gate_plan_hex\t${PLAN_HEX}`, "probe_done\t1", ""].join("\n")

const MACHINES: Machine[] = [
  { id: "m-1", label: "builder", target: "builder.example", enabled: true },
  { id: "m-2", label: "spare", target: "spare.example", enabled: true },
  { id: "m-3", label: "off", target: "off.example", enabled: false, state: "needs-login" },
]

function fake(machine: string, answer: (script: string, args: readonly string[]) => RunResult): Transport & { args: (readonly string[])[] } {
  const args: (readonly string[])[] = []
  return {
    machine,
    args,
    run: async (script, given) => {
      args.push(given)
      return answer(script, given)
    },
  }
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" })

type Tool = ToolDefinition
const ctx = { cwd: "/nonexistent-session" } as Parameters<Tool["execute"]>[4]

async function call(tools: Tool[], name: string, params: Record<string, unknown>) {
  const tool = tools.find((entry) => entry.name === name)
  if (tool === undefined) throw new Error(`${name} missing`)
  const result = await tool.execute("id", params as never, undefined, undefined, ctx)
  const text = result.content[0]
  if (text?.type !== "text") throw new Error("no text")
  return { json: JSON.parse(text.text) as Record<string, unknown>, details: result.details }
}

function settingsFile(): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "remote-workers-ext-"))
  return { path: join(dir, "settings.json"), done: () => rmSync(dir, { recursive: true, force: true }) }
}

describe("extension", () => {
  test("registers the four remote-workers tools with short first description lines", () => {
    const names: string[] = []
    createExtension()({ registerTool: (tool: Tool) => names.push(tool.name), on() {} } as unknown as ExtensionAPI)
    expect(names).toEqual(["remote_workers_pick", "remote_workers_provision", "remote_workers_doctor", "remote_workers_cleanup"])
    for (const tool of remoteAgentsTools()) expect(tool.description.split("\n")[0]?.length).toBeLessThanOrEqual(120)
  })

  test("the tool_call handler blocks a placed launch of an agent with a twin, and passes everything else", () => {
    type Handler = (event: { toolName: string; input: unknown }) => { block: true; reason: string } | undefined
    let handler: Handler | undefined
    createExtension()({ registerTool() {}, on: (_event: string, fn: Handler) => (handler = fn) } as unknown as ExtensionAPI)
    expect(handler?.({ toolName: "subagent", input: { agent: "code-reviewer", machine: "w1" } })?.reason).toContain("code-reviewer-remote")
    expect(handler?.({ toolName: "subagent", input: { agent: "code-reviewer-remote", machine: "w1" } })).toBeUndefined()
    expect(handler?.({ toolName: "bash", input: { agent: "code-reviewer", machine: "w1" } })).toBeUndefined()
  })

  test("an unknown machine fails provision and cleanup without running anything", async () => {
    const tools = remoteAgentsTools({ machines: async () => MACHINES, transport: () => fake("x", () => ok("")) })
    const provision = await call(tools, "remote_workers_provision", { machine: "ghost", repoUrl: "https://example.com/o/r" })
    expect(provision.json.ok).toBe(false)
    expect(String(provision.json.error)).toContain("not an hc machine")
    expect((await call(tools, "remote_workers_cleanup", { machine: "off", worktree: "/w" })).json.error).toContain("not connected")
  })

  test("cleanup sends the configured clone and its default root, and refuses without one", async () => {
    const file = settingsFile()
    try {
      const remote = fake("builder", () => ok("path\t/p\nstate\tremoved\nok\n"))
      const tools = remoteAgentsTools({ machines: async () => MACHINES, transport: () => remote, userSettings: file.path })
      const refused = await call(tools, "remote_workers_cleanup", { machine: "builder", worktree: "/p" })
      expect(String(refused.json.error)).toStartWith("confine.clone:")
      expect(remote.args).toEqual([])
      writeFileSync(file.path, JSON.stringify({ subagents: { machines: { builder: { cwd: "/srv/r" } } } }))
      const cleanup = await call(tools, "remote_workers_cleanup", { machine: "builder", worktree: "/p" })
      expect(cleanup.json).toEqual({ ok: true, machine: "builder", path: "/p", state: "removed" })
      expect(remote.args).toEqual([["/p", "/srv/r"]])
      expect(cleanup.details).toEqual(cleanup.json)
    } finally {
      file.done()
    }
  })

  test("doctor compares with the session directory's home probe and flags missing machine settings", async () => {
    const file = settingsFile()
    try {
      writeFileSync(file.path, JSON.stringify({ subagents: { machines: { gone: { cwd: "/x" } } } }))
      const homes: string[] = []
      const tools = remoteAgentsTools({
        machines: async () => MACHINES,
        herdrMachines: async () => ["builder", "m-1"],
        transport: () => fake("builder", () => ok(PROBE())),
        home: (cwd) => {
          homes.push(cwd)
          return fake("home", () => ok(PROBE()))
        },
        userSettings: file.path,
      })
      const doctor = await call(tools, "remote_workers_doctor", { machine: "builder" })
      expect(homes).toEqual([ctx.cwd])
      expect(doctor.json.ok).toBe(true)
      const checks = doctor.json.checks as { name: string; status: string; detail: string }[]
      const settings = checks.find((entry) => entry.name === "machine-settings")
      expect(settings?.status).toBe("warn")
      expect(settings?.detail).toContain("no subagents.machines.builder.cwd")
      expect(settings?.detail).toContain("labels Herdr has not saved: gone")
    } finally {
      file.done()
    }
  })

  test("doctor flags an hc machine that Herdr has not saved, and a Herdr catalog it cannot read", async () => {
    const file = settingsFile()
    try {
      writeFileSync(file.path, JSON.stringify({ subagents: { machines: { builder: { cwd: "/srv/r" } } } }))
      const run = async (herdrMachines: () => Promise<string[] | string>) => {
        const tools = remoteAgentsTools({
          machines: async () => MACHINES,
          herdrMachines,
          transport: () => fake("builder", () => ok(PROBE())),
          home: () => fake("home", () => ok(PROBE())),
          userSettings: file.path,
        })
        const doctor = await call(tools, "remote_workers_doctor", { machine: "builder" })
        return (doctor.json.checks as { name: string; status: string; detail: string }[]).find((entry) => entry.name === "machine-settings")
      }
      const unsaved = await run(async () => ["spare"])
      expect(unsaved?.status).toBe("warn")
      expect(unsaved?.detail).toContain("not a Herdr saved machine")
      const unread = await run(async () => "herdr machine list failed: no server")
      expect(unread?.status).toBe("warn")
      expect(unread?.detail).toContain("herdr machine list failed: no server")
      expect((await run(async () => ["builder"]))?.status).toBe("pass")
    } finally {
      file.done()
    }
  })

  test("provision never writes settings and returns the exact entry to add", async () => {
    const file = settingsFile()
    try {
      const original = '{\n  "theme": "dark"\n}\n'
      writeFileSync(file.path, original)
      const remote = fake("builder", (script) =>
        script === PROVISION_SCRIPT
          ? ok("path\t/home/u/remote-workers/r\naction\tcloned\nsetup\tnone\nworktree_root\t/home/u/remote-workers/r.worktrees\nok\n")
          : script === PROBE_SCRIPT
            ? ok(PROBE())
            : ok(""),
      )
      const tools = remoteAgentsTools({
        machines: async () => MACHINES,
        transport: () => remote,
        home: () => fake("home", () => ok(PROBE())),
        userSettings: file.path,
      })
      const first = await call(tools, "remote_workers_provision", { machine: "builder", repoUrl: "https://example.com/o/r" })
      expect(first.json.ok).toBe(true)
      expect(first.json.gates).toMatchObject({ ok: true, fix: { updated: [], changed: [] } })
      expect(first.json.settings).toMatchObject({
        status: "missing",
        suggestion: { subagents: { machines: { builder: { cwd: "/home/u/remote-workers/r" } } } },
      })
      expect(readFileSync(file.path, "utf8")).toBe(original)
      writeFileSync(file.path, JSON.stringify({ subagents: { machines: { builder: { cwd: "/elsewhere" } } } }))
      const different = await call(tools, "remote_workers_provision", { machine: "builder", repoUrl: "https://example.com/o/r" })
      expect(different.json.settings).toMatchObject({ status: "different", cwd: "/elsewhere" })
      writeFileSync(file.path, JSON.stringify({ subagents: { machines: { "m-1": { cwd: "/home/u/remote-workers/r" } } } }))
      const configured = await call(tools, "remote_workers_provision", { machine: "builder", repoUrl: "https://example.com/o/r" })
      expect(configured.json.settings).toEqual({ status: "configured", cwd: "/home/u/remote-workers/r" })
    } finally {
      file.done()
    }
  })

  test("pick probes every enabled machine and picks the least loaded", async () => {
    const loads: Record<string, string> = { builder: "5", spare: "1" }
    const tools = remoteAgentsTools({
      machines: async () => MACHINES,
      transport: (entry) => fake(entry.label, () => ok(PROBE("1.7.0", loads[entry.label] ?? "0"))),
    })
    const pick = await call(tools, "remote_workers_pick", {})
    expect(pick.json.machine).toBe("spare")
    expect((pick.json.ranked as { machine: string }[]).map((entry) => entry.machine)).toEqual(["spare"])
    expect((pick.json.rejected as { machine: string }[]).map((entry) => entry.machine)).toEqual(["builder"])
  })

  test("pick runs the probe in capacity mode", async () => {
    const seen: (readonly string[])[] = []
    const tools = remoteAgentsTools({
      machines: async () => MACHINES,
      transport: (entry) => fake(entry.label, (_script, given) => (seen.push(given), ok(PROBE()))),
    })
    await call(tools, "remote_workers_pick", {})
    expect(seen.length).toBeGreaterThan(0)
    for (const given of seen) expect(given).toEqual(["", "capacity"])
  })
})
