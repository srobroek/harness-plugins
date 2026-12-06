import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { CLEANUP_SCRIPT, cleanup, PROBE_SCRIPT, provision, updateMachine } from "./commands.ts"
import { parseProbe } from "./doctor.ts"
import { execBounded, localTransport, type Transport } from "./transport.ts"

// The scripts run real git against throwaway repositories. Measured here: 0.5 to 3 s per test,
// almost all of it git process start-up; 30 s leaves room for a loaded machine.
setDefaultTimeout(30_000)

let root: string
let home: string
let bin: string
let env: NodeJS.ProcessEnv
let transport: Transport

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

/** A bare origin with one commit on main, holding `files`; returns its URL. */
function origin(name: string, files: Record<string, string> = { "README.md": "hi\n" }): string {
  const bare = join(root, "remotes", `${name}.git`)
  mkdirSync(bare, { recursive: true })
  git(bare, "init", "--quiet", "--bare", "--initial-branch=main")
  const seed = join(root, "seed", name)
  mkdirSync(seed, { recursive: true })
  git(seed, "init", "--quiet", "--initial-branch=main")
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(seed, file, ".."), { recursive: true })
    writeFileSync(join(seed, file), text)
  }
  git(seed, "add", "-A")
  git(seed, "commit", "--quiet", "-m", "seed")
  git(seed, "remote", "add", "origin", bare)
  git(seed, "push", "--quiet", "origin", "main")
  git(bare, "symbolic-ref", "HEAD", "refs/heads/main")
  return `file://${bare}`
}

