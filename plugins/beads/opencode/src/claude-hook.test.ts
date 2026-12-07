import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { NO_WORKAROUND } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { type ClaudeDeps, CONTEXT_CAP, claudeDecision, claudeFailureDecision, type HookInput, sessionContext, sessionStart } from "./claude-hook.ts"

let root = ""
beforeAll(() => {
  root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-claude-hook-"))
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const deps = (): ClaudeDeps => ({
  env: { PATH: process.env.PATH },
  pinFor: () => undefined,
  runnerLookup: () => ({ interpreter: "/opt/bun", script: "/opt/beads/dist/bd-embedded-write-runner.js" }),
})

const bash = (command: string, extra: Partial<HookInput> = {}): HookInput => ({
  session_id: "s1",
  cwd: root,
  tool_name: "Bash",
  tool_input: { command, description: "Run it", timeout: 120000 },
  tool_use_id: "toolu_1",
  ...extra,
})

describe("claudeDecision", () => {
  test.each([
    ["a quote-split gh", "g''h pr create --title t --body x"],
    ["a variable command word with pr create", "$GH pr create --title t --body x"],
    ["a plain gh pr create", "gh pr create --title t --body x"],
    ["a for loop over beads", "for b in 1 2; do bd update proj-$b --claim; done"],
  ])("%s is not refused", async (_name, command) => {
    const output = await claudeDecision(bash(command), deps())
    expect(JSON.stringify(output ?? {})).not.toContain("deny")
  })

  test("a command with no bd, git or gh word, even without its quotes, still runs unchanged", async () => {
    expect(await claudeDecision(bash("echo 'hello' && ls \"x\""), deps())).toBeUndefined()
  })

  test("a subagent's bd command gets its actor, and the rest of the tool input is kept", async () => {
    const output = await claudeDecision(bash("bd show proj-1", { agent_id: "a1", agent_type: "explore" }), deps())
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: {
          command: "unset BEADS_ACTOR; export BD_ACTOR='claude/testhost/s1/explore/a1'; bd show proj-1",
          description: "Run it",
          timeout: 120000,
        },
      },
    })
  })

  test("a main-session bd command runs unchanged: it has no plugin actor", async () => {
    expect(await claudeDecision(bash("bd show proj-1"), deps())).toBeUndefined()
  })

  test("a subagent's actor replaces one set in the server environment", async () => {
    const output = await claudeDecision(bash("bd show proj-1", { agent_id: "a1", agent_type: "explore" }), {
      ...deps(),
      env: { PATH: process.env.PATH, BEADS_ACTOR: "server/me" },
    })
    expect(output?.hookSpecificOutput.updatedInput?.command).toStartWith("unset BEADS_ACTOR; export BD_ACTOR='claude/testhost/s1/explore/a1'; ")
  })

  test("a subagent's command no gate looks at still starts with its actor, so a script it runs writes under it", async () => {
    const output = await claudeDecision(bash("./scripts/file-issues.sh", { agent_id: "a1", agent_type: "explore" }), deps())
    expect(output?.hookSpecificOutput.updatedInput).toEqual({
      command: "unset BEADS_ACTOR; export BD_ACTOR='claude/testhost/s1/explore/a1'; ./scripts/file-issues.sh",
      description: "Run it",
      timeout: 120000,
    })
  })

  test("a write-lock refusal ends with the no-workaround sentence, with nothing after it", async () => {
    const project = join(root, "locked")
    mkdirSync(join(project, ".beads"), { recursive: true })
    writeFileSync(join(project, ".beads", "metadata.json"), "{}")
    const output = await claudeDecision(bash("echo $(bd close proj-1)", { cwd: project }), {
      ...deps(),
      env: { PATH: process.env.PATH, BEADS_DIR: join(project, ".beads") },
    })
    const hook = output?.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined
    expect(hook?.permissionDecision).toBe("deny")
    expect(hook?.permissionDecisionReason).toContain("The Beads write lock cannot run this command")
    expect(hook?.permissionDecisionReason?.endsWith(NO_WORKAROUND)).toBe(true)
  })

  test.each([
    ["a command without bd, git or gh", bash("ls -la && echo bdx")],
    ["another tool", { ...bash("bd create --title t"), tool_name: "Read" }],
    ["an empty command", bash("  ")],
  ])("leaves %s alone", async (_, input) => {
    expect(await claudeDecision(input, deps())).toBeUndefined()
  })
})

