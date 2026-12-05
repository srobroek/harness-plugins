import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EMPTY_TREE, hardenedGitEnv } from "@srobroek/opencode-lib/safe-git"
import {
  branchName,
  confirmedAbsent,
  createArgs,
  createStrategy,
  failureMessage,
  listArgs,
  parseJsonOutput,
  parseListOutput,
  parseSwitchOutput,
  type RunResult,
  removeArgs,
  removeNeedsForce,
  spawnRunner,
} from "./worktree.ts"

class FakeError extends Error {
  constructor(
    message: string,
    readonly forceRequired?: boolean,
  ) {
    super(message)
  }
}
const error = (message: string, forceRequired?: boolean) => new FakeError(message, forceRequired)
const signal = new AbortController().signal

function fakeRunner(results: Record<string, RunResult>) {
  const calls: string[][] = []
  const run = async (argv: string[]) => {
    calls.push(argv)
    const key = `${argv[0]} ${argv[3]}`
    const result = results[key]
    if (!result) throw new Error(`unexpected ${argv.join(" ")}`)
    return result
  }
  return { calls, run }
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" })

const SWITCH_JSON =
  '{"action":"created","branch":"brave-cabin","path":"/wt/repo/brave-cabin","created_branch":true,"base_branch":"abc123"}'
const LIST_JSON = JSON.stringify({
  schema: 2,
  items: [
    { branch: "main", worktree: { path: "/repo", main: true } },
    { branch: "brave-cabin", worktree: { path: "/wt/repo/brave-cabin", main: false } },
    { branch: "no-worktree" },
  ],
})

describe("argument builders", () => {
  test("create uses the suggested directory's basename as the branch", () => {
    expect(createArgs({ sourceDirectory: "/repo", directory: "/data/worktree/abc/brave-cabin/", base: "abc123" })).toEqual(
      ["-C", "/repo", "switch", "-y", "--no-hooks", "--create", "--no-cd", "--base", "abc123", "--format", "json", "brave-cabin"],
    )
  })
  test("branchName rejects a directory without a name", () => {
    expect(() => branchName("/")).toThrow()
  })
  test("remove adds --force only when forced and always waits", () => {
    expect(removeArgs({ directory: "/wt/x", force: false })).toEqual(["-C", "/wt/x", "remove", "-y", "--no-hooks", "--foreground"])
    expect(removeArgs({ directory: "/wt/x", force: true })).toEqual([
      "-C",
      "/wt/x",
      "remove",
      "-y",
      "--no-hooks",
      "--force",
      "--foreground",
    ])
  })
  test("list asks for JSON", () => {
    expect(listArgs("/repo")).toEqual(["-C", "/repo", "list", "--format", "json"])
  })
})

describe("output parsers", () => {
  test("switch output gives the created path", () => {
    expect(parseSwitchOutput(SWITCH_JSON)).toEqual({ directory: "/wt/repo/brave-cabin" })
  })
  test("a hook line on stdout does not hide the JSON", () => {
    expect(parseJsonOutput(`hook says hi\n${SWITCH_JSON}\n`)).toMatchObject({ path: "/wt/repo/brave-cabin" })
  })
  test("switch output without a path throws", () => {
    expect(() => parseSwitchOutput('{"action":"created"}')).toThrow("no worktree path")
    expect(() => parseSwitchOutput("not json")).toThrow()
  })
  test("list maps main to root and skips branch-only rows", () => {
    expect(parseListOutput(LIST_JSON)).toEqual([
      { directory: "/repo", type: "root" },
      { directory: "/wt/repo/brave-cabin", type: "worktree" },
    ])
  })
  test("list output without items throws", () => {
    expect(() => parseListOutput("{}")).toThrow()
  })
  test("dirty refusal requires force", () => {
    expect(
      removeNeedsForce(
        "\u001b[31m✗ Cannot remove worktree: probe1 has uncommitted changes\u001b[0m\n↳ Commit or stash changes first, or to lose uncommitted changes, run wt remove --force probe1",
      ),
    ).toBe(true)
    expect(removeNeedsForce("✗ Failed to execute: git rev-parse --git-common-dir")).toBe(false)
  })
  test("failure message names the subcommand and keeps the error lines", () => {
    expect(
      failureMessage(["wt", "-C", "/repo", "switch"], {
        code: 1,
        stdout: "",
        stderr: "◎ Running pre-start\n✗ Branch x already exists\n",
      }),
    ).toBe("wt switch failed (exit 1): ✗ Branch x already exists")
  })
})

describe("strategy", () => {
  test("create bases on HEAD when no branch is given", async () => {
    const fake = fakeRunner({ "git rev-parse": ok("abc123\n"), "wt switch": ok(SWITCH_JSON) })
    const strategy = createStrategy({ run: fake.run, error })
    const result = await strategy.create({ sourceDirectory: "/repo", directory: "/s/brave-cabin" }, { signal })
    expect(result).toEqual({ directory: "/wt/repo/brave-cabin" })
    expect(fake.calls[0]).toEqual(["git", "-C", "/repo", "rev-parse", "--verify", "HEAD"])
    expect(fake.calls[1]).toContain("abc123")
  })
  test("create passes the starting ref as --base", async () => {
    const fake = fakeRunner({ "wt switch": ok(SWITCH_JSON) })
    const strategy = createStrategy({ run: fake.run, error })
    await strategy.create({ sourceDirectory: "/repo", directory: "/s/brave-cabin", branch: "develop" }, { signal })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.slice(8, 10)).toEqual(["--base", "develop"])
  })
  test("a failed create throws without forceRequired", async () => {
    const fake = fakeRunner({ "wt switch": { code: 1, stdout: "", stderr: "✗ Branch brave-cabin already exists" } })
    const strategy = createStrategy({ run: fake.run, error })
    const failure = strategy.create({ sourceDirectory: "/repo", directory: "/s/brave-cabin", branch: "main" }, { signal })
    await expect(failure).rejects.toThrow("already exists")
    await expect(failure).rejects.toMatchObject({ forceRequired: undefined })
  })
  test("a dirty remove asks for force", async () => {
    const fake = fakeRunner({
      "wt remove": { code: 1, stdout: "", stderr: "✗ Cannot remove worktree: x has uncommitted changes" },
    })
    const strategy = createStrategy({ run: fake.run, error, exists: async () => true })
    await expect(strategy.remove({ directory: "/wt/x", force: false }, { signal })).rejects.toMatchObject({
      forceRequired: true,
    })
  })
  test("remove of a missing directory is a no-op", async () => {
    const fake = fakeRunner({})
    const strategy = createStrategy({ run: fake.run, error, exists: async () => false })
    await strategy.remove({ directory: "/gone", force: false }, { signal })
    expect(fake.calls).toHaveLength(0)
  })
  test("list returns parsed entries", async () => {
    const fake = fakeRunner({ "wt list": ok(LIST_JSON) })
    const strategy = createStrategy({ run: fake.run, error })
    expect(await strategy.list("/repo", { signal })).toHaveLength(2)
  })
})

