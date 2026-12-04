// Mirrors common/skills/beads-guide/test_preflight.py case for case (the first fifteen
// tests), then covers the report the pi tool returns.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import {
  BOOTSTRAP_FIX,
  CHECK_IDS,
  type CommandResult,
  checkActorIdentity,
  checkBdAvailable,
  checkReadyWork,
  checkReleaseSlices,
  checkRemoteSync,
  checkStaleLeases,
  checkStoreReachable,
  commandResult,
  DEFAULT_TIMEOUT_SECONDS,
  httpsRemote,
  INIT_FIX,
  isSshRemote,
  optionsError,
  type PreflightDeps,
  pathRemedy,
  REMOTE_FIX,
  remoteRewrite,
  runBd,
  runPreflight,
  systemDeps,
} from "./preflight.ts"

// The stub-process tests start a 2 s stub twice and a UTF-8 stub once; together they measured
// 3.9 s on an idle machine, so the 5 s default leaves no room for a loaded one.
setDefaultTimeout(30_000)

const root = mkdtempSync(join(tmpdir(), "beads-preflight-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Deps whose commands answer from `answer`; `bd` resolves unless `which` says otherwise. */
function fake(answer: (command: readonly string[]) => CommandResult, overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  return { env: {}, which: () => "/usr/bin/bd", run: async (command) => answer(command), ...overrides }
}

const always = (result: CommandResult) => fake(() => result)

/** A directory with a `bd` stub running `script`, and deps that run real commands from it. */
function stubDeps(name: string, script: string): PreflightDeps {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeExecutable(join(dir, "bd"), script)
  return systemDeps({ PATH: `${dir}:${process.env.PATH ?? ""}` }, dir)
}

describe("beads preflight, as test_preflight.py", () => {
  test("missing bd remedy keeps the path outside single quotes", async () => {
    const outcome = await checkBdAvailable({}, fake(() => commandResult(0, "", ""), { which: () => null }))
    expect(outcome.status).toBe("fail")
    const remedy = (outcome.fix ?? "").replace("<directory-containing-bd>", "/opt/bd")
    const expanded = Bun.spawnSync(["/bin/sh", "-c", `${remedy}; printf %s "$PATH"`], { env: { PATH: "/usr/bin" } })
    expect(expanded.stdout.toString()).toBe("/opt/bd:/usr/bin")
  })

  test("path remedy quotes the directory and expands PATH", () => {
    expect(pathRemedy("/opt/my tools/bin")).toBe(`export PATH='/opt/my tools/bin'":$PATH"`)
    expect(pathRemedy("/usr/local/bin")).toBe('export PATH=/usr/local/bin":$PATH"')
  })

  test("invalid UTF-8 command output is replaced", async () => {
    const result = await runBd(["--version"], 1, stubDeps("utf8", "printf '\\377\\376'\n"))
    expect(result.returncode).toBe(0)
    expect(result.stdout).toContain("\ufffd")
  })

  test("a missing database uses bootstrap when origin has Dolt data", async () => {
    const deps = fake((command) =>
      command[0] === "git"
        ? commandResult(0, "abc123\trefs/dolt/data\n", "", { command })
        : commandResult(1, "", "no beads database found", { command: ["bd", "info", "--json"] }),
    )
    const outcome = await checkStoreReachable({ timeoutSeconds: 1 }, deps)
    expect(outcome.fix).toBe(BOOTSTRAP_FIX)
    expect(outcome.detail).toContain("references/setup.md")
  })

  test("a missing database uses init when origin has no Dolt data", async () => {
    const deps = fake((command) =>
      command[0] === "git"
        ? commandResult(2, "", "fatal: No such remote 'origin'", { command })
        : commandResult(1, "", "no beads database found", { command: ["bd", "info", "--json"] }),
    )
    const outcome = await checkStoreReachable({ timeoutSeconds: 1 }, deps)
    expect(outcome.fix).toBe(INIT_FIX)
    expect(outcome.detail).toContain("confirm the git origin first")
    expect(outcome.detail).toContain("references/setup.md")
  })

  test("a missing database ready failure points to the store remedy", async () => {
    const outcome = await checkReadyWork({ timeoutSeconds: 1 }, always(commandResult(1, "", "no beads database found")))
    expect(outcome.fix).not.toBe("bd ready --json")
    expect(outcome.fix).toContain("store-reachable")
  })

  test("no remote warns with the add remedy", async () => {
    const outcome = await checkRemoteSync({ timeoutSeconds: 1 }, always(commandResult(0, "No remotes configured.\n", "")))
    expect(outcome.status).toBe("warn")
    expect(outcome.fix).toBe(REMOTE_FIX)
    expect(outcome.detail).toContain("bd dolt push exits 0 without pushing")
  })

  test("a git+ssh remote warns with the https rewrite", async () => {
    const deps = always(commandResult(0, "origin git+ssh://git@github.com/OWNER/REPO.git\n", ""))
    const outcome = await checkRemoteSync({ timeoutSeconds: 1 }, deps)
    expect(outcome.status).toBe("warn")
    expect(outcome.detail).toContain("origin (git+ssh://git@github.com/OWNER/REPO.git) uses ssh")
    expect(outcome.fix).toBe("bd dolt remote remove origin && bd dolt remote add origin git+https://github.com/OWNER/REPO.git")
  })

  test("a git+https remote passes", async () => {
    const deps = always(commandResult(0, "origin git+https://github.com/OWNER/REPO.git\n", ""))
    expect((await checkRemoteSync({ timeoutSeconds: 1 }, deps)).status).toBe("pass")
  })

  test("multiple https remotes pass", async () => {
    const deps = always(
      commandResult(0, "origin git+https://github.com/OWNER/REPO.git\nbackup git+https://example.test/ledger.git\n", ""),
    )
    expect((await checkRemoteSync({ timeoutSeconds: 1 }, deps)).status).toBe("pass")
  })

  test("one ssh remote among several warns for that remote alone", async () => {
    const deps = always(
      commandResult(0, "origin git+https://github.com/OWNER/REPO.git\nbackup git@example.test:team/ledger.git\n", ""),
    )
    const outcome = await checkRemoteSync({ timeoutSeconds: 1 }, deps)
    expect(outcome.status).toBe("warn")
    expect(outcome.fix).toBe("bd dolt remote remove backup && bd dolt remote add backup git+https://example.test/team/ledger.git")
  })

  test("a garbage remote line skips", async () => {
    expect((await checkRemoteSync({ timeoutSeconds: 1 }, always(commandResult(0, "this is garbage\n", "")))).status).toBe("skip")
  })

  test.each([
    ["git+ssh://git@github.com/OWNER/REPO.git", "git+https://github.com/OWNER/REPO.git"],
    ["git+ssh://example.test/ledger.git", "git+https://example.test/ledger.git"],
    ["git@example.test:team/ledger.git", "git+https://example.test/team/ledger.git"],
    ["ssh://git@[2001:db8::1]/team/ledger", "git+https://[2001:db8::1]/team/ledger"],
    ["git@[2001:db8::1]:team/ledger", "git+https://[2001:db8::1]/team/ledger"],
    ["ssh://git@example.test:2222/team/ledger", undefined],
    ["ssh://git@[2001:db8::1]:2222/team/ledger", undefined],
    ["git@example.test:team/a;b", undefined],
    ["git+ssh://example.test/team/../x", undefined],
    ["git+https://github.com/OWNER/REPO.git", undefined],
    ["https://user@example.test/ledger.git", undefined],
    ["file:///srv/ledger", undefined],
  ])("httpsRemote(%s)", (url, expected) => {
    expect(httpsRemote(url)).toBe(expected)
  })

  test.each([
    ["ssh://git@[2001:db8::1]:2222/team/ledger", true],
    ["git@example.test:team/a;b", true],
    ["git+ssh://x/y", true],
    ["git+https://github.com/OWNER/REPO.git", false],
    ["file:///srv/ledger", false],
  ])("isSshRemote(%s)", (url, expected) => {
    expect(isSshRemote(url)).toBe(expected)
  })

  test("an scp-style remote with any user warns with the rewrite", async () => {
    const outcome = await checkRemoteSync({ timeoutSeconds: 1 }, always(commandResult(0, "origin alice@example.test:team/ledger.git\n", "")))
    expect(outcome.status).toBe("warn")
    expect(outcome.fix).toBe("bd dolt remote remove origin && bd dolt remote add origin git+https://example.test/team/ledger.git")
  })

  test("an ssh remote with an ambiguous https form warns with no rewrite", async () => {
    const deps = always(commandResult(0, "origin ssh://git@[2001:db8::1]:2222/team/ledger\n", ""))
    const outcome = await checkRemoteSync({ timeoutSeconds: 1 }, deps)
    expect(outcome.status).toBe("warn")
    expect(outcome.fix).toBeNull()
    expect(outcome.detail).toContain("rewrite it by hand")
  })

  test("the rewrite quotes every argument", () => {
    expect(remoteRewrite([["origin", "git@h:o/r"]])).toBe("bd dolt remote remove origin && bd dolt remote add origin git+https://h/o/r")
    expect(remoteRewrite([["a~b", "git@h:o/r~x"]])).toBe("bd dolt remote remove 'a~b' && bd dolt remote add 'a~b' 'git+https://h/o/r~x'")
  })

  test("non-text ready output fails without throwing", async () => {
    const deps = always(commandResult(0, { ready: true } as unknown as string, "", { command: ["bd", "ready", "--json"] }))
    const outcome = await checkReadyWork({ timeoutSeconds: 1 }, deps)
    expect(outcome.status).toBe("fail")
    expect(outcome.detail).toContain("unparseable JSON")
  })

  test("non-text error output is bounded", async () => {
    const deps = always(commandResult(1, { stdout: true } as unknown as string, ["stderr"] as unknown as string))
    const outcome = await checkReadyWork({ timeoutSeconds: 1 }, deps)
    expect(outcome.status).toBe("fail")
    expect(outcome.detail).toContain("command exited 1")
  })

  test("arbitrary successful remote output does not pass", async () => {
    expect((await checkRemoteSync({ timeoutSeconds: 1 }, always(commandResult(0, "NOT A DOLT REMOTE LIST", "")))).status).not.toBe(
      "pass",
    )
  })

  test("a successful version without a semantic version fails", async () => {
    const outcome = await checkBdAvailable({ timeoutSeconds: 1 }, always(commandResult(0, "bd development build", "")))
    expect(outcome.status).toBe("fail")
    expect(outcome.detail).toContain("parseable semantic version")
  })

  test("the default bound outlasts a slow store while an injected bound still stops it", async () => {
    // A cold embedded store answers after 30-50 s, which the default must wait out. The Python
    // twin waits 8 s on its stub; this one answers after 2 s and checks the default directly.
    expect(DEFAULT_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(50)
    const deps = stubDeps("slow", "sleep 2\necho '[]'\n")
    const slow = await checkReadyWork({}, deps)
    const bounded = await checkReadyWork({ timeoutSeconds: 1 }, deps)
    expect(slow.status, slow.detail).toBe("pass")
    expect(bounded.status).toBe("warn")
    expect(bounded.detail).toContain("timed out after 1 seconds")
  })
})

describe("beads preflight report", () => {
  test("ok is false only when a check fails; warn and skip leave it true", async () => {
    const deps = fake(
      (command) => {
        const line = command.join(" ")
        if (line === "bd --version") return commandResult(0, "bd version 1.3.1 (c1c4b642a)\n", "")
        if (line === "bd info --json")
          return commandResult(0, JSON.stringify({ mode: "embedded", database_path: "/r/.beads/x", config: { issue_prefix: "r" } }), "")
        if (line === "bd ready --json") return commandResult(0, "[]", "")
        if (line === "bd dolt remote list") return commandResult(0, "No remotes configured.\n", "")
        if (line === "bd config get release.model --json") return commandResult(0, '{"key":"release.model","value":""}', "")
        return commandResult(1, "", "unexpected")
      },
      { env: { BD_ACTOR: "pi/root" } },
    )
    const report = await runPreflight({}, deps)
    expect(report.checks.map((check) => check.id)).toEqual([...CHECK_IDS])
    expect(report.checks.map((check) => check.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass", "skip", "warn", "skip"])
    expect(report.ok).toBe(true)
    expect(report.summary).toMatch(/^6 pass, 1 warn, 0 fail, 2 skip, elapsed \d+\.\d{2}s$/)
  })

  test("selecting the lease scan by id runs it", async () => {
    const deps = fake(
      (command) => {
        const line = command.join(" ")
        if (line === "bd list --help") return commandResult(0, "  --json\n  --limit int\n", "")
        return commandResult(
          0,
          JSON.stringify([
            { id: "r-1", assignee: "pi/x", lease_expires_at: "2026-01-01T00:00:00Z" },
            { id: "r-2", assignee: "pi/y", lease_expires_at: "2027-01-01T00:00:00Z" },
            { id: "r-3", lease_expires_at: "2026-01-01T00:00:00Z" },
          ]),
          "",
          { command },
        )
      },
      { now: () => new Date("2026-06-01T00:00:00Z") },
    )
    const report = await runPreflight({ only: ["no-stale-lease-on-open-work"] }, deps)
    expect(report.checks).toHaveLength(1)
    expect(report.checks[0]?.status).toBe("warn")
    expect(report.checks[0]?.detail).toBe(
      "stale assigned leases: r-1 (expired 2026-01-01T00:00:00Z); capped at 50 rows with --limit",
    )
    expect(await checkStaleLeases({}, deps)).toMatchObject({ status: "skip" })
  })

  test("the actor check reads the environment the checks run with", async () => {
    expect((await checkActorIdentity({}, fake(() => commandResult(0, "", ""), { env: { BD_ACTOR: "pi/r" } }))).detail).toBe(
      "BD_ACTOR is set",
    )
    expect((await checkActorIdentity({}, fake(() => commandResult(0, "", "")))).status).toBe("fail")
  })

  test("options are validated as the script's parser does", async () => {
    expect(optionsError({ only: ["store-reachable", " nope ", "constructor"] })).toBe("unknown check id(s): nope, constructor")
    expect(optionsError({ timeoutSeconds: 0 })).toBe("--timeout must be a finite number greater than zero")
    expect(optionsError({ only: ["bd-available"], timeoutSeconds: 5 })).toBeUndefined()
    await expect(runPreflight({ only: ["nope"] }, always(commandResult(0, "", "")))).rejects.toThrow("unknown check id(s): nope")
  })
})

describe("release-slices check", () => {
  const cases = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "release-slices.json"), "utf8")).cases as Array<{
    name: string
    config: Record<string, string>
    list: unknown[]
    expected: Array<[string, string]>
  }>
  const fixture = cases[0] as (typeof cases)[number]
  /** Deps answering the config keys from `config` and the list from `list`. */
  const ledger = (config: Record<string, string>, list: unknown[]) =>
    fake((command) => {
      const line = command.join(" ")
      const key = /^bd config get (\S+) --json$/.exec(line)?.[1]
      if (key !== undefined) return commandResult(0, JSON.stringify({ key, value: config[key] ?? "" }), "")
      if (line === "bd list --all --json --limit 0") return commandResult(0, JSON.stringify(list), "")
      return commandResult(1, "", "unexpected")
    })

  test("skips a ledger that does not use release slices", async () => {
    expect(await checkReleaseSlices({}, ledger({}, []))).toEqual({
      status: "skip",
      detail: "release.model is unset; this ledger does not use release slices",
      fix: null,
    })
  })

  test("fails with the count and the first findings of the shared fixture", async () => {
    const outcome = await checkReleaseSlices({}, ledger(fixture.config, fixture.list))
    expect(outcome.status).toBe("fail")
    expect(outcome.detail).toStartWith(`${fixture.expected.length} release-slice finding(s); first: t-e1.2 [epic-order] `)
    expect(outcome.detail.split("; ").filter((part) => / \[[a-z-]+\] /.test(part))).toHaveLength(3)
    expect(outcome.fix).toContain("beads_slice move t-e1.2")
  })

  test("passes a clean ledger and fails an unreadable list", async () => {
    const config = { "release.model": "rc", "release.current": "1.0.0" }
    const finalCut = { id: "t-cf", issue_type: "task", status: "open", labels: ["release:1.0.0"], metadata: { release_cut: "final" } }
    expect(await checkReleaseSlices({}, ledger(config, [finalCut]))).toEqual({
      status: "pass",
      detail: "no release-slice findings among 1 beads",
      fix: null,
    })
    expect((await checkReleaseSlices({}, ledger(config, []))).detail).toStartWith("1 release-slice finding(s); first: cut:final [cut] ")
    const broken = fake((command) =>
      command[1] === "config" ? commandResult(0, '{"value":"rc"}', "") : commandResult(0, "not json", ""),
    )
    expect((await checkReleaseSlices({}, broken)).status).toBe("fail")
  })

  test("a config read that fails is a warn, or a fail once the store answered; never a skip", async () => {
    const failing = fake(() => commandResult(1, "", "config table is locked"))
    expect(await checkReleaseSlices({}, failing)).toEqual({
      status: "warn",
      detail: "bd config get release.model --json failed: config table is locked",
      fix: "bd config get release.model --json",
    })
    const answered = { infoCommand: commandResult(0, "{}", "") }
    expect((await checkReleaseSlices(answered, failing)).status).toBe("fail")
    const garbled = fake(() => commandResult(0, "not json", ""))
    expect((await checkReleaseSlices(answered, garbled)).detail).toBe("bd config get release.model --json returned unparseable JSON")
    // `{}` is not bd's unset answer (`"value": ""`); an unrecognized shape fails once the store answered, never skips.
    const empty = fake(() => commandResult(0, "{}", ""))
    expect(await checkReleaseSlices(answered, empty)).toEqual({
      status: "fail",
      detail: "bd config get release.model --json returned an unrecognized JSON shape, without a string value",
      fix: "bd config get release.model --json",
    })
    expect((await checkReleaseSlices({}, empty)).status).toBe("warn")
    // The same holds for release.current after release.model reads rc.
    const currentEmpty = fake((command) =>
      command.join(" ") === "bd config get release.model --json" ? commandResult(0, '{"value":"rc"}', "") : commandResult(0, "{}", ""),
    )
    expect(await checkReleaseSlices(answered, currentEmpty)).toEqual({
      status: "fail",
      detail: "bd config get release.current --json returned an unrecognized JSON shape, without a string value",
      fix: "bd config get release.current --json",
    })
  })
})
