import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  bindingPath,
  createHcInspector,
  defaultStateDir,
  execHc,
  type Hc,
  type HcResult,
  HOST_SOURCE,
  type InspectorContext,
  type InspectorLaunch,
  LABEL_INSPECTOR,
  parentTerminal,
  readHostTarget,
  sideTerminalName,
  sideTerminalRunArgs,
  targetFilePath,
} from "./inspector.ts"

// The host-loop test starts real node processes: about 2 s measured locally, so 30 s leaves room on a loaded runner.
setDefaultTimeout(30_000)

const root = realpathSync(mkdtempSync(join(tmpdir(), "herdr-core-pi-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let counter = 0
function fixture() {
  const dir = join(root, `case-${++counter}`)
  const asyncDir = join(dir, "run")
  const stateDir = join(dir, "state")
  mkdirSync(asyncDir, { recursive: true })
  return { asyncDir, stateDir }
}

const ok = (value: unknown): HcResult => ({ code: 0, stdout: JSON.stringify(value), stderr: "" })
const missing: HcResult = { code: 1, stdout: "", stderr: "no such terminal" }

/** A fake hc: `terminals` answers `hc get`, `run` answers `hc run`, and every call is recorded. */
function fakeHc(terminals: Record<string, { address: string; state: string; labels?: Record<string, string> }>, run: HcResult = ok({ address: "t9", state: "live" })) {
  const calls: string[][] = []
  const hc: Hc = async (args) => {
    calls.push(args)
    if (args[0] === "get") {
      const t = terminals[args[1] as string]
      return t ? ok(t) : missing
    }
    if (args[0] === "run") return run
    if (args[0] === "kill") return ok({})
    return missing
  }
  return { hc, calls }
}

function context(asyncDir: string, runId: string, env: NodeJS.ProcessEnv = { HC_TERMINAL_ID: "t2m" }, index?: number): InspectorContext {
  return {
    cwd: "/work",
    env,
    now: () => new Date(1_000 + counter),
    target: { runId, asyncDir, ...(index === undefined ? {} : { index }), status: { cwd: "/run-cwd", state: "running" } },
  }
}

const launch = (runId: string): InspectorLaunch => ({
  executable: "/usr/bin/node",
  argv: ["runner.mjs", "--run-id", runId],
  displayCommand: `node runner.mjs --run-id ${runId}`,
  allowSteer: true,
  allowStop: false,
  sessionRoots: [],
})

const parent = { address: "t2m", state: "live", labels: { "herdr.space": "spc1", "herdr.tab": "tb1", where: "x / 2" } }

describe("naming and paths", () => {
  test("the side terminal name is a valid hc name for any parent address", () => {
    expect(sideTerminalName("t2m")).toBe("pi-inspect-t2m")
    expect(sideTerminalName("pace/T1R")).toBe("pi-inspect-pace-t1r")
    expect(sideTerminalName("x".repeat(40))).toHaveLength(32)
  })

  test("the state directory follows XDG_STATE_HOME, else ~/.local/state", () => {
    expect(defaultStateDir({ XDG_STATE_HOME: "/xdg" }, "/home/u")).toBe("/xdg/pi-herdr-core")
    expect(defaultStateDir({}, "/home/u")).toBe("/home/u/.local/state/pi-herdr-core")
  })

  test("only an hc terminal is a parent", () => {
    expect(parentTerminal({ HC_TERMINAL_ID: " t2m " })).toBe("t2m")
    expect(parentTerminal({ HC_TERMINAL_ID: "  " })).toBeUndefined()
    expect(parentTerminal({})).toBeUndefined()
  })
})

describe("sideTerminalRunArgs", () => {
  const base = { name: "pi-inspect-t2m", parent: "t2m", cwd: "/c", executable: "/usr/bin/node", targetFile: "/s/t.json" }

  test("copies the parent's space and tab labels so Herdr shows it in the parent's tab", () => {
    const args = sideTerminalRunArgs({ ...base, parentLabels: parent.labels })
    expect(args.slice(0, 4)).toEqual(["run", "--bg", "--json", "--no-notify"])
    expect(args).toContain("herdr.space=spc1")
    expect(args).toContain("herdr.tab=tb1")
    expect(args).toContain(`${LABEL_INSPECTOR}=t2m`)
    expect(args.slice(args.indexOf("--"))).toEqual(["--", "/usr/bin/node", "--input-type=module", "-e", HOST_SOURCE, "/s/t.json"])
  })

  test("adds no Herdr labels unless the parent has both", () => {
    const args = sideTerminalRunArgs({ ...base, parentLabels: { "herdr.space": "spc1" } })
    expect(args.some((a) => a.startsWith("herdr."))).toBe(false)
  })
})

describe("the hc inspector", () => {
  test("is available only in an hc terminal", () => {
    const plugin = createHcInspector({ hc: fakeHc({}).hc, stateDir: "/unused" })
    const { asyncDir } = fixture()
    expect(plugin.available(context(asyncDir, "r", {}))).toBe(false)
    expect(plugin.available(context(asyncDir, "r"))).toBe(true)
  })

  test("the first open starts the side terminal in the parent's tab and binds the run", async () => {
    const { asyncDir, stateDir } = fixture()
    const { hc, calls } = fakeHc({ t2m: parent })
    const plugin = createHcInspector({ hc, stateDir })
    const res = await plugin.open(context(asyncDir, "run-a"), launch("run-a"), {})

    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toContain("Opened the hc side terminal t9")
    expect(res.content[0]?.text).toContain("steer <message>, status")
    const run = calls.find((c) => c[0] === "run")
    expect(run).toContain("herdr.tab=tb1")
    expect(run?.[run.indexOf("--cwd") + 1]).toBe("/run-cwd")

    const target = readHostTarget(targetFilePath(stateDir, "t2m"))
    expect(target).toMatchObject({ runId: "run-a", executable: "/usr/bin/node", argv: ["runner.mjs", "--run-id", "run-a"] })
    const binding = JSON.parse(readFileSync(bindingPath(asyncDir), "utf8"))
    expect(binding).toMatchObject({ kind: "hc-inspector", runId: "run-a", terminal: "t9", seq: target?.seq })
    expect(plugin.owns(context(asyncDir, "run-a"))).toBe(true)
    expect(plugin.owns(context(asyncDir, "other"))).toBe(false)
  })

  test("a second open reuses the live side terminal and retargets it", async () => {
    const a = fixture()
    const b = fixture()
    const stateDir = a.stateDir
    const side = { address: "t9", state: "live" }
    const first = fakeHc({ t2m: parent })
    const plugin1 = createHcInspector({ hc: first.hc, stateDir })
    await plugin1.open(context(a.asyncDir, "run-a"), launch("run-a"), {})

    const second = fakeHc({ t2m: parent, "pi-inspect-t2m": side, t9: side })
    const plugin = createHcInspector({ hc: second.hc, stateDir })
    const res = await plugin.open(context(b.asyncDir, "run-b", undefined, 1), launch("run-b"), {})

    expect(res.content[0]?.text).toContain("Switched the hc side terminal t9")
    expect(second.calls.some((c) => c[0] === "run")).toBe(false)
    expect(readHostTarget(targetFilePath(stateDir, "t2m"))).toMatchObject({ runId: "run-b", index: 1 })
    expect(existsSync(bindingPath(b.asyncDir, 1))).toBe(true)

    const stale = await plugin.status?.(context(a.asyncDir, "run-a"))
    expect(stale?.content[0]?.text).toContain("now shows async run run-b")
    const current = await plugin.status?.(context(b.asyncDir, "run-b", undefined, 1))
    expect(current?.content[0]?.text).toContain("shows the inspector for async run run-b child 1")

    const closeStale = await plugin.close?.(context(a.asyncDir, "run-a"))
    expect(closeStale?.content[0]?.text).toContain("shows another run, so it stays open")
    expect(second.calls.some((c) => c[0] === "kill")).toBe(false)
    expect(existsSync(bindingPath(a.asyncDir))).toBe(false)

    const close = await plugin.close?.(context(b.asyncDir, "run-b", undefined, 1))
    expect(close?.content[0]?.text).toContain("Closed the hc side terminal t9")
    expect(second.calls).toContainEqual(["kill", "t9"])
  })

  test("a finished side terminal is replaced by a new one", async () => {
    const { asyncDir, stateDir } = fixture()
    const { hc, calls } = fakeHc({ t2m: parent, "pi-inspect-t2m": { address: "t9", state: "finished" } }, ok({ address: "t10", state: "live" }))
    const res = await createHcInspector({ hc, stateDir }).open(context(asyncDir, "run-a"), launch("run-a"), {})
    expect(res.content[0]?.text).toContain("Opened the hc side terminal t10")
    expect(calls.some((c) => c[0] === "run")).toBe(true)
  })

  test("reports an hc failure and writes no binding", async () => {
    const { asyncDir, stateDir } = fixture()
    const { hc } = fakeHc({ t2m: parent }, { code: 2, stdout: "", stderr: "core is not running" })
    const res = await createHcInspector({ hc, stateDir }).open(context(asyncDir, "run-a"), launch("run-a"), {})
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain("exit 2): core is not running")
    expect(existsSync(bindingPath(asyncDir))).toBe(false)
  })

  test("status and close without a binding say so and call no hc", async () => {
    const { asyncDir, stateDir } = fixture()
    const { hc, calls } = fakeHc({})
    const plugin = createHcInspector({ hc, stateDir })
    expect((await plugin.status?.(context(asyncDir, "r")))?.content[0]?.text).toContain("No hc inspector binding")
    expect((await plugin.close?.(context(asyncDir, "r")))?.content[0]?.text).toContain("No hc inspector binding")
    expect(calls).toEqual([])
  })
})

describe("the side terminal's host loop", () => {
  test("runs the target, swaps it when the target changes, and waits when it ends", async () => {
    const dir = join(root, "host")
    mkdirSync(dir)
    const file = join(dir, "target.json")
    const target = (seq: string, script: string) =>
      writeFileSync(file, JSON.stringify({ seq, runId: seq, cwd: dir, executable: "node", argv: ["-e", script] }))
    target("A", "console.log('inspector-A'); setInterval(() => {}, 1000)")

    const host = spawn("node", ["--input-type=module", "-e", HOST_SOURCE, file], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    host.stdout.on("data", (d) => {
      out += String(d)
    })
    const until = async (text: string) => {
      const deadline = Date.now() + 10_000
      while (!out.includes(text) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      return out.includes(text)
    }
    try {
      expect(await until("inspector-A")).toBe(true)
      target("B", "console.log('inspector-B')")
      expect(await until("inspector-B")).toBe(true)
      expect(out).toContain("async run B")
      expect(await until("Waiting for the next inspect")).toBe(true)
    } finally {
      host.kill("SIGTERM")
    }
  })

  test("starts the next target after one failed to spawn", async () => {
    const dir = join(root, "host-spawn-failure")
    mkdirSync(dir)
    const file = join(dir, "target.json")
    const target = (seq: string, executable: string, argv: string[]) =>
      writeFileSync(file, JSON.stringify({ seq, runId: seq, cwd: dir, executable, argv }))
    target("A", join(dir, "no-such-inspector"), [])

    const host = spawn("node", ["--input-type=module", "-e", HOST_SOURCE, file], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    host.stdout.on("data", (d) => {
      out += String(d)
    })
    const until = async (text: string) => {
      const deadline = Date.now() + 10_000
      while (!out.includes(text) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      return out.includes(text)
    }
    try {
      expect(await until("Inspector failed to start")).toBe(true)
      target("B", "node", ["-e", "console.log('inspector-B')"])
      expect(await until("inspector-B")).toBe(true)
    } finally {
      host.kill("SIGTERM")
    }
  })
})

describe("execHc", () => {
  test("reports why a missing binary did not run", async () => {
    const result = await execHc(join(root, "no-such-hc"))(["get"])
    expect(result.code).toBeNull()
    expect(result.stderr).toContain("ENOENT")
  })
})