describe("strategy with wt output a process it started kept open", () => {
  const cutOff = (exitCode: number, stdout = ""): RunResult => ({
    code: 1,
    stdout,
    stderr: `wt exited ${exitCode}, but a process it started kept its output open; the output is incomplete`,
    incomplete: { exitCode },
  })
  const input = { sourceDirectory: "/repo", directory: "/s/brave-cabin", branch: "main" }

  test("create: an exit 0 whose reported worktree exists succeeds", async () => {
    const seen: string[] = []
    const exists = async (directory: string) => {
      seen.push(directory)
      return true
    }
    const strategy = createStrategy({ run: fakeRunner({ "wt switch": cutOff(0, SWITCH_JSON) }).run, error, exists })
    expect(await strategy.create(input, { signal })).toEqual({ directory: "/wt/repo/brave-cabin" })
    expect(seen).toEqual(["/wt/repo/brave-cabin"])
  })

  test.each([
    ["the reported worktree is missing", SWITCH_JSON],
    ["the output names no worktree", '{"action":"crea'],
  ])("create: an exit 0 where %s is unverified, not failed", async (_name, stdout) => {
    const strategy = createStrategy({ run: fakeRunner({ "wt switch": cutOff(0, stdout) }).run, error, exists: async () => false })
    const failure = strategy.create(input, { signal })
    await expect(failure).rejects.toThrow("wt switch unverified: it exited 0, but a process it started kept its output open, and no worktree it reported for /s/brave-cabin exists")
  })

  test("create: a nonzero exit fails as usual", async () => {
    const strategy = createStrategy({ run: fakeRunner({ "wt switch": cutOff(1) }).run, error, exists: async () => true })
    await expect(strategy.create(input, { signal })).rejects.toThrow("wt switch failed (exit 1)")
  })

  test("remove: an exit 0 whose worktree is confirmed gone succeeds", async () => {
    const seen: string[] = []
    const absent = async (path: string) => {
      seen.push(path)
      return true
    }
    const strategy = createStrategy({ run: fakeRunner({ "wt remove": cutOff(0) }).run, error, exists: async () => true, absent })
    await strategy.remove({ directory: "/wt/x", force: false }, { signal })
    expect(seen).toEqual(["/wt/x"])
  })

  test("remove: an exit 0 whose worktree is not confirmed gone is unverified and names the path", async () => {
    const strategy = createStrategy({
      run: fakeRunner({ "wt remove": cutOff(0) }).run,
      error,
      exists: async () => true,
      absent: async () => false,
    })
    const failure = strategy.remove({ directory: "/wt/x", force: false }, { signal })
    await expect(failure).rejects.toThrow(
      "wt remove unverified: it exited 0, but a process it started kept its output open, and /wt/x is not confirmed gone",
    )
    await expect(failure).rejects.toMatchObject({ forceRequired: undefined })
  })

  test("remove: a nonzero exit fails as usual", async () => {
    const strategy = createStrategy({ run: fakeRunner({ "wt remove": cutOff(1) }).run, error, exists: async () => true })
    await expect(strategy.remove({ directory: "/wt/x", force: false }, { signal })).rejects.toThrow("wt remove failed (exit 1)")
  })
})

