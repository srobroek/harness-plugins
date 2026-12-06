import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { UpdateRequest, UpdateResult } from "./commands.ts"
import { cloneCheck, decodePlanHex, doctor, gateStep, machineSettingsCheck, type Probe, packageDrift, packagesCheck, parseProbe, readProbe } from "./doctor.ts"
import { pickMachine } from "./pick.ts"
import { compareVersions, diffPlans, type GatePlan, parseGatePlan } from "./plan.ts"
import { remoteLeafPreamble } from "./preamble.ts"
import { cwdSuggestion, placementCwd, projectSettingsPath } from "./settings.ts"
import type { RunResult, Transport } from "./transport.ts"

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" })


type ProbeShape = {
  pi?: string
  version?: string
  hash?: string
  /** The plan's exact output, sent as `gate_plan_hex`; default a valid plan of the package and file above. */
  plan?: string
  /** The `gate_plan_state` line; default `reported`. */
  planState?: string
  load?: string
  cpus?: string
  diskGiB?: number
  /** `host_name` and `machine_id`; default the machine's, `homeFake` uses home's. */
  host?: string
  id?: string
  /** The `arch` line (`uname -m`); omitted by default. */
  arch?: string
  /** Extra probe rows, e.g. `["sccache", "no"]`. */
  rows?: string[][]
}

function probeText(shape: ProbeShape = {}): string {
  const version = shape.version ?? "2.0.0"
  const hash = shape.hash ?? "h1"
  const plan =
    shape.plan ??
    JSON.stringify({
      packages: [{ source: "npm:gates", version }],
      extensions: [{ source: "npm:gates", path: "extensions/child-gates.js", sha256: hash }],
      settingsKey: true,
    })
  const state = shape.planState ?? "reported"
  const rows = [
    ["probe", "1"],
    ["host_name", shape.host ?? "builder"],
    ["machine_id", shape.id ?? "id-builder"],
    ["pi", shape.pi ?? "1.7.0"],
    ["pkg", "user", "npm:gates", version],
    ["ext", "npm:gates", "extensions/child-gates.js", hash],
    ["child_gates_settings", "yes"],
    ["disk_kb", String((shape.diskGiB ?? 50) * 1024 * 1024)],
    ["load", shape.load ?? "0.5"],
    ["cpus", shape.cpus ?? "8"],
    ...(shape.arch === undefined ? [] : [["arch", shape.arch]]),
    ["gate_plan_state", state],
    ...(state === "reported" ? [["gate_plan_hex", Buffer.from(plan).toString("hex")]] : []),
    ...(shape.rows ?? []),
    ["probe_done", "1"],
  ]
  return `${rows.map((row) => row.join("\t")).join("\n")}\n`
}

function parsed(shape: ProbeShape = {}): Probe {
  const probe = parseProbe(probeText(shape))
  if (probe === undefined) throw new Error("fixture does not parse")
  return probe
}

/** A machine whose probe answers change after each update: `states[0]` before, `states[1]` after the first, ... */
function machineFake(states: ProbeShape[]): Transport & { probes: number } {
  const transport = {
    machine: "builder",
    probes: 0,
    run: async () => {
      const state = states[Math.min(transport.probes, states.length - 1)] ?? {}
      transport.probes += 1
      return ok(probeText(state))
    },
  }
  return transport
}

const homeFake = (shape: ProbeShape = {}): Transport => ({
  machine: "home",
  run: async () => ok(probeText({ host: "home", id: "id-home", ...shape })),
})

function recorder(result: UpdateResult = { ok: true, machine: "builder", updated: ["extensions"] }) {
  const calls: boolean[] = []
  const requests: UpdateRequest[] = []
  return {
    calls,
    requests,
    update: async (_transport: Transport, request: UpdateRequest) => {
      calls.push(request.self)
      requests.push(request)
      return request.self && result.ok ? { ...result, updated: ["self", ...result.updated] } : result
    },
  }
}