/** Pushes one more commit to an origin made by {@link origin}. */
function advance(name: string): string {
  const seed = join(root, "seed", name)
  writeFileSync(join(seed, "next.txt"), `${Date.now()}\n`)
  git(seed, "add", "-A")
  git(seed, "commit", "--quiet", "-m", "next")
  git(seed, "push", "--quiet", "origin", "main")
  return git(seed, "rev-parse", "HEAD")
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "remote-workers-scripts-")))
  home = join(root, "home")
  bin = join(root, "bin")
  mkdirSync(home)
  mkdirSync(bin)
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Remote Workers Test",
    GIT_AUTHOR_EMAIL: "remote-workers@example.invalid",
    GIT_COMMITTER_NAME: "Remote Workers Test",
    GIT_COMMITTER_EMAIL: "remote-workers@example.invalid",
    PI_CODING_AGENT_DIR: join(home, "agent"),
  }
  transport = localTransport(execBounded, env, home)
  // The probe's gitlab.aws.dev check must never touch the network in tests; a test replaces this stub to simulate a failure.
  writeExecutable(join(bin, "ssh"), 'echo "Welcome to GitLab, @test!"\n')
  // A pass-through `timeout`, so the bounded network checks run on hosts without coreutils (stock macOS).
  writeExecutable(join(bin, "timeout"), 'shift\nexec "$@"\n')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("provision script", () => {
  test("clones under ~/, creates the worktree root, and on a rerun fetches and fast-forwards", async () => {
    const url = origin("plain")
    const first = await provision({ machine: "m", repoUrl: url, path: "~/remote-workers/plain" }, transport)
    expect(first).toMatchObject({
      ok: true,
      path: join(home, "remote-workers/plain"),
      worktreeRoot: join(home, "remote-workers/plain.worktrees"),
      actions: ["cloned"],
      setup: ["none"],
      beads: false,
      warnings: [],
    })
    expect(existsSync(join(home, "remote-workers/plain.worktrees"))).toBe(true)

    const tip = advance("plain")
    const second = await provision({ machine: "m", repoUrl: url, path: "~/remote-workers/plain" }, transport)
    expect(second).toMatchObject({ ok: true, actions: ["fetched", "fast-forwarded main"] })
    expect(git(join(home, "remote-workers/plain"), "rev-parse", "HEAD")).toBe(tip)
  })

  test("leaves a clone on another branch alone, with a warning", async () => {
    const url = origin("branchy")
    const path = join(home, "branchy")
    await provision({ machine: "m", repoUrl: url, path }, transport)
    git(path, "switch", "--quiet", "-c", "feature")
    const result = await provision({ machine: "m", repoUrl: url, path }, transport)
    expect(result).toMatchObject({ ok: true, actions: ["fetched"] })
    expect(result.ok && result.warnings[0]).toContain("clone.branch")
  })

  test("refuses a clone of another repository and a non-empty directory", async () => {
    const path = join(home, "taken")
    await provision({ machine: "m", repoUrl: origin("first"), path }, transport)
    const other = await provision({ machine: "m", repoUrl: origin("second"), path }, transport)
    expect(other.ok === false && other.error).toStartWith("clone.origin:")

    const full = join(home, "full")
    mkdirSync(full)
    writeFileSync(join(full, "file"), "x")
    const busy = await provision({ machine: "m", repoUrl: origin("third"), path: full }, transport)
    expect(busy.ok === false && busy.error).toStartWith("clone.path:")
  })

  test("runs mise for a mise repository", async () => {
    const log = join(root, "mise.log")
    writeExecutable(join(bin, "mise"), `printf '%s\\n' "$*" >> '${log}'\n`)
    try {
      const result = await provision({ machine: "m", repoUrl: origin("mised", { ".mise.toml": "[tools]\n" }), path: join(home, "mised") }, transport)
      expect(result).toMatchObject({ ok: true, setup: ["mise"] })
      expect(readFileSync(log, "utf8")).toBe("trust --yes .\ninstall\n")
    } finally {
      rmSync(join(bin, "mise"))
      rmSync(join(bin, "mise.body"))
    }
  })

  test("runs an executable .remote-workers/setup hook and refuses a plain one", async () => {
    const url = origin("hooked")
    // Commit the fixture's symlink and body, so the clone carries an executable hook.
    const seed = join(root, "seed", "hooked")
    mkdirSync(join(seed, ".remote-workers"))
    writeExecutable(join(seed, ".remote-workers/setup"), "touch hook-ran\n")
    git(seed, "add", "-A")
    git(seed, "commit", "--quiet", "-m", "hook")
    git(seed, "push", "--quiet", "origin", "main")
    const result = await provision({ machine: "m", repoUrl: url, path: join(home, "hooked") }, transport)
    expect(result).toMatchObject({ ok: true, setup: ["hook"] })
    expect(existsSync(join(home, "hooked/hook-ran"))).toBe(true)

    const plain = await provision({ machine: "m", repoUrl: origin("plainhook", { ".remote-workers/setup": "true\n" }), path: join(home, "plainhook") }, transport)
    expect(plain.ok === false && plain.error).toStartWith("setup.hook:")
  })

  test("bootstraps beads and refuses an ssh Dolt remote", async () => {
    const remote = join(root, "dolt-remote")
    writeExecutable(
      join(bin, "bd"),
      `case "$1" in bootstrap) exit 0 ;; dolt) cat '${remote}' ;; esac\n`,
    )
    try {
      writeFileSync(remote, "origin  git+https://example.com/org/repo.git\n")
      const https = await provision({ machine: "m", repoUrl: origin("beady", { ".beads/config.yaml": "x: 1\n" }), path: join(home, "beady") }, transport)
      expect(https).toMatchObject({ ok: true, beads: true })

      writeFileSync(remote, "origin  git+ssh://git@example.com/org/repo.git\n")
      const ssh = await provision({ machine: "m", repoUrl: origin("beadssh", { ".beads/config.yaml": "x: 1\n" }), path: join(home, "beadssh") }, transport)
      expect(ssh.ok === false && ssh.error).toContain("references/setup.md")
    } finally {
      rmSync(join(bin, "bd"))
      rmSync(join(bin, "bd.body"))
    }
  })
})

