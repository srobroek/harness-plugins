import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, } from "node:fs"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"

/** The runner's store flags, as the gate writes them: the real path held, the path as named. */
const _runnerStore = (store: string): string[] => ["--beads-store", realpathSync(store), "--beads-store-selected", store]


const HOOK = join(import.meta.dir, "claude-hook.ts")

/**
 * Each test starts Bun or Node subprocesses. Measured: a hook test runs in about 0.2 s alone and
 * passed the 5 s default under a full `bun run check`.
 */
const SPAWN_MS = 30_000

let root = ""
let repo = ""
let bin = ""
let cacheDir = ""
beforeAll(() => {
  root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-hook-process-"))
  repo = join(root, "repo")
  bin = join(root, "bin")
  cacheDir = join(root, "verdicts")
  mkdirSync(join(repo, ".beads"), { recursive: true })
  // The fake bd answers `bd where` with this repo's store, as the real one does.
  const repoStore = realpathSync(join(repo, ".beads"))
  mkdirSync(bin)
  // A bd that answers `prime` and takes FAKE_BD_DELAY seconds to list gates.
  writeExecutable(
    join(bin, "bd"),
    `#!/bin/sh\ncase "$1" in\n  prime) printf "PRIME CONTEXT" ;;\n  where) printf '{"path":"${JSON.stringify(repoStore).slice(1, -1)}"}' ;;\n  gate) sleep "\${FAKE_BD_DELAY:-0}"; printf '{"data":[],"schema_version":1}' ;;\n  *) printf "{}" ;;\nesac\n`,
  )
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

type Run = { code: number; stdout: string; stderr: string }

async function hook(
  sub: string | undefined,
  stdin: string,
  env: Record<string, string> = {},
  where: { cwd: string; bin: string } = { cwd: repo, bin },
): Promise<Run> {
  const proc = Bun.spawn(["bun", HOOK, ...(sub === undefined ? [] : [sub])], {
    cwd: where.cwd,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: `${where.bin}:${process.env.PATH}`,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      BEADS_GATE_VERDICT_DIR: cacheDir,
      // The actor names the machine; a fixed label keeps the expected actor the same everywhere.
      BEADS_NODE_ID: "testhost",
      ...env,
    },
  })
  const [stdout, stderr, code] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text(), await proc.exited]
  return { code, stdout, stderr }
}

const bash = (command: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "s1", cwd: repo, tool_name: "Bash", tool_input: { command }, tool_use_id: "t1", ...extra })

describe("beads claude-hook executable: pre-tool-use", () => {
  test("does not refuse a for loop or an edit, and exits 0", async () => {
    for (const command of ["bd edit proj-1", "for b in 1 2; do echo $b; done"]) {
      const run = await hook("pre-tool-use", bash(command))
      expect(run.code).toBe(0)
      expect(run.stdout).not.toContain("deny")
    }
  }, SPAWN_MS)

  test("rewrites a subagent's bd command with its actor", async () => {
    const run = await hook("pre-tool-use", bash("bd show proj-1", { agent_id: "a1", agent_type: "explore" }))
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout).hookSpecificOutput.updatedInput.command).toBe("unset BEADS_ACTOR; export BD_ACTOR='claude/testhost/s1/explore/a1'; bd show proj-1")
  }, SPAWN_MS)

  test("says nothing about a command no gate looks at", async () => {
    expect(await hook("pre-tool-use", bash("ls -la"))).toEqual({ code: 0, stdout: "", stderr: "" })
  }, SPAWN_MS)

  test.each([
    ["input that is not JSON", "pre-tool-use", "not json"],
    ["empty input", "pre-tool-use", ""],
    ["an unknown subcommand", "frobnicate", "{}"],
    ["no subcommand", undefined, "{}"],
  ])("a failure on %s exits 0 with no decision", async (_, sub, stdin) => {
    const run = await hook(sub, stdin)
    expect(run.code).toBe(0)
    expect(run.stdout).toBe("")
  }, SPAWN_MS)

  test("a malformed input is reported on stderr only", async () => {
    expect((await hook("pre-tool-use", "not json")).stderr).toContain("srobroek beads hook:")
  }, SPAWN_MS)
})

describe("beads claude-hook executable: session-start", () => {
  test("prints bd prime as context and appends the store pin to CLAUDE_ENV_FILE", async () => {
    const envFile = join(root, "claude-env")
    const run = await hook("session-start", JSON.stringify({ session_id: "s1", cwd: repo, hook_event_name: "SessionStart" }), {
      CLAUDE_ENV_FILE: envFile,
    })
    expect(run.code).toBe(0)
    const output = JSON.parse(run.stdout).hookSpecificOutput
    expect(output.hookEventName).toBe("SessionStart")
    expect(output.additionalContext).toContain("PRIME CONTEXT")
    expect(existsSync(envFile)).toBe(true)
    expect(readFileSync(envFile, "utf8")).toContain(`export BEADS_DIR='`)
  }, SPAWN_MS)

  test("without CLAUDE_ENV_FILE it still prints the context and exits 0", async () => {
    const run = await hook("session-start", JSON.stringify({ session_id: "s1", cwd: repo }))
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout).hookSpecificOutput.additionalContext).toContain("PRIME CONTEXT")
  }, SPAWN_MS)

  test("a failure exits 0 with no output", async () => {
    expect(await hook("session-start", "{")).toMatchObject({ code: 0, stdout: "" })
  }, SPAWN_MS)
})