describe("gate plan (STUB adapter)", () => {
  const plan = JSON.stringify({
    packages: [{ source: "npm:gates", version: "2.0.0" }, { source: "git:example.com/o/p", commit: "abc" }],
    extensions: [{ source: "npm:gates", path: "extensions/child-gates.js", sha256: "h1" }],
    settingsKey: true,
  })

  test("reads the assumed shape and refuses anything else", () => {
    expect(parseGatePlan(plan)).toEqual({
      origin: "child-gates-plan",
      packages: [
        { source: "npm:gates", version: "2.0.0" },
        { source: "git:example.com/o/p", version: "abc" },
      ],
      extensions: [{ source: "npm:gates", path: "extensions/child-gates.js", sha256: "h1" }],
      settingsKey: true,
    })
    expect(parseGatePlan(JSON.stringify({ packages: [], extensions: [], settings: { childGates: false } }))?.settingsKey).toBe(false)
    expect(parseGatePlan("{")).toBeUndefined()
    expect(parseGatePlan(JSON.stringify({ packages: [{}], extensions: [], settingsKey: true }))).toBeUndefined()
    expect(parseGatePlan(JSON.stringify({ packages: [], extensions: [] }))).toBeUndefined()
  })

  test("unavailable, invalid and valid (even empty) are three distinct states; the approximation stays separate", () => {
    expect(parsed({ plan }).gatePlan.state).toBe("valid")
    expect(parsed({ plan: "garbage" }).gatePlan).toEqual({ state: "invalid", detail: "child-gates-plan output is not a gate plan" })
    expect(parsed({ planState: "failed" }).gatePlan).toEqual({ state: "invalid", detail: "child-gates-plan exited nonzero" })
    expect(parsed({ planState: "unavailable" }).gatePlan).toEqual({ state: "unavailable" })
    expect(parsed({ planState: "" }).gatePlan.state).toBe("invalid")
    const empty = parsed({ plan: JSON.stringify({ packages: [], extensions: [], settingsKey: false }) }).gatePlan
    expect(empty).toEqual({ state: "valid", plan: { origin: "child-gates-plan", packages: [], extensions: [], settingsKey: false } })
    expect(parsed({ planState: "unavailable" }).approximation).toEqual({
      origin: "approximation",
      packages: [{ source: "npm:gates", version: "2.0.0" }],
      extensions: [{ source: "npm:gates", path: "extensions/child-gates.js", sha256: "h1" }],
      settingsKey: true,
    })
  })

  test("doctor only warns when either side's plan is unavailable or invalid, and skips when neither side has the command", async () => {
    for (const planState of ["unavailable", "failed"]) {
      const report = await doctor({ machine: "builder" }, machineFake([{}]), homeFake({ planState }))
      expect(report.ok).toBe(true)
      expect(report.checks.find((entry) => entry.name === "child-gates")?.status).toBe("warn")
    }
    const none = await doctor({ machine: "builder" }, machineFake([{ planState: "unavailable" }]), homeFake({ planState: "unavailable" }))
    expect(none.ok).toBe(true)
    expect(none.checks.find((entry) => entry.name === "child-gates")?.status).toBe("skip")
    const invalid = await doctor({ machine: "builder" }, machineFake([{ plan: "{" }]), homeFake())
    expect(invalid.checks.find((entry) => entry.name === "child-gates")?.detail).toContain("machine: child-gates-plan output is not a gate plan")
  })

  test("the diff names package and field; extra machine entries pass", () => {
    const home: GatePlan = parsed().approximation
    const machine: GatePlan = { ...parsed({ version: "2.1.0", hash: "h2" }).approximation, settingsKey: false }
    expect(diffPlans(home, machine)).toEqual([
      { kind: "package", name: "npm:gates", field: "version", home: "2.0.0", machine: "2.1.0" },
      { kind: "extension", name: "npm:gates extensions/child-gates.js", field: "sha256", home: "h1", machine: "h2" },
      { kind: "settings", name: "child-gates", field: "settings key", home: "yes", machine: "no" },
    ])
    const extra = { ...home, packages: [...home.packages, { source: "npm:more", version: "1" }] }
    expect(diffPlans(home, extra)).toEqual([])
  })

  test("versions compare numerically", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1)
    expect(compareVersions("v1.7.0", "1.7")).toBe(0)
    expect(compareVersions("1.6.0", "1.7.0-beta")).toBe(-1)
    expect(compareVersions("abc123", "1.0.0")).toBeUndefined()
  })
})

describe("probe completion", () => {
  const full = probeText()
  const cut = full.replace("probe_done\t1\n", "")

  test("only exit 0 with the completion marker is read", () => {
    expect("probe" in readProbe(ok(full))).toBe(true)
    expect(readProbe(ok(cut))).toEqual({ error: "the output has no completion marker" })
    expect(readProbe({ code: 255, stdout: full, stderr: "ssh: lost connection\n" })).toEqual({ error: "exit 255: ssh: lost connection" })
    expect(readProbe({ code: null, stdout: full, stderr: "", error: "timed out after 20000 ms" })).toEqual({
      error: "timed out after 20000 ms",
    })
  })

  test("doctor treats a nonzero exit with usable-looking output as unreached", async () => {
    const remote: Transport = { machine: "builder", run: async () => ({ code: 255, stdout: full, stderr: "" }) }
    const report = await doctor({ machine: "builder" }, remote, homeFake())
    expect(report.ok).toBe(false)
    expect(report.checks[0]).toMatchObject({ name: "reach", status: "fail" })
  })

  test("a cut-off probe after the update is an error, not a pass", async () => {
    let calls = 0
    const remote: Transport = {
      machine: "builder",
      run: async () => {
        calls += 1
        return ok(calls === 1 ? probeText({ version: "1.9.0" }) : cut)
      },
    }
    const report = await doctor({ machine: "builder", fix: true }, remote, homeFake(), { update: recorder().update })
    expect(report.ok).toBe(false)
    expect(report.fix?.error).toContain("no completion marker")
  })

  test("pick rejects a machine whose probe timed out", () => {
    const timedOut = readProbe({ code: null, stdout: full, stderr: "", error: "timed out" })
    const candidate = "error" in timedOut ? { machine: "slow", error: timedOut.error } : { machine: "slow", probe: timedOut.probe }
    expect(pickMachine([candidate]).rejected).toEqual([{ machine: "slow", reason: "timed out" }])
  })
})