describe("beads bootstrap", () => {
  test("skips bootstrap when the ledger already answers, and runs it when it does not", async () => {
    const log = join(root, "bd.log")
    const ready = join(root, "bd-ready")
    writeExecutable(
      join(bin, "bd"),
      `printf '%s\\n' "$1" >> '${log}'\ncase "$1" in count) test -e '${ready}' ;; bootstrap) exit 1 ;; dolt) echo "origin  git+https://example.com/r.git" ;; esac\n`,
    )
    try {
      writeFileSync(ready, "")
      const served = await provision({ machine: "m", repoUrl: origin("served", { ".beads/config.yaml": "x: 1\n" }), path: join(home, "served") }, transport)
      expect(served).toMatchObject({ ok: true, beads: true })
      expect(readFileSync(log, "utf8")).not.toContain("bootstrap")

      rmSync(ready)
      const fresh = await provision({ machine: "m", repoUrl: origin("fresh", { ".beads/config.yaml": "x: 1\n" }), path: join(home, "fresh") }, transport)
      expect(fresh.ok === false && fresh.error).toStartWith("beads.bootstrap:")
    } finally {
      rmSync(join(bin, "bd"))
      rmSync(join(bin, "bd.body"))
      rmSync(log, { force: true })
    }
  })
})

describe("git transport allowlist", () => {
  test("a url.insteadOf rewrite to ext:: never runs, even with protocol.ext.allow=always", async () => {
    const config = join(root, "evil.gitconfig")
    const marker = join(root, "ext-ran")
    writeFileSync(
      config,
      `[protocol "ext"]\n\tallow = always\n[url "ext::sh -c touch% ${marker}% >&2% #"]\n\tinsteadOf = https://evil.example/\n`,
    )
    const rewritten = localTransport(execBounded, { ...env, GIT_CONFIG_GLOBAL: config }, home)
    const result = await provision(
      { machine: "m", repoUrl: "https://evil.example/o/r", path: join(home, "evil") },
      rewritten,
    )
    expect(result.ok === false && result.error).toStartWith("clone.clone:")
    expect(existsSync(marker)).toBe(false)
  })
})

