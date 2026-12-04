import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { decideShell, withActorPrefix } from "./shell-gates.ts"
import { gateDeps } from "./test-support.ts"

// Real child processes; 30 s leaves headroom for a loaded machine (AGENTS.md, Testing).
setDefaultTimeout(30_000)

describe("decideShell", () => {
  let root = ""
  let store = ""
  beforeAll(() => {
    root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-shell-gates-"))
    store = join(root, ".beads")
    mkdirSync(store)
    writeFileSync(join(store, "metadata.json"), "{}")
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const deps = (overrides: Parameters<typeof gateDeps>[0] = {}) =>
    gateDeps({ env: { PATH: process.env.PATH, BEADS_DIR: store }, ...overrides })

  test("refuses no command for policy: unparseable text, closes, unclaims, gate beads and PR creation all pass", async () => {
    for (const command of [
      "echo 'unterminated",
      "bd close 'proj-1",
      "bd update proj-gate --status closed",
      'bd close proj-gate --reason "x"',
      "bd unclaim proj-1",
      "bd edit proj-1",
      "gh pr create --title t --body 'no trailer here'",
      "for b in 1 2 3; do echo item-$b; done",
      "for b in 1 2; do bd show proj-$b; done",
    ]) {
      expect(await decideShell(command, root, deps({ options: { gates: { "bd-embedded-write-lock": false } } }))).toMatchObject({ kind: "allow" })
    }
  })

  test("a benign for loop passes through unchanged", async () => {
    const command = "for p in a b; do echo == $p; ls x/$p | grep -v y; done"
    expect(await decideShell(command, root, deps())).toEqual({ kind: "allow", command, advisories: [] })
  })

  test("a bd write behind a for loop still runs under the embedded-store runner", async () => {
    const decision = await decideShell("for b in 1 2; do bd update proj-1 --claim; done", root, deps())
    if (decision.kind !== "allow") throw new Error(JSON.stringify(decision))
    expect(decision.command).toContain("bd-embedded-write-runner.ts")
  })

  test("an apostrophe in a double-quoted default does not stop an ordinary command", async () => {
    for (const command of [
      `echo "\${X:-can't}"`,
      `echo "\${X:-it's} and \${Y:-isn't}"`,
      `echo "\${X:-{}"`,
      `echo "\${X:-$(printf '{"a":1}')}"`,
    ]) {
      expect(await decideShell(command, root, deps())).toMatchObject({ kind: "allow" })
    }
  })

  test("a main-session create that names no actor passes without an actor advisory", async () => {
    const decision = await decideShell("bd create --title t", root, deps())
    expect(decision).toMatchObject({ kind: "allow", advisories: [] })
  })

  test("warns, without refusing, a subagent command that clears its injected actor", async () => {
    const decision = await decideShell("BD_ACTOR= bd create --title t", root, deps({ actor: "a/b/c" }))
    expect(decision.kind).toBe("allow")
    if (decision.kind === "allow") {
      const text = decision.advisories.join("\n")
      expect(text).toContain("BD_ACTOR")
      expect(text).not.toContain("set a literal")
    }
  })

  test.each([
    [undefined, 30000],
    [45000, 45000],
    [0, 0],
  ])("forwards embeddedWriteWaitMs %p to the runner as %p ms", async (configured, expected) => {
    const options = configured === undefined ? {} : { embeddedWriteWaitMs: configured }
    const decision = await decideShell("bd update proj-1 --claim", root, deps({ actor: "a/b/c", options }))
    if (decision.kind !== "allow") throw new Error(JSON.stringify(decision))
    expect(decision.command).toContain(`--beads-wait-ms ${expected} -- bd update`)
  })

  test.each([
    ['BEADS_ACTOR=opencode/o/t bd comments add proj-1 "fix in progress; say retry; bd create x"'],
    ['bd comments add proj-1 "fix in progress; say retry; bd create x"'],
    ['bd comments add proj-1 "bd create foo"'],
    ["FOO=1 BEADS_ACTOR=x bd create --title t"],
  ])("does not refuse %s", async (command) => {
    expect(await decideShell(command, root, deps())).not.toMatchObject({ gate: "bd-actor-gate" })
  })

  test("a subagent is warned about a real create after quoted text mentioning an actor", async () => {
    const decision = await decideShell('echo "BEADS_ACTOR=x"; BD_ACTOR= bd create --title t', root, deps({ actor: "a/b/c" }))
    expect(decision.kind).toBe("allow")
    if (decision.kind === "allow") expect(decision.advisories.join("\n")).toContain("BEADS_ACTOR")
  })

  test("runs an embedded write under the runner and keeps the actor prefix outermost", async () => {
    const decision = await decideShell("bd update proj-1 --claim", root, deps({ actor: "opencode/r/general/s" }))
    if (decision.kind !== "allow") throw new Error(JSON.stringify(decision))
    const held = realpathSync(store)
    // The store as named rides along for the runner's last check, whether or not it is canonical.
    expect(decision.command).toBe(
      `unset BEADS_ACTOR; export BD_ACTOR='opencode/r/general/s'; BEADS_DOLT_SHARED_SERVER= BEADS_DIR='${held}' BEADS_DB= BD_DB= '/opt/bun' '/opt/beads/src/bd-embedded-write-runner.ts' --beads-store '${held}' --beads-store-selected '${store}' --beads-wait-ms 30000 -- bd update proj-1 --claim`,
    )
  })

  test("leaves reads unwrapped", async () => {
    const decision = await decideShell("bd show proj-1 --json", root, deps())
    expect(decision).toEqual({ kind: "allow", command: "bd show proj-1 --json", advisories: [] })
  })

})

describe("helpers", () => {
  test("withActorPrefix quotes the actor", () => {
    expect(withActorPrefix("bd list", "it's")).toBe("unset BEADS_ACTOR; export BD_ACTOR='it'\\''s'; bd list")
  })
})

describe("a write whose store is not settled when it is checked", () => {
  // Ledgers A and B are embedded stores; `bare` has no ledger at all.
  let root = ""
  let storeA = ""
  let storeB = ""
  let bare = ""
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-unsettled-")))
    storeA = join(root, "a", ".beads")
    storeB = join(root, "b", ".beads")
    bare = join(root, "bare")
    for (const store of [storeA, storeB]) {
      mkdirSync(store, { recursive: true })
      writeFileSync(join(store, "metadata.json"), "{}")
    }
    mkdirSync(bare)
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const realRunner = () => ({ interpreter: process.execPath, script: join(import.meta.dir, "bd-embedded-write-runner.ts") })

  test("a store link that moves from A to B between the check and the run is refused", async () => {
    const link = join(root, "link")
    symlinkSync(storeA, link)
    const bin = join(root, "bin")
    const ran = join(root, "bd-ran")
    mkdirSync(bin)
    writeExecutable(join(bin, "bd"), `#!/bin/sh\nprintf '%s' "$BEADS_DIR" > ${JSON.stringify(ran)}\n`)
    const env = { PATH: `${bin}:${process.env.PATH}`, BEADS_DIR: link }
    const decision = await decideShell(
      "bd update proj-1 --status open",
      bare,
      gateDeps({ env, runnerLookup: realRunner }),
    )
    if (decision.kind !== "allow") throw new Error(JSON.stringify(decision))
    rmSync(link)
    symlinkSync(storeB, link)
    const run = Bun.spawnSync(["/bin/sh", "-c", decision.command], { cwd: bare, env, stdout: "pipe", stderr: "pipe" })
    expect(existsSync(ran)).toBe(false)
    expect(run.exitCode).not.toBe(0)
    expect(run.stderr.toString()).toContain(link)
  })

  test("a canonical store directory that becomes a link to another store before the run is refused", async () => {
    const repo = join(root, "swap")
    const store = join(repo, ".beads")
    mkdirSync(store, { recursive: true })
    writeFileSync(join(store, "metadata.json"), "{}")
    const bin = join(root, "swap-bin")
    const ran = join(root, "swap-bd-ran")
    mkdirSync(bin)
    writeExecutable(join(bin, "bd"), `#!/bin/sh\nprintf '%s' "$BEADS_DIR" > ${JSON.stringify(ran)}\n`)
    const env = { PATH: `${bin}:${process.env.PATH}`, BEADS_DIR: store }
    const decision = await decideShell(
      "bd update proj-1 --status open",
      bare,
      gateDeps({ env, runnerLookup: realRunner }),
    )
    if (decision.kind !== "allow") throw new Error(JSON.stringify(decision))
    renameSync(store, join(repo, ".beads-checked"))
    symlinkSync(storeB, store)
    const run = Bun.spawnSync(["/bin/sh", "-c", decision.command], { cwd: bare, env, stdout: "pipe", stderr: "pipe" })
    expect(existsSync(ran)).toBe(false)
    expect(run.exitCode).toBe(120)
  })

  test.each([
    ["a run-time export, with no store in reach", "export BEADS_DIR=$X; bd update proj-1 --status open"],
    ["an export behind &&", `false && export BEADS_DIR=<B>; bd update proj-1 --status open`],
    ["an export behind ||", `true || export BEADS_DIR=<B>; bd update proj-1 --status open`],
    ["an export inside if", `if false; then export BEADS_DIR=<B>; fi; bd update proj-1 --status open`],
  ])("a write after %s is refused", async (_case, shape) => {
    const command = shape.replace("<B>", storeB)
    const decision = await decideShell(command, bare, gateDeps({ env: { PATH: process.env.PATH }, runnerLookup: realRunner }))
    expect(decision.kind).toBe("block")
  })

  test("a read after an export behind && runs as written", async () => {
    const command = `false && export BEADS_DIR=${storeB}; bd show proj-1`
    const decision = await decideShell(command, bare, gateDeps({ env: { PATH: process.env.PATH } }))
    expect(decision).toMatchObject({ kind: "allow", command })
  })
})