describe("project package drift", () => {
  const withProject = (version: string) =>
    probeText().replace("probe_done\t1\n", `pkg\tproject\tnpm:local\t${version}\nprobe_done\t1\n`)

  test("fix does not run its user-scope update for project-only drift and reports it", async () => {
    const updates = recorder()
    const remote: Transport = { machine: "builder", run: async () => ok(withProject("1.0.0")) }
    const home: Transport = {
      machine: "home",
      run: async () => ok(withProject("2.0.0").replace("builder", "home").replace("id-builder", "id-home")),
    }
    const report = await doctor({ machine: "builder", fix: true }, remote, home, { update: updates.update })
    expect(updates.calls).toEqual([])
    expect(report.fix).toMatchObject({ projectDrift: ["project npm:local"], stillBehind: true })
    expect(report.checks.find((entry) => entry.name === "packages")?.detail).toContain("project packages are not updated by fix")
  })
})

describe("pi list failure", () => {
  const failedList = (text: string) => text.replace(/pkg\t.*\n/, "").replace("probe_done\t1\n", "pi_list\tfailed\nprobe_done\t1\n")
  const homeWithFailedList = (): Transport => ({
    machine: "home",
    run: async () => ok(failedList(probeText()).replace("builder", "home").replace("id-builder", "id-home")),
  })

  test("a failed home pi list warns on the parity check but does not run the updater when versions and plans match", async () => {
    const updates = recorder()
    const remote: Transport = { machine: "builder", run: async () => ok(probeText()) }
    const report = await doctor({ machine: "builder", fix: true }, remote, homeWithFailedList(), { update: updates.update })
    expect(updates.calls).toEqual([])
    expect(report.checks.find((entry) => entry.name === "packages")?.status).toBe("warn")
  })

  test("a failed remote pi list with no valid gate plans is not drift: the updater makes zero calls and the check warns", async () => {
    const updates = recorder()
    const remote: Transport = { machine: "builder", run: async () => ok(failedList(probeText({ planState: "unavailable" }))) }
    const report = await doctor({ machine: "builder", fix: true }, remote, homeFake({ planState: "unavailable" }), { update: updates.update })
    expect(updates.calls).toEqual([])
    expect(report.checks.find((entry) => entry.name === "packages")?.status).toBe("warn")
  })

  test("a failed pi list still lets the updater run on real version drift", async () => {
    const updates = recorder()
    const remote: Transport = { machine: "builder", run: async () => ok(probeText({ pi: "1.6.0" })) }
    await doctor({ machine: "builder", fix: true }, remote, homeWithFailedList(), { update: updates.update })
    expect(updates.calls.length).toBeGreaterThan(0)
  })

  test("a failed pi list still lets the updater run when valid gate plans differ and pi versions match", async () => {
    const updates = recorder()
    const remote: Transport = { machine: "builder", run: async () => ok(failedList(probeText({ version: "1.9.0", hash: "h0" }))) }
    await doctor({ machine: "builder", fix: true }, remote, homeFake(), { update: updates.update })
    expect(updates.calls.length).toBeGreaterThan(0)
  })
})

describe("retired packages", () => {
  const safety = "pkg\tuser\tnpm:@srobroek/pi-safety\t1.0.0\n"
  const withSafety = (text: string) => text.replace("probe_done\t1\n", `${safety}probe_done\t1\n`)

  test("a retired package home lists and the machine lacks is an advisory, not a failure or a fix", async () => {
    const updates = recorder()
    const remote: Transport = { machine: "builder", run: async () => ok(probeText()) }
    const home: Transport = { machine: "home", run: async () => ok(withSafety(probeText()).replace("builder", "home").replace("id-builder", "id-home")) }
    const report = await doctor({ machine: "builder", fix: true }, remote, home, { update: updates.update })
    const packages = report.checks.find((entry) => entry.name === "packages")
    expect(report.ok).toBe(true)
    expect(packages?.status).toBe("warn")
    expect(packages?.detail).toContain("advisory: user npm:@srobroek/pi-safety is retired")
    expect(updates.calls).toEqual([])
    expect(report.fix?.stillBehind).toBeUndefined()
  })

  test("real package drift still fails next to a retired one", async () => {
    const remote: Transport = { machine: "builder", run: async () => ok(probeText({ version: "1.0.0" })) }
    const home: Transport = { machine: "home", run: async () => ok(withSafety(probeText()).replace("builder", "home").replace("id-builder", "id-home")) }
    const report = await doctor({ machine: "builder" }, remote, home)
    expect(report.ok).toBe(false)
    expect(report.checks.find((entry) => entry.name === "packages")?.detail).toContain("user npm:gates")
  })
})

