import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { UpdateResult } from "./commands.ts"
import { doctor, gateStep, machineSettingsCheck, type Probe, parseProbe, readProbe } from "./doctor.ts"
import { pickMachine } from "./pick.ts"
import { compareVersions, diffPlans, type GatePlan, parseGatePlan } from "./plan.ts"
import { remoteLeafPreamble } from "./preamble.ts"
import { readMachineSettings, writeMachineCwd } from "./settings.ts"
import type { RunResult, Transport } from "./transport.ts"

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" })


type ProbeShape = {
  pi?: string
  version?: string
  hash?: string
  /** The raw `gate_plan` line; default a valid plan of the package and file above. */
  plan?: string
  /** The `gate_plan_state` line; default `reported`. */
  planState?: string
  load?: string
  cpus?: string
  diskGiB?: number
  /** `host_name` and `machine_id`; default the machine's, `homeFake` uses home's. */
  host?: string
  id?: string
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
    ["gate_plan_state", state],
    ...(state === "reported" ? [["gate_plan", plan]] : []),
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
  return {
    calls,
    update: async (_transport: Transport, self: boolean) => {
      calls.push(self)
      return self && result.ok ? { ...result, updated: ["self", ...result.updated] } : result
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

  test("doctor fails the gate when either side's plan is unavailable or invalid", async () => {
    for (const planState of ["unavailable", "failed"]) {
      const report = await doctor({ machine: "builder" }, machineFake([{}]), homeFake({ planState }))
      expect(report.ok).toBe(false)
      expect(report.checks.find((entry) => entry.name === "child-gates")?.status).toBe("fail")
    }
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
        return ok(calls === 1 ? probeText({ hash: "h0" }) : cut)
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

describe("home identity", () => {
  test("a saved machine that is the home host, or of unknown identity, is never updated", async () => {
    for (const [shape, error] of [
      [{ hash: "h0", host: "home", id: "id-home" }, "identity.home:"],
      [{ hash: "h0", id: "id-home" }, "identity.home:"],
      [{ hash: "h0", id: "" }, "identity.unknown:"],
    ] as const) {
      const updates = recorder()
      const report = await doctor({ machine: "builder", fix: true }, machineFake([shape]), homeFake(), { update: updates.update })
      expect(updates.calls).toEqual([])
      expect(report.fix?.error).toStartWith(error)
      expect(report.ok).toBe(false)
    }
    const updates = recorder()
    const unknownHome = await doctor({ machine: "builder", fix: true }, machineFake([{ hash: "h0" }]), homeFake({ id: "" }), {
      update: updates.update,
    })
    expect(updates.calls).toEqual([])
    expect(unknownHome.fix?.error).toStartWith("identity.unknown:")
  })

  test("the provision gate step refuses the same way", async () => {
    const updates = recorder()
    const step = await gateStep(machineFake([{ hash: "h0", id: "id-home" }]), homeFake(), "/p", undefined, updates.update)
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

  test("a machine still behind after the update is reported and fails", async () => {
    const updates = recorder()
    const remote = machineFake([{ hash: "h0" }, { hash: "h0" }])
    const report = await doctor({ machine: "builder", fix: true }, remote, homeFake(), { update: updates.update })
    expect(updates.calls).toEqual([false])
    expect(report.ok).toBe(false)
    expect(report.fix).toMatchObject({ updated: ["extensions"], changed: [], stillBehind: true })
    expect(report.checks.find((entry) => entry.name === "child-gates")?.status).toBe("fail")
  })

  test("a failed update keeps the first probe and reports the error", async () => {
    const updates = recorder({ ok: false, machine: "builder", error: "pi.extensions: pi update --extensions failed" })
    const report = await doctor({ machine: "builder", fix: true }, machineFake([{ hash: "h0" }]), homeFake(), { update: updates.update })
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
    const report = await doctor({ machine: "builder" }, machineFake([{ hash: "h0" }]), homeFake(), { update: updates.update })
    expect(updates.calls).toEqual([])
    expect(report.fix).toBeUndefined()
  })

  test("the provision gate step runs the same update", async () => {
    const updates = recorder()
    const step = await gateStep(machineFake([{ hash: "h0" }, {}]), homeFake(), "/p", undefined, updates.update)
    expect(updates.calls).toEqual([false])
    expect(step.ok).toBe(true)
    expect(step.fix?.changed.map((entry) => entry.name)).toEqual(["child-gates"])
  })

  test("placed lanes count against the load limit", async () => {
    const report = await doctor({ machine: "builder", lanes: 3 }, machineFake([{ load: "1" }]), homeFake())
    expect(report.checks.find((entry) => entry.name === "load")).toMatchObject({ status: "fail" })
    const roomy = await doctor({ machine: "builder", lanes: 3, cpusPerLane: 1 }, machineFake([{ load: "1" }]), homeFake())
    expect(roomy.checks.find((entry) => entry.name === "load")?.status).toBe("pass")
  })
})

describe("machine settings", () => {
  test("flags a missing cwd and entries for labels Herdr has not saved", () => {
    const base = { label: "builder", id: "m-1", saved: ["builder", "m-1"], errors: [] }
    expect(machineSettingsCheck({ ...base, entries: new Map([["builder", "/srv/r"]]) }).status).toBe("pass")
    expect(machineSettingsCheck({ ...base, entries: new Map([["m-1", "/srv/r"]]) }).status).toBe("pass")
    const missing = machineSettingsCheck({ ...base, entries: new Map([["local", "/x"]]) })
    expect(missing).toMatchObject({ status: "warn" })
    expect(missing.detail).toContain("no subagents.machines.builder.cwd")
    expect(missing.detail).not.toContain("local")
    const orphan = machineSettingsCheck({ ...base, entries: new Map([["builder", "/r"], ["old", "/o"]]) })
    expect(orphan.detail).toBe("subagents.machines entries for labels Herdr has not saved: old")
  })

  test("writes under pi's settings lock, keeps the file mode and takes over only a stale lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "offload-lock-"))
    try {
      const file = join(dir, "settings.json")
      writeFileSync(file, "{}\n", { mode: 0o600 })
      chmodSync(file, 0o600)
      mkdirSync(`${file}.lock`)
      expect(writeMachineCwd(file, "builder", "/r")).toMatchObject({ status: "skipped", reason: expect.stringContaining("locked") })
      expect(readFileSync(file, "utf8")).toBe("{}\n")
      const old = new Date(Date.now() - 60_000)
      utimesSync(`${file}.lock`, old, old)
      expect(writeMachineCwd(file, "builder", "/r").status).toBe("written")
      expect(existsSync(`${file}.lock`)).toBe(false)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      const fresh = join(dir, "new", "settings.json")
      expect(writeMachineCwd(fresh, "builder", "/r").status).toBe("written")
      expect(statSync(fresh).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("reads user then project settings and writes a cwd once, keeping other keys and comments", () => {
    const dir = mkdtempSync(join(tmpdir(), "offload-settings-"))
    try {
      const user = join(dir, "user.json")
      const project = join(dir, "project.json")
      writeFileSync(user, '{\n  // mine\n  "theme": "dark",\n  "subagents": { "machines": { "spare": { "cwd": "/a" } } }\n}\n')
      writeFileSync(project, JSON.stringify({ subagents: { machines: { spare: { cwd: "/b" } } } }))
      expect([...readMachineSettings([user, project]).entries]).toEqual([["spare", "/b"]])
      expect(readMachineSettings([join(dir, "absent.json")]).entries.size).toBe(0)

      expect(writeMachineCwd(user, "builder", "/srv/r")).toEqual({ status: "written", path: user, cwd: "/srv/r" })
      const text = readFileSync(user, "utf8")
      expect(text).toContain("// mine")
      expect(text).toContain('"theme": "dark"')
      expect([...readMachineSettings([user]).entries]).toEqual([
        ["spare", "/a"],
        ["builder", "/srv/r"],
      ])
      expect(writeMachineCwd(user, "builder", "/srv/r").status).toBe("kept")
      expect(writeMachineCwd(user, "builder", "/elsewhere")).toMatchObject({ status: "skipped" })

      writeFileSync(project, "not json")
      expect(readMachineSettings([project]).errors).toHaveLength(1)
      expect(writeMachineCwd(project, "builder", "/r").status).toBe("skipped")
      expect(readFileSync(project, "utf8")).toBe("not json")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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
    const text = remoteLeafPreamble({ machine: "builder", worktree: "~/offload/r.worktrees/feat", bead: "x-1" })
    expect(text).toStartWith('You run on the saved machine "builder"')
    expect(text).toContain('`contact_supervisor` once with `reason: "need_decision"`')
    expect(text).toContain("one `DELEGATE <agent>: <task>` line per helper")
    expect(text).toContain("`.git/agent-scratch/`")
    expect(text).toContain("- Your worktree: ~/offload/r.worktrees/feat")
    expect(text).toContain("- Your bead: x-1.")
    expect(text).toEndWith("\n\n")
    expect(remoteLeafPreamble({ machine: "m" })).not.toContain("Your")
  })

  test("the skill's reference carries the same preamble", () => {
    const reference = readFileSync(join(import.meta.dir, "../common/skills/offload/references/remote-leaf-preamble.md"), "utf8")
    expect(reference).toContain(remoteLeafPreamble({ machine: "<label>" }).trimEnd())
  })
})