describe("sessionContext", () => {
  test("drops advisories from the end before cutting bd prime", () => {
    expect(sessionContext("P".repeat(20), ["A".repeat(5), "B".repeat(5)], 32)).toBe(`${"P".repeat(20)}\n\n${"A".repeat(5)}`)
  })

  test("cuts an oversized bd prime to the cap and says so", () => {
    const text = sessionContext("P".repeat(CONTEXT_CAP * 2), ["advisory"])
    expect(text).toHaveLength(CONTEXT_CAP)
    expect(text).toEndWith("run `bd prime` for the rest]")
  })
})

describe("sessionStart", () => {
  test("injects bd prime with the advisories and pins the store for later shells", async () => {
    const checkout = join(root, "checkout")
    mkdirSync(join(checkout, ".beads"), { recursive: true })
    // The pinned store is the one prime reads, so it exists.
    mkdirSync(join(root, "stores", "it's"), { recursive: true })
    const result = await sessionStart(
      { session_id: "s1", cwd: checkout },
      {
        env: { PATH: process.env.PATH },
        run: async (_cwd, args) => (args[0] === "prime" ? { output: "PRIME\n" } : { failure: "unexpected" }),
        pinFor: () => join(root, "stores", "it's"),
        start: { hooksAdvisory: () => "HOOKS", identity: () => "repo" },
      },
    )
    expect(result).toEqual({
      output: { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "PRIME\n\nHOOKS" } },
      exports: [
        "export BEADS_DOLT_SHARED_SERVER=''",
        `export BEADS_DIR='${root}/stores/it'\\''s'`,
        `export HARNESS_BEADS_PIN='${root}/stores/it'\\''s'`,
      ],
    })
  })

  test("an explicit BEADS_DIR is left alone and an empty context prints nothing", async () => {
    const result = await sessionStart(
      { cwd: join(root, "nowhere") },
      { env: { BEADS_DIR: "/elsewhere" }, pinFor: () => undefined, start: { hooksAdvisory: () => undefined } },
    )
    expect(result).toEqual({ exports: [] })
  })
})

describe("a session started from another repository's pinned shell", () => {
  // Claude Code inherits the pin a beads-pinned shell exported for repository A.
  const inherited = (store: string): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    BEADS_DIR: store,
    HARNESS_BEADS_PIN: store,
  })

  /** `BEADS_DIR` as a later Bash call sees it, once Claude Code sources the exported lines. */
  function bashBeadsDir(exports: string[], env: NodeJS.ProcessEnv): string {
    const script = `${exports.join("\n")}\nprintf %s "\${BEADS_DIR-}"`
    return execFileSync("/bin/sh", ["-c", script], { env, encoding: "utf8" })
  }

  test("prime and the advisories read the session's own store", async () => {
    const a = join(root, "pinned-a", ".beads")
    const b = join(root, "pinned-b")
    mkdirSync(a, { recursive: true })
    mkdirSync(join(b, ".beads"), { recursive: true })
    const primed: (string | undefined)[] = []
    const result = await sessionStart(
      { cwd: b },
      {
        env: inherited(a),
        run: async (_cwd, args, _deadline, env) => {
          if (args[0] === "prime") primed.push(env.BEADS_DIR)
          return { output: "PRIME\n" }
        },
        pinFor: (cwd) => join(cwd, ".beads"),
        start: { hooksAdvisory: () => undefined, identity: (cwd) => cwd },
      },
    )
    expect(primed).toEqual([join(b, ".beads")])
    expect(result.output?.hookSpecificOutput.additionalContext).toBe("PRIME")
    expect(bashBeadsDir(result.exports, inherited(a))).toBe(join(b, ".beads"))
  })

  test("in a directory without a store, Bash drops the old pin as the gates do", async () => {
    const a = join(root, "pinned-only-a", ".beads")
    mkdirSync(a, { recursive: true })
    writeFileSync(join(a, "metadata.json"), "{}")
    const bare = join(root, "pinned-bare")
    mkdirSync(bare, { recursive: true })
    const start = await sessionStart(
      { cwd: bare },
      { env: inherited(a), run: async () => ({ output: "" }), pinFor: () => undefined, start: { hooksAdvisory: () => undefined } },
    )
    expect(bashBeadsDir(start.exports, inherited(a))).toBe("")
    // The gates see no store either, so the write runs as typed, not under A's lock.
    const output = await claudeDecision(bash("bd create --title t", { cwd: bare }), { ...deps(), env: inherited(a) })
    expect(output?.hookSpecificOutput.updatedInput).toBeUndefined()
  })
})