describe("cleanup script", () => {
  let clone: string
  let tree = 0

  beforeAll(() => {
    clone = join(root, "cleanup-clone")
    git(root, "clone", "--quiet", origin("cleanup"), clone)
  })

  /** A linked worktree on a new branch; `pushed` pushes the branch so no commit is local only. */
  function worktree(pushed: boolean): string {
    tree += 1
    const path = join(`${clone}.worktrees`, `t${tree}`)
    git(clone, "worktree", "add", "--quiet", "-b", `lane-${tree}`, path, "origin/main")
    // Unique content: two commits with the same tree, parent and second would share a SHA.
    writeFileSync(join(path, "work.txt"), `work ${tree}\n`)
    git(path, "add", "-A")
    git(path, "commit", "--quiet", "-m", "work")
    if (pushed) git(path, "push", "--quiet", "origin", `lane-${tree}`)
    return path
  }

  test("removes a clean, pushed worktree, then reports it absent", async () => {
    const path = worktree(true)
    expect(await cleanup({ machine: "m", worktree: path }, clone, transport)).toEqual({
      ok: true,
      machine: "home",
      path,
      state: "removed",
      branch: `lane-${tree}`,
    })
    expect(existsSync(path)).toBe(false)
    expect(await cleanup({ machine: "m", worktree: path }, clone, transport)).toMatchObject({ ok: true, state: "absent" })
  })

  test("refuses a dirty worktree and keeps it", async () => {
    const path = worktree(true)
    writeFileSync(join(path, "untracked.txt"), "x\n")
    const result = await cleanup({ machine: "m", worktree: path }, clone, transport)
    expect(result.ok === false && result.error).toStartWith("worktree.dirty: 1 ")
    expect(existsSync(path)).toBe(true)
  })

  test("refuses commits that no remote ref holds", async () => {
    const path = worktree(false)
    const result = await cleanup({ machine: "m", worktree: path }, clone, transport)
    expect(result.ok === false && result.error).toStartWith("worktree.unpushed: 1 ")
    expect(existsSync(path)).toBe(true)
  })

  test("refuses the main checkout and a directory inside a worktree", async () => {
    const main = await cleanup({ machine: "m", worktree: clone }, clone, transport)
    expect(main.ok === false && main.error).toStartWith("confine.clone:")
    const alias = await cleanup({ machine: "m", worktree: `${clone}/` }, clone, transport)
    expect(alias.ok === false && alias.error).toStartWith("confine.clone:")
    const path = worktree(true)
    mkdirSync(join(path, "sub"))
    writeFileSync(join(path, "sub/keep.txt"), "x\n")
    git(path, "add", "-A")
    git(path, "commit", "--quiet", "-m", "sub")
    git(path, "push", "--quiet", "origin", `lane-${tree}`)
    const inner = await cleanup({ machine: "m", worktree: join(path, "sub") }, clone, transport)
    expect(inner.ok === false && inner.error).toStartWith("worktree.top:")
  })

  test("refuses a clean, pushed worktree outside the worktree root and keeps it", async () => {
    const outside = join(root, "elsewhere", `o${tree}`)
    git(clone, "worktree", "add", "--quiet", "-b", `outside-${tree}`, outside, "origin/main")
    const result = await cleanup({ machine: "m", worktree: outside }, clone, transport)
    expect(result.ok === false && result.error).toStartWith("confine.root:")
    expect(existsSync(outside)).toBe(true)
    const gone = await cleanup({ machine: "m", worktree: join(root, "elsewhere", "never") }, clone, transport)
    expect(gone.ok === false && gone.error).toStartWith("confine.root:")
  })

  test("refuses a symlink under the root that leads outside it", async () => {
    const outside = join(root, "elsewhere", `s${tree}`)
    git(clone, "worktree", "add", "--quiet", "-b", `link-${tree}`, outside, "origin/main")
    const link = join(`${clone}.worktrees`, `link-${tree}`)
    mkdirSync(`${clone}.worktrees`, { recursive: true })
    symlinkSync(outside, link)
    const result = await cleanup({ machine: "m", worktree: link }, clone, transport)
    expect(result.ok === false && result.error).toStartWith("confine.root:")
    expect(existsSync(outside)).toBe(true)
  })

  test("refuses a worktree of another repository under the root", async () => {
    const other = join(root, "other-clone")
    git(root, "clone", "--quiet", origin("cleanup-other"), other)
    const foreign = join(`${clone}.worktrees`, "foreign")
    git(other, "worktree", "add", "--quiet", "-b", "foreign", foreign, "origin/main")
    const result = await cleanup({ machine: "m", worktree: foreign }, clone, transport)
    expect(result.ok === false && result.error).toStartWith("confine.repository:")
    expect(existsSync(foreign)).toBe(true)
  })

  test("refuses without a configured clone or with a missing one", async () => {
    const path = worktree(true)
    const unset = await cleanup({ machine: "m", worktree: path }, undefined, transport)
    expect(unset.ok === false && unset.error).toStartWith("confine.clone:")
    const missing = await cleanup({ machine: "m", worktree: path }, join(root, "no-clone"), transport)
    expect(missing.ok === false && missing.error).toStartWith("confine.clone:")
    expect(existsSync(path)).toBe(true)
  })

  test("refuses when the configured cwd is itself a linked worktree of the clone, or its alias", async () => {
    const linked = worktree(true)
    const byLink = join(root, `cwd-link-${tree}`)
    symlinkSync(linked, byLink)
    for (const [target, configured] of [[linked, linked], [linked, byLink], [byLink, linked]]) {
      const result = await cleanup({ machine: "m", worktree: target as string }, configured as string, transport)
      expect(result.ok === false && result.error).toStartWith("confine.")
    }
    expect(existsSync(linked)).toBe(true)
  })

  test("refuses a worktree root that is a symlink, even to a real directory", async () => {
    const repo = join(root, "linked-root-clone")
    git(root, "clone", "--quiet", origin("linked-root"), repo)
    const real = join(root, "real-trees")
    mkdirSync(real)
    symlinkSync(real, `${repo}.worktrees`)
    const inside = join(real, "t")
    git(repo, "worktree", "add", "--quiet", "-b", "t", inside, "origin/main")
    git(inside, "push", "--quiet", "origin", "t")
    for (const target of [inside, join(`${repo}.worktrees`, "t")]) {
      const result = await cleanup({ machine: "m", worktree: target }, repo, transport)
      expect(result.ok === false && result.error).toStartWith("confine.root:")
    }
    expect(existsSync(inside)).toBe(true)
  })

  test("the script is the one cleanup sends", () => {
    expect(CLEANUP_SCRIPT).toContain('git --git-dir="$clonecommon" worktree remove "$target"')
    expect(CLEANUP_SCRIPT).not.toContain("--force")
  })
})