describe("home identity", () => {
  test("a saved machine that is the home host, or of unknown identity, is never updated", async () => {
    for (const [shape, error] of [
      [{ version: "1.9.0", host: "home", id: "id-home" }, "identity.home:"],
      [{ version: "1.9.0", id: "id-home" }, "identity.home:"],
      [{ version: "1.9.0", id: "" }, "identity.unknown:"],
    ] as const) {
      const updates = recorder()
      const report = await doctor({ machine: "builder", fix: true }, machineFake([shape]), homeFake(), { update: updates.update })
      expect(updates.calls).toEqual([])
      expect(report.fix?.error).toStartWith(error)
      expect(report.ok).toBe(false)
    }
    const updates = recorder()
    const unknownHome = await doctor({ machine: "builder", fix: true }, machineFake([{ version: "1.9.0" }]), homeFake({ id: "" }), {
      update: updates.update,
    })
    expect(updates.calls).toEqual([])
    expect(unknownHome.fix?.error).toStartWith("identity.unknown:")
  })

  test("the provision gate step refuses the same way", async () => {
    const updates = recorder()
    const step = await gateStep(machineFake([{ version: "1.9.0", id: "id-home" }]), homeFake(), "/p", undefined, updates.update)
    expect(updates.calls).toEqual([])
    expect(step.ok).toBe(false)
    expect(step.fix?.error).toStartWith("identity.home:")
  })
})

describe("doctor --fix", () => {
  test("a machine in step is not updated", async () => {
    const updates = recorder()
    const report = await doctor({ machine: "builder", fix: true }, machineFake([{}]), homeFake(), { update: updates.update })
    expect(updates.calls).toEqual([])
    expect(report.fix).toEqual({ updated: [], changed: [] })
    expect(report.ok).toBe(true)
  })

  test("an older machine gets pi update --self and --extensions, and the report shows what changed", async () => {
    const updates = recorder()
    const remote = machineFake([{ pi: "1.6.0", version: "1.9.0", hash: "h0" }, {}])
    const report = await doctor({ machine: "builder", fix: true }, remote, homeFake(), { update: updates.update })
    expect(updates.calls).toEqual([true])
    expect(remote.probes).toBe(2)
    expect(report.ok).toBe(true)
    expect(report.fix?.updated).toEqual(["self", "extensions"])
    expect(report.fix?.changed.map((entry) => entry.name)).toEqual(["pi", "packages", "child-gates"])
    expect(report.fix?.stillBehind).toBeUndefined()
  })

  test("gate drift alone is advisory: ok, warned, and fix does not update", async () => {
    const updates = recorder()
    const report = await doctor({ machine: "builder", fix: true }, machineFake([{ hash: "h0" }]), homeFake(), { update: updates.update })
    expect(updates.calls).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.fix).toEqual({ updated: [], changed: [] })
    expect(report.checks.find((entry) => entry.name === "child-gates")?.status).toBe("warn")
  })

  test("a machine still behind after the update is reported and fails", async () => {
    const updates = recorder()
    const remote = machineFake([{ version: "1.9.0" }, { version: "1.9.0" }])
    const report = await doctor({ machine: "builder", fix: true }, remote, homeFake(), { update: updates.update })
    expect(updates.calls).toEqual([false])
    expect(report.ok).toBe(false)
    expect(report.fix).toMatchObject({ updated: ["extensions"], changed: [], stillBehind: true })
    expect(report.checks.find((entry) => entry.name === "packages")?.status).toBe("fail")
  })

  test("a failed pi list with differing plans and a failed repair is not success, in doctor and in the provision gate step", async () => {
    const failing = () => recorder({ ok: false, machine: "builder", error: "pi.extensions: pi update --extensions failed" })
    const listFails = (text: string) => text.replace(/pkg\t.*\n/, "").replace("probe_done\t1\n", "pi_list\tfailed\nprobe_done\t1\n")
    const remote: Transport = { machine: "builder", run: async () => ok(listFails(probeText({ version: "1.9.0", hash: "h0" }))) }
    const report = await doctor({ machine: "builder", fix: true }, remote, homeFake(), { update: failing().update })
    expect(report.fix?.error).toBe("pi.extensions: pi update --extensions failed")
    expect(report.ok).toBe(false)
    const step = await gateStep(remote, homeFake(), "/p", undefined, failing().update)
    expect(step.fix?.error).toBe("pi.extensions: pi update --extensions failed")
    expect(step.ok).toBe(false)
  })

  test("a failed update keeps the first probe and reports the error", async () => {
    const updates = recorder({ ok: false, machine: "builder", error: "pi.extensions: pi update --extensions failed" })
    const report = await doctor({ machine: "builder", fix: true }, machineFake([{ version: "1.9.0" }]), homeFake(), { update: updates.update })
    expect(report.fix?.error).toBe("pi.extensions: pi update --extensions failed")
    expect(report.ok).toBe(false)
  })

  test("when only home is behind, nothing is updated and the user is told to update home", async () => {
    const updates = recorder()
    const report = await doctor({ machine: "builder", fix: true }, machineFake([{ version: "2.1.0" }]), homeFake(), {
      update: updates.update,
    })
    expect(updates.calls).toEqual([])
    expect(report.fix?.homeBehind).toContain("pi update --extensions")
    expect(report.fix?.homeBehind).toContain("/reload")
    expect(report.checks.find((entry) => entry.name === "packages")?.detail).toContain("home is behind")
  })

  test("without fix nothing is updated", async () => {
    const updates = recorder()
    const report = await doctor({ machine: "builder" }, machineFake([{ version: "1.9.0" }]), homeFake(), { update: updates.update })
    expect(updates.calls).toEqual([])
    expect(report.fix).toBeUndefined()
  })

  test("the provision gate step runs the same update", async () => {
    const updates = recorder()
    const step = await gateStep(machineFake([{ version: "1.9.0" }, {}]), homeFake(), "/p", undefined, updates.update)
    expect(updates.calls).toEqual([false])
    expect(step.ok).toBe(true)
    expect(step.fix?.changed.map((entry) => entry.name)).toEqual(["packages", "child-gates"])
  })

  test("placed lanes count against the load limit", async () => {
    const report = await doctor({ machine: "builder", lanes: 3 }, machineFake([{ load: "1" }]), homeFake())
    expect(report.checks.find((entry) => entry.name === "load")).toMatchObject({ status: "fail" })
    const roomy = await doctor({ machine: "builder", lanes: 3, cpusPerLane: 1 }, machineFake([{ load: "1" }]), homeFake())
    expect(roomy.checks.find((entry) => entry.name === "load")?.status).toBe("pass")
  })
})