describe("claudeFailureDecision", () => {
  const env = { PATH: process.env.PATH, BD_ACTOR: "claude/pace/s1/coder/a1", BEADS_ACTOR: undefined }
  const failed = (command: string, error: string, extra: Partial<HookInput> = {}): HookInput => ({ ...bash(command), error, ...extra })
  const claimed = (holder: string) =>
    `Exit code 1\nError updating proj-1: issue already claimed by ${holder}\nError: 1 of 1 issues failed to update\n  proj-1: updating issue: issue already claimed by ${holder}`
  const refusal = claimed("claude/s1/coder/a1")
  const jsonRefusal = (holder: string) =>
    `Exit code 1\n{"error":"1 of 1 issues failed to update","failed":[{"id":"proj-1","error":"updating issue: issue already claimed by ${holder}"}],"schema_version":1}`
  const move = "bd update proj-1 -a claude/pace/s1/coder/a1 --if-assignee claude/s1/coder/a1 --if-status in_progress"

  test("a refused claim of a subagent shows the guarded move as context", () => {
    const output = claudeFailureDecision(failed("bd update proj-1 --claim", refusal, { agent_id: "a1", agent_type: "coder" }), { env: { PATH: "", BEADS_NODE_ID: "pace" } })
    expect(output?.hookSpecificOutput.hookEventName).toBe("PostToolUseFailure")
    expect(output?.hookSpecificOutput.additionalContext).toStartWith(`${move}\n`)
  })

  test("a main session uses the actor of its environment; a refused close and claim both get the move", () => {
    const e = { ...env, BEADS_NODE_ID: "pace" }
    const close = 'Exit code 1\ncannot close proj-1: assignee is "claude/s1/coder/a1", actor is "claude/pace/s1/coder/a1"; reclaim or use --force to override'
    expect(claudeFailureDecision(failed("bd close proj-1", close), { env: e })?.hookSpecificOutput.additionalContext).toStartWith(`${move}\n`)
    expect(claudeFailureDecision(failed("bd claim proj-1", refusal), { env: e })?.hookSpecificOutput.additionalContext).toStartWith(`${move}\n`)
  })

  test("a refused claim with --json shows the move; another holder's does not", () => {
    const e = { ...env, BEADS_NODE_ID: "pace" }
    expect(claudeFailureDecision(failed("bd update proj-1 --claim --json", jsonRefusal("claude/s1/coder/a1")), { env: e })?.hookSpecificOutput.additionalContext).toStartWith(`${move}\n`)
    expect(claudeFailureDecision(failed("bd update proj-1 --claim --json", jsonRefusal("claude/s1/coder/a2")), { env: e })).toBeUndefined()
  })

  test("another holder, a non-Bash tool, or no failure text gets nothing", () => {
    const e = { ...env, BEADS_NODE_ID: "pace" }
    expect(claudeFailureDecision(failed("bd update proj-1 --claim", claimed("claude/s1/coder/a2")), { env: e })).toBeUndefined()
    expect(claudeFailureDecision(failed("bd update proj-1 --claim", refusal, { tool_name: "Edit" }), { env: e })).toBeUndefined()
    expect(claudeFailureDecision(bash("bd update proj-1 --claim"), { env: e })).toBeUndefined()
  })
})