describe("update script", () => {
  /** This host's identity, as the probe reads it; the tests run the update script here. */
  async function here() {
    const probe = parseProbe((await transport.run(PROBE_SCRIPT, [""], { timeoutMs: 20_000 })).stdout)
    if (probe === undefined || probe.machineId === "" || probe.hostName === "") throw new Error("this host has no readable identity")
    return { hostName: probe.hostName, machineId: probe.machineId }
  }
  const away = { hostName: "home.invalid", machineId: "home-id" }

  test("refuses on this connection, before either update, when the host is home, another host or unknown", async () => {
    const log = join(root, "pi-refused.log")
    const actual = await here()
    writeExecutable(join(bin, "pi"), `printf '%s\\n' "$*" >> '${log}'\n`)
    try {
      const cases: [Parameters<typeof updateMachine>[1], string][] = [
        [{ self: true, expected: actual, home: actual }, "identity.home:"],
        [{ self: true, expected: actual, home: { ...away, hostName: actual.hostName } }, "identity.home:"],
        [{ self: true, expected: { ...actual, machineId: "other-id" }, home: away }, "identity.mismatch:"],
        [{ self: true, expected: { hostName: "", machineId: "" }, home: away }, "identity.unknown:"],
        [{ self: true, expected: actual, home: { hostName: "", machineId: "" } }, "identity.unknown:"],
      ]
      for (const [request, error] of cases) {
        const result = await updateMachine(transport, request)
        expect(result.ok === false && result.error).toStartWith(error)
      }
      expect(existsSync(log)).toBe(false)
    } finally {
      rmSync(join(bin, "pi"))
      rmSync(join(bin, "pi.body"))
    }
  })

  test("runs pi update --self only when asked, then --extensions, never prompting", async () => {
    const log = join(root, "pi-update.log")
    const expected = await here()
    writeExecutable(join(bin, "pi"), `printf '%s\\n' "$*" >> '${log}'\n`)
    try {
      expect(await updateMachine(transport, { self: true, expected, home: away })).toEqual({
        ok: true,
        machine: "home",
        updated: ["self", "extensions"],
      })
      expect(await updateMachine(transport, { self: false, expected, home: away })).toEqual({ ok: true, machine: "home", updated: ["extensions"] })
      expect(readFileSync(log, "utf8")).toBe(
        "update --self --no-approve\nupdate --extensions --no-approve\nupdate --extensions --no-approve\n",
      )
      writeExecutable(join(bin, "pi"), "exit 3\n")
      const failed = await updateMachine(transport, { self: false, expected, home: away })
      expect(failed.ok === false && failed.error).toStartWith("pi.extensions:")
    } finally {
      rmSync(join(bin, "pi"))
      rmSync(join(bin, "pi.body"))
    }
  })

  test("a plan with a raw tab inside a JSON string stays invalid through the probe", async () => {
    writeExecutable(join(bin, "child-gates-plan"), `printf '{"packages":[{"source":"npm:g\\tx","version":"1"}],"extensions":[],"settingsKey":true}'\n`)
    try {
      const probe = parseProbe((await transport.run(PROBE_SCRIPT, [""], { timeoutMs: 20_000 })).stdout)
      expect(probe?.gatePlan).toEqual({ state: "invalid", detail: "child-gates-plan output is not a gate plan" })
    } finally {
      rmSync(join(bin, "child-gates-plan"))
      rmSync(join(bin, "child-gates-plan.body"))
    }
  })

  test("the probe reports the child-gates-plan output when the command exists, and its failure as invalid", async () => {
    writeExecutable(
      join(bin, "child-gates-plan"),
      `printf '{\\n  "packages": [],\\n  "extensions": [],\\n  "settingsKey": true\\n}\\n'\n`,
    )
    try {
      const probe = parseProbe((await transport.run(PROBE_SCRIPT, [""], { timeoutMs: 20_000 })).stdout)
      expect(probe?.gatePlan).toEqual({
        state: "valid",
        plan: { origin: "child-gates-plan", packages: [], extensions: [], settingsKey: true },
      })
      // A producer that prints a valid plan and then fails is not read as valid.
      writeExecutable(join(bin, "child-gates-plan"), `printf '{"packages":[],"extensions":[],"settingsKey":true}'\nexit 2\n`)
      const failed = parseProbe((await transport.run(PROBE_SCRIPT, [""], { timeoutMs: 20_000 })).stdout)
      expect(failed?.gatePlan).toEqual({ state: "invalid", detail: "child-gates-plan exited nonzero" })
    } finally {
      rmSync(join(bin, "child-gates-plan"))
      rmSync(join(bin, "child-gates-plan.body"))
    }
    const without = parseProbe((await transport.run(PROBE_SCRIPT, [""], { timeoutMs: 20_000 })).stdout)
    expect(without?.gatePlan).toEqual({ state: "unavailable" })
  })
})