describe("gate plan transport", () => {
  test("the exact bytes are parsed: a raw control character inside a JSON string stays invalid", () => {
    const good = '{"packages":[],"extensions":[],"settingsKey":true}'
    expect(decodePlanHex(Buffer.from(good).toString("hex"))).toBe(good)
    expect(decodePlanHex("abc")).toBeUndefined()
    expect(decodePlanHex("zz")).toBeUndefined()
    expect(decodePlanHex("ff")).toBeUndefined()
    const tabbed = '{"packages":[{"source":"npm:g\tates","version":"1"}],"extensions":[],"settingsKey":true}'
    expect(parsed({ plan: tabbed }).gatePlan).toEqual({ state: "invalid", detail: "child-gates-plan output is not a gate plan" })
    const pretty = '{\n\t"packages": [],\n\t"extensions": [],\n\t"settingsKey": false\n}\n'
    expect(parsed({ plan: pretty }).gatePlan.state).toBe("valid")
  })
})

describe("machine settings", () => {
  const base = { label: "builder", id: "m-1", saved: ["builder", "m-1"] }

  test("flags a missing cwd with the entry to add, and entries for labels Herdr has not saved", () => {
    expect(machineSettingsCheck({ ...base, placement: { cwd: "/srv/r", keys: ["builder"] } }).status).toBe("pass")
    const missing = machineSettingsCheck({ ...base, placement: { keys: ["local"] } })
    expect(missing).toMatchObject({ status: "warn" })
    expect(missing.detail).toContain("no subagents.machines.builder.cwd; remote-workers never writes settings")
    expect(missing.detail).toContain(JSON.stringify(cwdSuggestion("builder", "<clone path>")))
    expect(missing.detail).not.toContain("local")
    const orphan = machineSettingsCheck({ ...base, placement: { cwd: "/r", keys: ["builder", "old"] } })
    expect(orphan.detail).toBe("subagents.machines entries for labels Herdr has not saved: old")
    expect(machineSettingsCheck({ ...base, placement: { error: "bad file", keys: [] } }).detail).toBe("bad file")
    const unsaved = machineSettingsCheck({ ...base, saved: ["other"], placement: { cwd: "/r", keys: ["builder"] } })
    expect(unsaved.detail).toContain("builder is an hc machine but not a Herdr saved machine")
    const unread = machineSettingsCheck({ label: "builder", herdrError: "no server", placement: { cwd: "/r", keys: [] } })
    expect(unread).toMatchObject({ status: "warn", detail: "cannot check pi-subagents placement: no server" })
  })

  test("reads the cwd as pi-subagents placement does: key order per file, project over user, parent project dirs", () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-workers-settings-"))
    try {
      const user = join(dir, "user.json")
      const repo = join(dir, "repo")
      mkdirSync(join(repo, ".pi"), { recursive: true })
      mkdirSync(join(repo, "sub", "deep"), { recursive: true })
      const project = join(repo, ".pi", "settings.json")
      expect(projectSettingsPath(join(repo, "sub", "deep"))).toBe(join(repo, "sub", "deep", ".pi", "settings.json"))
      writeFileSync(project, "{}")
      expect(projectSettingsPath(join(repo, "sub", "deep"))).toBe(project)

      writeFileSync(user, JSON.stringify({ subagents: { machines: { builder: { cwd: "/u-label" }, "m-1": { cwd: "/u-id" } } } }))
      writeFileSync(project, JSON.stringify({ subagents: { machines: { "m-1": { cwd: "/p-id" }, other: { cwd: "/o" } } } }))
      const keys = ["builder", "builder", "m-1"]
      // The project file holds only the id; it still wins over the user file's label.
      expect(placementCwd({ user, project }, keys)).toEqual({ cwd: "/p-id", keys: ["builder", "m-1", "other"] })
      // Within one file the first present key wins: the requested id before the label.
      expect(placementCwd({ user, project: join(dir, "none.json") }, ["m-1", "builder", "m-1"]).cwd).toBe("/u-id")
      expect(placementCwd({ user, project: join(dir, "none.json") }, keys).cwd).toBe("/u-label")
      expect(placementCwd({ user: join(dir, "x.json"), project: join(dir, "y.json") }, keys)).toEqual({ keys: [] })

      writeFileSync(project, "not json")
      expect(placementCwd({ user, project }, keys).error).toContain("cannot read")
      writeFileSync(project, JSON.stringify({ subagents: { machines: { builder: { cwd: "" } } } }))
      expect(placementCwd({ user, project }, keys).error).toContain("not a non-empty string")
      writeFileSync(project, JSON.stringify({ subagents: { machines: [] } }))
      expect(placementCwd({ user, project }, keys).error).toContain("not an object")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("environment checks", () => {
  const statuses = async (rows: string[][] | undefined) => {
    const report = await doctor({ machine: "builder" }, machineFake([{ rows }]), homeFake())
    return { report, by: Object.fromEntries(report.checks.map((entry) => [entry.name, entry.status])) }
  }

  test("a probe that reports nothing skips every one and the report stays ok", async () => {
    const { report, by } = await statuses(undefined)
    expect([by["beads-server-mode"], by.dolt, by.gitlab, by.sccache]).toEqual(["skip", "skip", "skip", "skip"])
    expect(report.ok).toBe(true)
  })

  test("healthy facts pass", async () => {
    const { report, by } = await statuses([
      ["beads_server_mode", "1"],
      ["dolt_server", "reachable", "10.0.0.1:3307"],
      ["gitlab_push", "ok"],
      ["sccache", "yes"],
    ])
    expect([by["beads-server-mode"], by.dolt, by.gitlab, by.sccache]).toEqual(["pass", "pass", "pass", "pass"])
    expect(report.checks.find((entry) => entry.name === "beads-server-mode")?.detail).toBe("BEADS_DOLT_SERVER_MODE=1")
    expect(report.ok).toBe(true)
  })

  test("problems warn, never fail, and keep ok true", async () => {
    const { report, by } = await statuses([
      ["beads_server_mode", ""],
      ["dolt_server", "unreachable", "10.0.0.1:3307"],
      ["gitlab_push", "failed"],
      ["sccache", "no"],
    ])
    expect([by["beads-server-mode"], by.dolt, by.gitlab, by.sccache]).toEqual(["skip", "warn", "warn", "warn"])
    expect(report.checks.find((entry) => entry.name === "dolt")?.detail).toContain("10.0.0.1:3307")
    expect(report.ok).toBe(true)
  })

  test("unconfigured, unchecked and unavailable skip", async () => {
    expect((await statuses([["dolt_server", "unconfigured"]])).by.dolt).toBe("skip")
    expect((await statuses([["dolt_server", "unchecked", "h:1"]])).by.dolt).toBe("skip")
    expect((await statuses([["gitlab_push", "unavailable"]])).by.gitlab).toBe("skip")
    expect((await statuses([["gitlab_push", "unbounded"]])).by.gitlab).toBe("skip")
    expect((await statuses([["dolt_server", "unbounded", "h:1"]])).by.dolt).toBe("skip")
  })

  test("an unreached machine skips them", async () => {
    const report = await doctor({ machine: "builder" }, "no such machine", homeFake())
    expect(report.ok).toBe(false)
    for (const name of ["beads-server-mode", "dolt", "gitlab", "sccache"]) expect(report.checks.find((entry) => entry.name === name)?.status).toBe("skip")
  })
})

describe("pickMachine", () => {
  test("ranks by spare CPU after load and placed lanes, rejecting full disks and overloads", () => {
    const pick = pickMachine(
      [
        { machine: "a", probe: parsed({ load: "1", cpus: "8" }) },
        { machine: "b", probe: parsed({ load: "0", cpus: "16" }) },
        { machine: "c", probe: parsed({ diskGiB: 1 }) },
        { machine: "d", probe: parsed({ load: "6", cpus: "8" }) },
        { machine: "e", error: "unreachable" },
      ],
      { lanes: { b: 4 } },
    )
    expect(pick.machine).toBe("a")
    expect(pick.ranked.map((entry) => [entry.machine, entry.headroomCpus])).toEqual([
      ["a", 3.4],
      ["b", 2.8],
    ])
    expect(pick.rejected.map((entry) => entry.machine)).toEqual(["c", "d", "e"])
    expect(pickMachine([{ machine: "d", probe: parsed({ load: "6", cpus: "8" }) }], { maxLoadPerCpu: 1 }).machine).toBe("d")
    expect(pickMachine([]).machine).toBeUndefined()
  })

  test("arch keeps hosts of that architecture, normalising x86_64/amd64 and aarch64/arm64", () => {
    const hosts = [
      { machine: "intel", probe: parsed({ arch: "x86_64" }) },
      { machine: "amd", probe: parsed({ arch: "amd64" }) },
      { machine: "mac", probe: parsed({ arch: "arm64" }) },
      { machine: "graviton", probe: parsed({ arch: "aarch64" }) },
      { machine: "unknown", probe: parsed() },
    ]
    const arm = pickMachine(hosts, { arch: "aarch64" })
    expect(arm.ranked.map((entry) => entry.machine)).toEqual(["graviton", "mac"])
    expect(arm.rejected).toEqual([
      { machine: "intel", reason: "arch" },
      { machine: "amd", reason: "arch" },
      { machine: "unknown", reason: "arch" },
    ])
    expect(pickMachine(hosts, { arch: "AMD64" }).ranked.map((entry) => entry.machine)).toEqual(["amd", "intel"])
    expect(pickMachine(hosts).ranked).toHaveLength(5)
  })

  test("a blank or whitespace-only arch is rejected, not treated as unfiltered", () => {
    const hosts = [{ machine: "intel", probe: parsed({ arch: "x86_64" }) }]
    for (const arch of ["", "   ", "\t"]) {
      const pick = pickMachine(hosts, { arch })
      expect(pick.ranked).toEqual([])
      expect(pick.rejected).toEqual([{ machine: "intel", reason: expect.stringContaining("arch must not be blank") }])
    }
    expect(pickMachine(hosts, {}).ranked).toHaveLength(1)
  })

  test("equal headroom prefers the host with fewer placed lanes, then the name", () => {
    const tied = pickMachine(
      [
        { machine: "a", probe: parsed({ load: "0", cpus: "10.5" }) },
        { machine: "b", probe: parsed({ load: "0", cpus: "8" }) },
      ],
      { lanes: { a: 1 } },
    )
    expect(tied.ranked.map((entry) => [entry.machine, entry.headroomCpus, entry.lanes])).toEqual([
      ["b", 4.4, 0],
      ["a", 4.4, 1],
    ])
    const even = [
      { machine: "b", probe: parsed() },
      { machine: "a", probe: parsed() },
    ]
    expect(pickMachine(even).machine).toBe("a")
    expect(pickMachine(even, { lanes: { a: 1 } }).machine).toBe("b")
  })

  test("lanes are read from own properties only, and invalid limits reject every machine", () => {
    const busy = parsed({ load: "6", cpus: "8" })
    expect(pickMachine([{ machine: "constructor", probe: busy }], { lanes: {} }).machine).toBeUndefined()
    expect(pickMachine([{ machine: "toString", probe: parsed() }], { lanes: {} }).machine).toBe("toString")
    for (const options of [{ maxLoadPerCpu: Number.NaN }, { minFreeGiB: -1 }, { cpusPerLane: Number.POSITIVE_INFINITY }, { lanes: { a: 1.5 } }]) {
      const pick = pickMachine([{ machine: "a", probe: parsed() }], options)
      expect(pick.machine).toBeUndefined()
      expect(pick.rejected[0]?.reason).toContain("must be")
    }
  })
})

describe("remoteLeafPreamble", () => {
  test("states the machine, the DELEGATE brokering, the briefs rule and the optional worktree and bead", () => {
    const text = remoteLeafPreamble({ machine: "builder", worktree: "~/remote-workers/r.worktrees/feat", bead: "x-1" })
    expect(text).toStartWith('You run on the saved machine "builder"')
    expect(text).toContain('`contact_supervisor` once with `reason: "need_decision"`')
    expect(text).toContain("one `DELEGATE <agent>: <task>` line per helper")
    expect(text).toContain("`.git/agent-scratch/`")
    expect(text).toContain("- Your worktree: ~/remote-workers/r.worktrees/feat")
    expect(text).toContain("- Your bead: x-1.")
    expect(text).toEndWith("\n\n")
    expect(remoteLeafPreamble({ machine: "m" })).not.toContain("Your")
  })

  test("the skill's reference carries the same preamble", () => {
    const reference = readFileSync(join(import.meta.dir, "../common/skills/remote-workers/references/remote-leaf-preamble.md"), "utf8")
    expect(reference).toContain(remoteLeafPreamble({ machine: "<label>" }).trimEnd())
  })
})

describe("probe evidence (audit)", () => {
  const withLines = (...rows: string[]) => probeText().replace("probe_done\t1\n", `${rows.join("\n")}\nprobe_done\t1\n`)
  const clone = (...rows: string[]) => {
    const probe = parseProbe(withLines("clone\tpresent", ...rows))
    if (probe === undefined) throw new Error("fixture does not parse")
    return cloneCheck(probe, "/work/clone")
  }
  const good = ["clone_head\taaa", "clone_branch\tmain", "clone_default\tmain", "clone_upstream\taaa", "clone_dirty\t0"]
  const without = (key: string) => good.filter((row) => !row.startsWith(key))

  test("a clone with every readiness fact passes", () => {
    expect(clone(...good).status).toBe("pass")
  })

  test("a missing default branch is not a pass", () => {
    expect(clone(...without("clone_default")).status).toBe("fail")
  })

  test("a missing dirty count is not a clean clone", () => {
    const check = clone(...without("clone_dirty"))
    expect(check.status).toBe("fail")
    expect(check.detail).toContain("git status")
  })

  test("a failed pi list is a warned package check, not a skipped one", () => {
    const failed = parseProbe(withLines("pi_list\tfailed").replace(/pkg\t.*\n/, ""))
    const home = parsed()
    if (failed === undefined) throw new Error("fixture does not parse")
    const check = packagesCheck(home, failed)
    expect(check.status).toBe("warn")
    expect(check.detail).toContain("pi list failed")
    const homeFailed = packagesCheck({ ...failed, packages: new Map() }, parsed())
    expect(homeFailed.status).toBe("warn")
  })

  test("packageDrift reports nothing when either side's listing failed", () => {
    const failed = { ...parsed({ version: "9.9.9" }), piListFailed: true, packages: new Map<string, string>() }
    expect(packageDrift(parsed(), failed)).toEqual([])
    expect(packageDrift(failed, parsed())).toEqual([])
    expect(packageDrift(parsed({ version: "1.0.0" }), parsed({ version: "2.0.0" })).length).toBe(1)
  })

  test("a successful empty home list stays a skip", () => {
    const empty = parseProbe(withLines("pi_list\tok").replace(/pkg\t.*\n/, ""))
    if (empty === undefined) throw new Error("fixture does not parse")
    expect(packagesCheck(empty, parsed()).status).toBe("skip")
  })

  test("parseGatePlan reads the v2 plan child-gates-plan emits", () => {
    const v2 = JSON.stringify({
      version: 2,
      childGates: true,
      packages: [{ name: "npm:@srobroek/pi-x", version: "1.0.0", extensions: [{ id: "npm:@srobroek/pi-x-0", sha256: "ab" }], filteredOff: false }],
      missingPackages: [],
      brokenPackages: [],
      problemCount: 0,
    })
    const plan = parseGatePlan(v2)
    expect(plan?.settingsKey).toBe(true)
    expect(plan?.packages).toEqual([{ source: "npm:@srobroek/pi-x", version: "1.0.0", filteredOff: false }])
    expect(plan?.extensions).toEqual([{ source: "npm:@srobroek/pi-x", path: "npm:@srobroek/pi-x-0", sha256: "ab" }])
    expect(parseGatePlan(v2.replace('"childGates":true', '"childGates":"yes"'))).toBeUndefined()
  })

  test("a v2 plan keeps filteredOff and diffPlans compares it", () => {
    const plan = (filteredOff: boolean) =>
      parseGatePlan(JSON.stringify({ version: 2, childGates: true, packages: [{ name: "npm:x", version: "1", extensions: [], filteredOff }] }))
    const home = plan(false)
    const machine = plan(true)
    if (home === undefined || machine === undefined) throw new Error("fixture does not parse")
    expect(diffPlans(home, home)).toEqual([])
    expect(diffPlans(home, machine)).toEqual([{ kind: "package", name: "npm:x", field: "filteredOff", home: "false", machine: "true" }])
  })

  test("a v2 plan piped through the probe is valid", () => {
    const plan = JSON.stringify({ version: 2, childGates: true, packages: [], missingPackages: [], brokenPackages: [], problemCount: 0 })
    expect(parsed({ plan }).gatePlan.state).toBe("valid")
  })
})