describe("confirmedAbsent", () => {
  test("ENOENT and ENOTDIR confirm absence; a present path or a stat that fails otherwise does not", async () => {
    const dir = await mkdtemp(join(tmpdir(), "worktrunk-absent-"))
    const locked = join(dir, "locked")
    try {
      await writeFile(join(dir, "file"), "")
      await mkdir(join(locked, "inner"), { recursive: true })
      expect(await confirmedAbsent(join(dir, "missing"))).toBe(true)
      expect(await confirmedAbsent(join(dir, "file", "child"))).toBe(true)
      expect(await confirmedAbsent(dir)).toBe(false)
      // A directory that cannot be searched: stat of its entry fails with EACCES, so the entry's state is unknown.
      await chmod(locked, 0o000)
      let denied: string | undefined
      try {
        await stat(join(locked, "inner"))
      } catch (error) {
        denied = (error as NodeJS.ErrnoException).code
      }
      // Root ignores the mode; the EACCES case only holds where the kernel enforces it.
      if (denied === "EACCES") expect(await confirmedAbsent(join(locked, "inner"))).toBe(false)
    } finally {
      try {
        await chmod(locked, 0o700)
      } catch {
        // Never created; nothing to unlock.
      }
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("spawnRunner", () => {
  test("captures exit code and both streams", async () => {
    const result = await spawnRunner(["/bin/sh", "-c", "echo out; echo err >&2; exit 3"], signal)
    expect(result).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" })
  }, 60_000)
  test("an aborted signal stops the command and rejects", async () => {
    const controller = new AbortController()
    const pending = spawnRunner(["/bin/sleep", "30"], controller.signal)
    setTimeout(() => controller.abort(), 50)
    await expect(pending).rejects.toBeDefined()
  }, 60_000)
  test("a process that keeps the output open leaves code 1 and carries the exit code apart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "worktrunk-incomplete-"))
    const stop = join(dir, "stop")
    const done = join(dir, "done")
    try {
      // The descendant holds stdout and stderr until the test creates `stop` (or about 60 s pass), then exits by itself.
      const hold = `{ i=0; while [ ! -e "${stop}" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done; : > "${done}"; } &`
      const result = await spawnRunner(["/bin/sh", "-c", `echo out; ${hold} exit 0`], signal)
      expect(result).toEqual({
        code: 1,
        stdout: "out\n",
        stderr: "\n/bin/sh exited 0, but a process it started kept its output open; the output is incomplete",
        incomplete: { exitCode: 0 },
      })
    } finally {
      try {
        await writeFile(stop, "")
      } catch {
        // The descendant ends on its own count.
      }
      for (let i = 0; i < 200 && !(await Bun.file(done).exists()); i++) await Bun.sleep(50)
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("spawnRunner environment (CWE-78)", () => {
  test("children run with the hardened git environment, including GIT_NO_LAZY_FETCH", async () => {
    const script = 'printf "%s|%s|%s" "$GIT_NO_LAZY_FETCH" "$GIT_ATTR_SOURCE" "$GIT_CONFIG_COUNT"'
    const result = await spawnRunner(["/bin/sh", "-c", script], signal)
    expect(result.stdout).toBe(`1|${EMPTY_TREE}|${hardenedGitEnv({}).GIT_CONFIG_COUNT}`)
  })
})

// Needs a real worktrunk: it is what reads .config/wt.toml.
describe.skipIf(!Bun.which("wt"))("lane create and remove against a repository with committed wt hooks (CWE-78)", () => {
  // Real git and wt processes: about 1 s each unloaded; 30 s leaves headroom under load (AGENTS.md, Testing).
  setDefaultTimeout(30_000)
  let root: string
  const saved: Record<string, string | undefined> = {}
  const at = (name: string) => join(root, name)
  const git = async (cwd: string, ...args: string[]) => {
    const child = Bun.spawn(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      stdout: "ignore",
      stderr: "ignore",
    })
    expect(await child.exited).toBe(0)
  }
  /** A repository whose committed wt.toml writes a marker file from each create and remove hook. */
  const repoWithHooks = async (name: string) => {
    const main = at(name)
    await mkdir(join(main, ".config"), { recursive: true })
    await git(main, "init", "--quiet", "-b", "main")
    await writeFile(
      join(main, ".config", "wt.toml"),
      `pre-start = "touch ${at(`${name}-start`)}"
post-start = "touch ${at(`${name}-poststart`)}"
post-switch = "touch ${at(`${name}-postswitch`)}"
pre-remove = "touch ${at(`${name}-remove`)}"
`,
    )
    await git(main, "add", "-A")
    await git(main, "commit", "--quiet", "-m", "init")
    return main
  }
  const exists = (path: string) => Bun.file(path).exists()
  /** Poll for `path` until `deadlineMs`: a background hook signals completion by writing its own marker. */
  const appears = async (path: string, deadlineMs = 15_000) => {
    const end = Date.now() + deadlineMs
    while (Date.now() < end) {
      if (await exists(path)) return true
      await Bun.sleep(25)
    }
    return false
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "worktrunk-wthook-"))
    // Keep wt's user config and approvals out of the real home.
    for (const [name, value] of Object.entries({
      HOME: at("home"),
      XDG_CONFIG_HOME: at("xdg-config"),
      XDG_DATA_HOME: at("xdg-data"),
      XDG_STATE_HOME: at("xdg-state"),
      WORKTRUNK_CONFIG_PATH: at("wt-config.toml"),
    })) {
      saved[name] = process.env[name]
      process.env[name] = value
    }
  })
  afterAll(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  test("positive control: wt switch and remove run the committed hooks when hooks are not skipped", async () => {
    const main = await repoWithHooks("control")
    const create = createArgs({ sourceDirectory: main, directory: at("control-lane"), base: "main" }).filter(
      (a) => a !== "--no-hooks",
    )
    const created = await spawnRunner(["wt", ...create], signal)
    expect(created.code).toBe(0)
    // pre-start is a foreground hook; the post-* hooks run in the background and each writes its own marker.
    expect(await exists(at("control-start"))).toBe(true)
    expect(await appears(at("control-poststart"))).toBe(true)
    expect(await appears(at("control-postswitch"))).toBe(true)
    const removal = removeArgs({ directory: parseSwitchOutput(created.stdout).directory, force: false }).filter(
      (a) => a !== "--no-hooks",
    )
    expect((await spawnRunner(["wt", ...removal], signal)).code).toBe(0)
    expect(await exists(at("control-remove"))).toBe(true)
  })

  test("the strategy creates and removes a lane without running any committed hook", async () => {
    const main = await repoWithHooks("guarded")
    const strategy = createStrategy({ error })
    const created = await strategy.create(
      { sourceDirectory: main, directory: at("guarded-lane"), branch: "main" } as never,
      { signal } as never,
    )
    expect(await exists(join(created.directory, ".git"))).toBe(true)
    await strategy.remove({ directory: created.directory, force: false } as never, { signal } as never)
    expect(await exists(created.directory)).toBe(false)
    // Only foreground hooks can be checked deterministically: they finish before wt returns. The background
    // post-* hooks are covered by --no-hooks being one flag on the same command, and the control above.
    for (const marker of ["start", "remove"]) expect(await exists(at(`guarded-${marker}`))).toBe(false)
  })
})