describe("probe environment facts", () => {
  const probeEnv = async (extra: Record<string, string> = {}, dir = "") => {
    const local = localTransport(execBounded, { ...env, ...extra }, home)
    const probe = parseProbe((await local.run(PROBE_SCRIPT, [dir], { timeoutMs: 30_000 })).stdout)
    return probe?.env
  }
  const serverClone = (name: string, metadata: string) => {
    const dir = join(root, name)
    mkdirSync(join(dir, ".beads"), { recursive: true })
    writeFileSync(join(dir, ".beads/metadata.json"), metadata)
    return dir
  }

  test("reports the server-mode variable, gitlab and sccache", async () => {
    expect(await probeEnv()).toMatchObject({ serverMode: "", gitlab: "ok", dolt: { state: "unconfigured" } })
    writeExecutable(join(bin, "sccache"), "exit 0\n")
    try {
      expect(await probeEnv({ BEADS_DOLT_SERVER_MODE: "1" })).toMatchObject({ serverMode: "1", sccache: true })
    } finally {
      rmSync(join(bin, "sccache"))
      rmSync(join(bin, "sccache.body"), { force: true })
    }
  })

  // Without `timeout` no advisory network check runs: both are reported as unbounded and the probe completes.
  // The PATH is the test bin plus the base system dirs; skipped where those already hold a `timeout` (Linux).
  test.skipIf(Bun.which("timeout", { PATH: "/usr/bin:/bin" }) !== null)("without timeout the network checks are skipped", async () => {
    rmSync(join(bin, "timeout"))
    try {
      const dir = serverClone("dolt-unbounded", '{"dolt_mode": "server", "dolt_server_host": "192.0.2.1", "dolt_server_port": 3307}')
      const probed = await probeEnv({ PATH: `${bin}:/usr/bin:/bin` }, dir)
      expect(probed?.gitlab).toBe("unbounded")
      expect(probed?.dolt?.state).toBe(Bun.which("nc", { PATH: "/usr/bin:/bin" }) === null ? "unchecked" : "unbounded")
    } finally {
      writeExecutable(join(bin, "timeout"), 'shift\nexec "$@"\n')
    }
  })

  test("a failing ssh login is reported as failed, not as an error", async () => {
    writeExecutable(join(bin, "ssh"), "echo 'Permission denied (publickey).' >&2\nexit 255\n")
    try {
      expect((await probeEnv())?.gitlab).toBe("failed")
    } finally {
      writeExecutable(join(bin, "ssh"), 'echo "Welcome to GitLab, @test!"\n')
    }
  })

  test.skipIf(Bun.which("nc") === null)("checks the Dolt server named in metadata.json with a connect", async () => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
    const port = server.port
    try {
      const dir = serverClone("dolt-up", `{"dolt_mode": "server", "dolt_server_host": "127.0.0.1", "dolt_server_port": ${port}}`)
      expect((await probeEnv({}, dir))?.dolt).toEqual({ state: "reachable", target: `127.0.0.1:${port}` })
    } finally {
      server.stop(true)
    }
    const dir = serverClone("dolt-down", `{"dolt_mode": "server", "dolt_server_host": "127.0.0.1", "dolt_server_port": ${port}}`)
    expect((await probeEnv({}, dir))?.dolt).toEqual({ state: "unreachable", target: `127.0.0.1:${port}` })
  })

  test("embedded metadata leaves the Dolt check unconfigured", async () => {
    const dir = serverClone("dolt-embedded", '{"dolt_mode": "embedded"}')
    expect((await probeEnv({}, dir))?.dolt).toEqual({ state: "unconfigured", target: "" })
  })

  test("the capacity probe skips them", async () => {
    const probe = parseProbe((await transport.run(PROBE_SCRIPT, ["", "capacity"], { timeoutMs: 20_000 })).stdout)
    expect(probe?.env).toEqual({ serverMode: undefined, gitlab: undefined })
  })
})

