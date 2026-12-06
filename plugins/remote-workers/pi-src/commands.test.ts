import { describe, expect, test } from "bun:test"
import {
  CLEANUP_SCRIPT,
  checkPath,
  checkRepoUrl,
  cleanup,
  GIT_PROTOCOLS,
  PROBE_SCRIPT,
  PROVISION_SCRIPT,
  provision,
  provisionPaths,
  repoName,
  updateMachine,
} from "./commands.ts"
import { compareProbes, doctor, type Probe, parseProbe } from "./doctor.ts"
import { approximatePlan } from "./plan.ts"
import type { RunResult, Transport } from "./transport.ts"

type Call = { script: string; args: readonly string[] }

/** A transport that answers each script with a canned result and records the calls. */
function fake(machine: string, answer: (call: Call) => RunResult): Transport & { calls: Call[] } {
  const calls: Call[] = []
  return {
    machine,
    calls,
    run: async (script, args) => {
      const call = { script, args }
      calls.push(call)
      return answer(call)
    },
  }
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" })
const lines = (...rows: string[][]) => `${rows.map((row) => row.join("\t")).join("\n")}\n`

const PROBE_HOME = lines(
  ["probe", "1"],
  ["pi", "1.7.0"],
  ["pkg", "user", "npm:pi-subagents", "0.90.0"],
  ["pkg", "user", "git:example.com/org/gates", "abc123"],
  ["ext", "git:example.com/org/gates", "plugins/child-gates/pi/extensions/child-gates.ts", "h1"],
  ["child_gates_settings", "yes"],
  ["disk_kb", String(50 * 1024 * 1024)],
  ["load", "0.5"],
  ["cpus", "8"],
  ["gate_plan_state", "reported"],
  [
    "gate_plan_hex",
    Buffer.from(
      JSON.stringify({
        packages: [{ source: "git:example.com/org/gates", commit: "abc123" }],
        extensions: [{ source: "git:example.com/org/gates", path: "plugins/child-gates/pi/extensions/child-gates.ts", sha256: "h1" }],
        settingsKey: true,
      }),
    ).toString("hex"),
  ],
  ["probe_done", "1"],
)

/** A probe whose valid gate plan is built from its extension files, as `child-gates-plan` would report it. */
function probe(overrides: Partial<Probe> = {}): Probe {
  const parsed = parseProbe(PROBE_HOME)
  if (parsed === undefined) throw new Error("fixture does not parse")
  const merged = { ...parsed, ...overrides }
  const approximation = approximatePlan(merged.packages, merged.extensions, merged.childGatesSettings)
  return {
    ...merged,
    approximation,
    gatePlan: overrides.gatePlan ?? { state: "valid", plan: { ...approximation, origin: "child-gates-plan" } },
  }
}

describe("input checks", () => {
  test("paths must be absolute or under ~/, one line, without ..", () => {
    expect(checkPath("~/remote-workers/repo", "path")).toBeUndefined()
    expect(checkPath("/srv/repo", "path")).toBeUndefined()
    expect(checkPath("repo", "path")).toContain("absolute")
    expect(checkPath("~/a/../b", "path")).toContain("..")
    expect(checkPath("/a\nb", "path")).toContain("control")
  })

  test("repository names come from https and scp-style URLs", () => {
    expect(repoName("https://example.com/org/tool.git")).toBe("tool")
    expect(repoName("git@example.com:org/tool")).toBe("tool")
    expect(repoName("https://example.com/org/tool/")).toBe("tool")
    expect(repoName("https://example.com/")).toBe("example.com")
    expect(checkRepoUrl("--upload-pack=x")).toContain("does not start with -")
    expect(checkRepoUrl("https://example.com/a b")).toBeDefined()
  })

  test("only https, ssh and file transports are accepted", () => {
    for (const url of ["https://example.com/o/r.git", "ssh://git@example.com/o/r", "git@example.com:o/r.git", "example.com:o/r", "file:///srv/r.git", "/srv/r.git"])
      expect({ url, problem: checkRepoUrl(url) }).toEqual({ url, problem: undefined })
    for (const url of ["ext::sh -c touch% /tmp/x", "ext::ssh", "fd::3", "git://example.com/o/r", "http://example.com/o/r", "HTTP://example.com/r", "foo::https://example.com/r", "./r.git", "a/b:c/r"])
      expect(checkRepoUrl(url)).toBeDefined()
  })

  test("the scripts allow the same transports whatever git config rewrites to", () => {
    for (const script of [PROVISION_SCRIPT, PROBE_SCRIPT]) expect(script).toContain(`export GIT_ALLOW_PROTOCOL=${GIT_PROTOCOLS.join(":")}`)
  })

  test("provision defaults to ~/remote-workers/<repo>, and the worktree root is always <path>.worktrees", () => {
    expect(provisionPaths({ machine: "m", repoUrl: "https://example.com/org/tool.git" })).toEqual({
      path: "~/remote-workers/tool",
      worktreeRoot: "~/remote-workers/tool.worktrees",
    })
    expect(provisionPaths({ machine: "m", repoUrl: "https://example.com/org/tool", path: "/srv/t/" })).toEqual({
      path: "/srv/t",
      worktreeRoot: "/srv/t.worktrees",
    })
    expect(provisionPaths({ machine: "m", repoUrl: "https://example.com/org/tool", path: "rel" })).toContain("absolute")
  })
})

describe("provision", () => {
  test("runs the provision script with the URL, path and worktree root, and parses the result", async () => {
    const transport = fake("box", () =>
      ok(
        lines(
          ["path", "/home/u/remote-workers/tool"],
          ["action", "cloned"],
          ["setup", "mise"],
          ["setup", "bun"],
          ["beads", "bootstrapped"],
          ["warn", "clone.branch: left as it is"],
          ["worktree_root", "/home/u/remote-workers/tool.worktrees"],
          ["ok"],
        ),
      ),
    )
    const result = await provision({ machine: "box", repoUrl: "https://example.com/org/tool.git" }, transport)
    expect(transport.calls).toEqual([
      { script: PROVISION_SCRIPT, args: ["https://example.com/org/tool.git", "~/remote-workers/tool", "~/remote-workers/tool.worktrees"] },
    ])
    expect(result).toEqual({
      ok: true,
      machine: "box",
      path: "/home/u/remote-workers/tool",
      worktreeRoot: "/home/u/remote-workers/tool.worktrees",
      actions: ["cloned"],
      setup: ["mise", "bun"],
      beads: true,
      warnings: ["clone.branch: left as it is"],
    })
  })

  test("a warning about the run's terminal is carried into the provision and update results", async () => {
    const warning = "the terminal t1 had exited on its own but could not be confirmed removed (rm failed: busy)"
    const provisioned = await provision(
      { machine: "box", repoUrl: "https://example.com/o/r" },
      fake("box", () => ({ ...ok(lines(["path", "/p"], ["ok"])), cleanupWarning: warning })),
    )
    expect(provisioned).toMatchObject({ ok: true, cleanupWarning: warning })
    const request = { self: false, expected: { hostName: "h", machineId: "m" }, home: { hostName: "x", machineId: "y" } }
    const updated = await updateMachine(
      fake("box", () => ({ ...ok(lines(["updated", "pkg"], ["ok"])), cleanupWarning: warning })),
      request,
    )
    expect(updated).toEqual({ ok: true, machine: "box", updated: ["pkg"], cleanupWarning: warning })
    const failed = await provision(
      { machine: "box", repoUrl: "https://example.com/o/r" },
      fake("box", () => ({ code: 1, stdout: lines(["fail", "x"]), stderr: "", cleanupWarning: warning })),
    )
    expect(failed).toMatchObject({ ok: false, cleanupWarning: warning })
  })

  test("reports the script's fail line and the stderr tail", async () => {
    const transport = fake("box", () => ({
      code: 1,
      stdout: lines(["path", "/p"], ["fail", "clone.origin: the clone's origin is another repository"]),
      stderr: "noise\nlast words\n",
    }))
    const result = await provision({ machine: "box", repoUrl: "https://example.com/o/r" }, transport)
    expect(result).toEqual({
      ok: false,
      machine: "box",
      error: "clone.origin: the clone's origin is another repository",
      stderr: ["noise", "last words"],
    })
  })

  test("a run that ends without ok is a failure even with exit 0", async () => {
    const transport = fake("box", () => ok(lines(["path", "/p"])))
    const result = await provision({ machine: "box", repoUrl: "https://example.com/o/r" }, transport)
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toBe("transport: exit 0")
  })

  test("a transport error is reported as such", async () => {
    const transport = fake("box", () => ({ code: null, stdout: "", stderr: "", error: "timed out after 5 ms" }))
    const result = await provision({ machine: "box", repoUrl: "https://example.com/o/r" }, transport)
    expect(result.ok === false && result.error).toBe("transport: timed out after 5 ms")
  })

  test("invalid input never reaches the machine", async () => {
    const transport = fake("box", () => ok("ok\n"))
    const result = await provision({ machine: "box", repoUrl: "-oProxyCommand=x" }, transport)
    expect(result.ok).toBe(false)
    expect(transport.calls).toHaveLength(0)
  })
})

describe("cleanup", () => {
  test("removed and absent are both success", async () => {
    const removed = fake("box", () => ok(lines(["path", "/w/feat"], ["branch", "feat"], ["state", "removed"], ["ok"])))
    expect(await cleanup({ machine: "box", worktree: "/w/feat" }, "/c", removed)).toEqual({
      ok: true,
      machine: "box",
      path: "/w/feat",
      state: "removed",
      branch: "feat",
    })
    expect(removed.calls).toEqual([{ script: CLEANUP_SCRIPT, args: ["/w/feat", "/c"] }])
    const absent = fake("box", () => ok(lines(["path", "/w/feat"], ["state", "absent"], ["ok"])))
    expect(await cleanup({ machine: "box", worktree: "/w/feat" }, "/c", absent)).toEqual({
      ok: true,
      machine: "box",
      path: "/w/feat",
      state: "absent",
    })
  })

  test("a refusal keeps the script's reason", async () => {
    const transport = fake("box", () => ({ code: 1, stdout: lines(["path", "/w"], ["fail", "worktree.dirty: 2 changed"]), stderr: "" }))
    expect(await cleanup({ machine: "box", worktree: "/w" }, "/c", transport)).toEqual({
      ok: false,
      machine: "box",
      error: "worktree.dirty: 2 changed",
    })
  })

  test("a relative worktree path or no configured clone is refused before the machine is reached", async () => {
    const transport = fake("box", () => ok("ok\n"))
    const result = await cleanup({ machine: "box", worktree: "feat" }, "/c", transport)
    expect(result.ok).toBe(false)
    const unset = await cleanup({ machine: "box", worktree: "/w/feat" }, undefined, transport)
    expect(unset.ok === false && unset.error).toStartWith("confine.clone:")
    expect(transport.calls).toHaveLength(0)
  })
})

describe("parseProbe", () => {
  test("reads packages, extensions, settings, disk, load and clone", () => {
    const parsed = parseProbe(
      PROBE_HOME +
        lines(
          ["clone", "present"],
          ["clone_head", "aaa"],
          ["clone_branch", "main"],
          ["clone_default", "main"],
          ["clone_upstream", "aaa"],
          ["clone_dirty", "0"],
        ),
    )
    expect(parsed?.pi).toBe("1.7.0")
    expect([...(parsed?.packages ?? [])]).toEqual([
      ["user npm:pi-subagents", "0.90.0"],
      ["user git:example.com/org/gates", "abc123"],
    ])
    expect(parsed?.extensions.get("git:example.com/org/gates\tplugins/child-gates/pi/extensions/child-gates.ts")).toBe("h1")
    expect(parsed?.childGatesSettings).toBe(true)
    expect(parsed?.diskKb).toBe(50 * 1024 * 1024)
    expect(parsed?.clone).toEqual({ head: "aaa", branch: "main", defaultBranch: "main", upstream: "aaa", dirty: 0 })
  })

  test("output without the probe marker is not a probe", () => {
    expect(parseProbe("bash: pi: not found\n")).toBeUndefined()
  })
})

describe("compareProbes", () => {
  const status = (checks: ReturnType<typeof compareProbes>) => Object.fromEntries(checks.map((c) => [c.name, c.status]))

  test("equal machines pass, and the clone is skipped without a path", () => {
    expect(status(compareProbes(probe(), probe()))).toEqual({
      reach: "pass",
      pi: "pass",
      packages: "pass",
      "child-gates": "pass",
      clone: "skip",
      disk: "pass",
      load: "pass",
      "beads-server-mode": "skip",
      dolt: "skip",
      gitlab: "skip",
      sccache: "skip",
    })
  })

  test("a different pi, a missing package and a different commit fail", () => {
    const remote = probe({ pi: "1.6.0", packages: new Map([["user git:example.com/org/gates", "def456"]]) })
    const checks = compareProbes(probe(), remote)
    expect(status(checks).pi).toBe("fail")
    const packages = checks.find((c) => c.name === "packages")
    expect(packages?.status).toBe("fail")
    expect(packages?.detail).toContain("user npm:pi-subagents: missing")
    expect(packages?.detail).toContain("user git:example.com/org/gates: home abc123, machine def456")
  })

  test("extra packages on the machine are allowed", () => {
    const remote = probe({ packages: new Map([...probe().packages, ["user npm:extra", "1.0.0"]]) })
    expect(status(compareProbes(probe(), remote)).packages).toBe("pass")
  })

  test("child-gates warns on a different hash, a missing file or a missing settings key", () => {
    const key = "git:example.com/org/gates\tplugins/child-gates/pi/extensions/child-gates.ts"
    const hash = compareProbes(probe(), probe({ extensions: new Map([[key, "h2"]]) })).find((c) => c.name === "child-gates")
    expect(hash?.status).toBe("warn")
    expect(hash?.detail).toContain("sha256 home h1, machine h2")
    const missing = compareProbes(probe(), probe({ extensions: new Map() })).find((c) => c.name === "child-gates")
    expect(missing?.detail).toContain("missing")
    const settings = compareProbes(probe(), probe({ childGatesSettings: false })).find((c) => c.name === "child-gates")
    expect(settings?.detail).toContain("settings")
  })

  test("a valid empty plan on both sides passes", () => {
    const empty = probe({ extensions: new Map(), childGatesSettings: false })
    expect(status(compareProbes(empty, empty))["child-gates"]).toBe("pass")
  })

  test("an unavailable or invalid plan only warns even when the approximation matches", () => {
    const unavailable = probe({ gatePlan: { state: "unavailable" } })
    const home = compareProbes(unavailable, probe()).find((c) => c.name === "child-gates")
    expect(home?.status).toBe("warn")
    expect(home?.detail).toContain("home: child-gates-plan is not on the PATH")
    expect(home?.detail).toContain("approximation (diagnostic only): no differences")
    const invalid = probe({ gatePlan: { state: "invalid", detail: "child-gates-plan exited nonzero" } })
    const machine = compareProbes(probe(), invalid).find((c) => c.name === "child-gates")
    expect(machine?.status).toBe("warn")
    expect(machine?.detail).toContain("machine: child-gates-plan exited nonzero")
  })

  test("no plan command on either side is skipped, not a failure", () => {
    const none = probe({ gatePlan: { state: "unavailable" } })
    expect(status(compareProbes(none, none))["child-gates"]).toBe("skip")
  })

  test("the clone must exist, be clean, on its default branch and at origin HEAD", () => {
    const clone = { head: "aaa", branch: "main", defaultBranch: "main", upstream: "aaa", dirty: 0 }
    const run = (value: Probe["clone"]) => compareProbes(probe(), probe({ clone: value }), { path: "/p" }).find((c) => c.name === "clone")
    expect(run(clone)?.status).toBe("pass")
    expect(run("absent")?.detail).toContain("remote_workers_provision")
    expect(run({ ...clone, dirty: 2 })?.detail).toContain("2 changed paths")
    expect(run({ ...clone, branch: "feat" })?.detail).toContain("on feat, not main")
    expect(run({ ...clone, upstream: "bbb" })?.status).toBe("fail")
    expect(run({ ...clone, upstream: "" })?.detail).toContain("origin HEAD")
  })

  test("disk and load use the limits", () => {
    const low = probe({ diskKb: 1024 * 1024, load: 8, cpus: 4 })
    const checks = status(compareProbes(probe(), low))
    expect(checks.disk).toBe("fail")
    expect(checks.load).toBe("fail")
    expect(status(compareProbes(probe(), low, { minFreeGiB: 1, maxLoadPerCpu: 2 }))).toMatchObject({ disk: "pass", load: "pass" })
    expect(status(compareProbes(probe(), probe({ cpus: undefined }))).load).toBe("fail")
  })
})

describe("doctor", () => {
  test("probes both sides with the probe script and reports every check", async () => {
    const remote = fake("box", () => ok(PROBE_HOME))
    const home = fake("home", () => ok(PROBE_HOME))
    const report = await doctor({ machine: "box" }, remote, home)
    expect(remote.calls).toEqual([{ script: PROBE_SCRIPT, args: [""] }])
    expect(home.calls).toEqual([{ script: PROBE_SCRIPT, args: [""] }])
    expect(report.ok).toBe(true)
    expect(report.checks.map((c) => c.name)).toEqual(["reach", "pi", "packages", "child-gates", "clone", "disk", "load", "beads-server-mode", "dolt", "gitlab", "sccache", "machine-settings"])
  })

  test("an unreachable machine fails reach and skips the rest", async () => {
    const report = await doctor({ machine: "box" }, "machine \"box\" is not an hc machine", fake("home", () => ok(PROBE_HOME)))
    expect(report.ok).toBe(false)
    expect(report.checks[0]).toEqual({ name: "reach", status: "fail", detail: 'machine "box" is not an hc machine' })
    expect(report.checks.slice(1).every((c) => c.status === "skip")).toBe(true)
  })

  test("a probe that does not run fails reach with the transport error", async () => {
    const remote = fake("box", () => ({ code: 255, stdout: "", stderr: "Host key verification failed.\n" }))
    const report = await doctor({ machine: "box", path: "/p" }, remote, fake("home", () => ok(PROBE_HOME)))
    expect(report.checks[0]?.detail).toContain("Host key verification failed.")
    expect(report.path).toBe("/p")
  })

  test("a failed home probe fails the compared checks but keeps the machine's own", async () => {
    const report = await doctor({ machine: "box" }, fake("box", () => ok(PROBE_HOME)), fake("home", () => ({ code: 127, stdout: "", stderr: "" })))
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c.status]))
    expect(byName).toMatchObject({ reach: "pass", pi: "fail", packages: "fail", "child-gates": "warn", disk: "pass", load: "pass" })
  })

  test("a bad path is refused before either probe runs", async () => {
    const remote = fake("box", () => ok(PROBE_HOME))
    const report = await doctor({ machine: "box", path: "relative" }, remote, fake("home", () => ok(PROBE_HOME)))
    expect(report.ok).toBe(false)
    expect(remote.calls).toHaveLength(0)
  })
})