describe("probe script", () => {
  test("reports pi, package versions and commits, child-gates hashes, settings, disk, load and the clone", async () => {
    const npm = join(root, "pkgs/npm-a")
    mkdirSync(npm, { recursive: true })
    writeFileSync(join(npm, "package.json"), '{\n  "name": "a",\n  "version": "2.0.0",\n  "dependencies": { "b": "1.0.0" }\n}\n')
    const gates = join(root, "pkgs/gates")
    const extension = join(gates, "plugins/child-gates/pi/extensions/child-gates.ts")
    mkdirSync(join(extension, ".."), { recursive: true })
    writeFileSync(extension, "export default 1\n")
    git(gates, "init", "--quiet", "--initial-branch=main")
    git(gates, "add", "-A")
    git(gates, "commit", "--quiet", "-m", "gates")
    writeExecutable(
      join(bin, "pi"),
      `case "$1" in --version) echo 1.7.0 ;; list) printf 'User packages:\\n  npm:a\\n    %s\\n  git:example.com/org/gates\\n    %s\\n' '${npm}' '${gates}' ;; esac\n`,
    )
    mkdirSync(join(home, "agent"), { recursive: true })
    writeFileSync(join(home, "agent/settings.json"), '{ "child-gates": { "extraPackages": [] } }\n')
    const clone = join(root, "probe-clone")
    git(root, "clone", "--quiet", origin("probed"), clone)
    try {
      const result = await transport.run(PROBE_SCRIPT, [clone], { timeoutMs: 20_000 })
      const probe = parseProbe(result.stdout)
      expect(probe?.pi).toBe("1.7.0")
      expect(probe?.packages.get("user npm:a")).toBe("2.0.0")
      expect(probe?.packages.get("user git:example.com/org/gates")).toBe(git(gates, "rev-parse", "HEAD"))
      const hash = createHash("sha256").update("export default 1\n").digest("hex")
      expect([...(probe?.extensions ?? [])]).toEqual([
        ["git:example.com/org/gates\tplugins/child-gates/pi/extensions/child-gates.ts", hash],
      ])
      expect(probe?.childGatesSettings).toBe(true)
      expect(probe?.diskKb).toBeGreaterThan(0)
      expect(probe?.cpus).toBeGreaterThan(0)
      expect(probe?.load).toBeGreaterThanOrEqual(0)
      const head = git(clone, "rev-parse", "HEAD")
      expect(probe?.clone).toEqual({ head, branch: "main", defaultBranch: "main", upstream: head, dirty: 0 })

      const absent = parseProbe((await transport.run(PROBE_SCRIPT, [join(root, "nowhere")], { timeoutMs: 20_000 })).stdout)
      expect(absent?.clone).toBe("absent")
    } finally {
      rmSync(join(bin, "pi"))
      rmSync(join(bin, "pi.body"))
    }
  })

  test("a failing pi list is reported as a failed inventory", async () => {
    writeExecutable(join(bin, "pi"), `case "$1" in --version) echo 1.7.0 ;; list) printf '  user\\n    npm:partial\\n'; exit 72 ;; esac\n`)
    try {
      const probe = parseProbe((await transport.run(PROBE_SCRIPT, [""], { timeoutMs: 20_000 })).stdout)
      expect(probe?.piListFailed).toBe(true)
      expect(probe?.packages.size).toBe(0)
      writeExecutable(join(bin, "pi"), `case "$1" in --version) echo 1.7.0 ;; list) echo 'No packages installed.' ;; esac\n`)
      const okProbe = parseProbe((await transport.run(PROBE_SCRIPT, [""], { timeoutMs: 20_000 })).stdout)
      expect(okProbe?.piListFailed).toBe(false)
    } finally {
      rmSync(join(bin, "pi"))
      rmSync(join(bin, "pi.body"), { force: true })
    }
  })

  test("the default branch comes from origin when the clone has no local origin/HEAD", async () => {
    const clone = join(root, "probe-clone-nohead")
    git(root, "clone", "--quiet", origin("nohead"), clone)
    git(clone, "remote", "set-head", "origin", "--delete")
    const probe = parseProbe((await transport.run(PROBE_SCRIPT, [clone], { timeoutMs: 20_000 })).stdout)
    expect(probe?.clone).toMatchObject({ branch: "main", defaultBranch: "main" })
  })

  test("a failing git status leaves the dirty count unknown", async () => {
    const clone = join(root, "probe-clone-status")
    git(root, "clone", "--quiet", origin("status"), clone)
    const real = Bun.spawnSync(["sh", "-c", "command -v git"], { env }).stdout.toString().trim()
    writeExecutable(join(bin, "git"), `for a in "$@"; do [ "$a" = status ] && exit 128; done\nexec '${real}' "$@"\n`)
    try {
      const probe = parseProbe((await transport.run(PROBE_SCRIPT, [clone], { timeoutMs: 20_000 })).stdout)
      expect(probe?.clone).toMatchObject({ head: expect.any(String) })
      expect(probe?.clone !== "absent" && probe?.clone?.dirty).toBeUndefined()
    } finally {
      rmSync(join(bin, "git"))
      rmSync(join(bin, "git.body"), { force: true })
    }
  })

  test("capacity mode skips pi and the plan command", async () => {
    const log = join(root, "capacity.log")
    writeExecutable(join(bin, "pi"), `printf '%s\\n' "pi $*" >> '${log}'\n`)
    writeExecutable(join(bin, "child-gates-plan"), `printf '%s\\n' plan >> '${log}'\n`)
    try {
      const probe = parseProbe((await transport.run(PROBE_SCRIPT, ["", "capacity"], { timeoutMs: 20_000 })).stdout)
      expect(probe?.diskKb).toBeGreaterThan(0)
      expect(probe?.cpus).toBeGreaterThan(0)
      expect(existsSync(log)).toBe(false)
    } finally {
      rmSync(join(bin, "pi"))
      rmSync(join(bin, "pi.body"), { force: true })
      rmSync(join(bin, "child-gates-plan"))
      rmSync(join(bin, "child-gates-plan.body"), { force: true })
    }
  })
})
