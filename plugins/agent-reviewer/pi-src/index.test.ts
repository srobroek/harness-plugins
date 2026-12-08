import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import agentReviewer from "./index.ts"
import {
  COMMAND_REASON,
  CREW_GATE_ENV,
  CREW_SESSION_KEY_ENV,
  PR_REVIEWER_TAG,
  prReviewerBlockReason,
  READ_REASON,
  skillDirectories,
  TOOL_REASON,
} from "./pr-reviewer-gate.ts"

const SKILLS = "/pkgs/quality/skills"
const prompt = [
  '<active_agent name="pr-reviewer"/>',
  "",
  "<available_skills>",
  "  <skill>",
  "    <name>quality-code-design</name>",
  `    <location>${SKILLS}/quality-code-design/SKILL.md</location>`,
  "  </skill>",
  "  <skill>",
  "    <name>relative</name>",
  "    <location>skills/relative/SKILL.md</location>",
  "  </skill>",
  "</available_skills>",
].join("\n")

const bash = (command: unknown) => prReviewerBlockReason({ toolName: "bash", input: { command } }, prompt, "/repo", "/home/u")
// The lexical cases use paths that do not exist, so they resolve each path to itself.
const read = (path: unknown, systemPrompt = prompt) =>
  prReviewerBlockReason({ toolName: "read", input: { path } }, systemPrompt, "/repo", "/home/u", (target) => target)

describe("pr-reviewer pi gate on the real file system", () => {
  test("compares canonical paths: a symlink out of a skill directory and an unresolvable path are refused", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-reviewer-gate-")))
    try {
      const skill = join(root, "skills", "quality-code-design")
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, "SKILL.md"), "# skill\n")
      writeFileSync(join(root, "secret.txt"), "secret\n")
      symlinkSync(join(root, "secret.txt"), join(skill, "escape.md"))
      const real = `<available_skills><skill><location>${skill}/SKILL.md</location></skill></available_skills>`
      const readReal = (path: string) => prReviewerBlockReason({ toolName: "read", input: { path } }, real, root, "/home/u")
      expect(readReal(join(skill, "SKILL.md"))).toBeUndefined()
      expect(readReal(join(skill, "escape.md"))).toBe(READ_REASON)
      expect(readReal(join(skill, "missing.md"))).toBe(READ_REASON)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("pr-reviewer pi gate", () => {
  test("allows exactly the two gh reads the prompt names", () => {
    expect(bash("gh pr view 183 --repo srobroek/harness-plugins --json title,body,files,headRefOid")).toBeUndefined()
    expect(bash("gh pr diff 183 --repo srobroek/harness-plugins")).toBeUndefined()
    expect(bash("  gh pr diff 7 --repo o/r.js  ")).toBeUndefined()
  })

  test("refuses any other command, and a gh read joined to another command", () => {
    for (const command of [
      "ls",
      "gh pr diff 183",
      "gh pr view 183 --repo o/r",
      "gh pr merge 183 --repo o/r",
      "gh api repos/o/r",
      "gh pr diff 183 --repo o/r; rm -rf .",
      "gh pr diff 183 --repo o/r && cat ~/.ssh/id_rsa",
      "gh pr diff 183 --repo o/r | sh",
      "gh pr diff 183 --repo o/r > /tmp/x",
      "gh pr diff $(id) --repo o/r",
      "gh pr diff 183 --repo o/`id`",
      "gh pr diff 183 --repo o/r\nrm -rf .",
      "gh pr view 1 --repo o/r --json title --jq .title",
      "gh pr diff 0 --repo o/r",
      undefined,
    ])
      expect({ command, reason: bash(command) }).toEqual({ command, reason: COMMAND_REASON })
  })

  test("allows reads inside a listed skill's directory only", () => {
    expect(read(`${SKILLS}/quality-code-design/SKILL.md`)).toBeUndefined()
    expect(read(`@${SKILLS}/quality-code-design/references/review.md`)).toBeUndefined()
    for (const path of [
      "README.md",
      "/repo/src/index.ts",
      "~/.ssh/id_rsa",
      `${SKILLS}/quality-code-design/../../../../etc/passwd`,
      `${SKILLS}/quality-code-design-evil/SKILL.md`,
      "/repo/skills/relative/SKILL.md",
      undefined,
    ])
      expect({ path, reason: read(path) }).toEqual({ path, reason: READ_REASON })
    expect(read(`${SKILLS}/quality-code-design/SKILL.md`, '<active_agent name="pr-reviewer"/>')).toBe(READ_REASON)
  })

  test("lists the absolute skill directories of the available-skills block", () => {
    expect(skillDirectories(prompt)).toEqual([`${SKILLS}/quality-code-design`])
    expect(skillDirectories(`<location>${SKILLS}/x/SKILL.md</location>`)).toEqual([])
  })

  test("refuses write, edit and any other inherited tool, MCP included", () => {
    for (const toolName of ["write", "edit", "grep", "find", "ls", "mcp", "context7_query-docs", "web_search", "fetch_content", "unknown_tool"])
      expect({ toolName, reason: prReviewerBlockReason({ toolName, input: { path: "/repo/x" } }, prompt, "/repo") }).toEqual({
        toolName,
        reason: TOOL_REASON,
      })
  })

  test("still admits the two gh reads, skill reads and contact_supervisor", () => {
    expect(bash("gh pr diff 7 --repo o/r")).toBeUndefined()
    expect(bash("gh pr view 7 --repo o/r --json title")).toBeUndefined()
    expect(read(`${SKILLS}/quality-code-design/SKILL.md`)).toBeUndefined()
    expect(prReviewerBlockReason({ toolName: "contact_supervisor", input: {} }, prompt, "/repo")).toBeUndefined()
  })
})

describe("agent-reviewer pi extension", () => {
  type Handler = (event: { toolName: string; input: unknown }, ctx: unknown) => unknown
  const register = (sessionName: string | undefined) => {
    let handler: Handler | undefined
    agentReviewer({
      on: (event: string, fn: Handler) => {
        if (event === "tool_call") handler = fn
      },
      getSessionName: () => sessionName,
      registerTool: () => undefined,
    } as never)
    return handler as Handler
  }
  const ctx = (systemPrompt: string, parentSession?: string) => ({
    cwd: "/repo",
    getSystemPrompt: () => systemPrompt,
    sessionManager: { getHeader: () => ({ type: "session", id: "c", ...(parentSession ? { parentSession } : {}) }) },
  })

  test("blocks a pr-reviewer child's other command", () => {
    expect(register("pr-reviewer: review")({ toolName: "bash", input: { command: "cat .env" } }, ctx(prompt, "/p.jsonl"))).toEqual({
      block: true,
      reason: COMMAND_REASON,
    })
  })

  test("blocks a pr-reviewer child's write call through the registered handler", () => {
    expect(register("pr-reviewer: review")({ toolName: "write", input: { path: "/repo/x" } }, ctx(prompt, "/p.jsonl"))).toEqual({
      block: true,
      reason: TOOL_REASON,
    })
  })

  test("blocks a tagged child that has no parent session file, as a child of an in-memory Pi session does", () => {
    const hook = register("pr-reviewer: review")
    for (const toolName of ["edit", "write"])
      expect(hook({ toolName, input: { path: "/repo/x" } }, ctx(prompt))).toEqual({ block: true, reason: TOOL_REASON })
    expect(hook({ toolName: "bash", input: { command: "cat .env" } }, ctx(prompt))).toEqual({ block: true, reason: COMMAND_REASON })
  })

  test("leaves the main session, other agents and an untagged child alone", () => {
    const call = { toolName: "bash", input: { command: "cat .env" } }
    expect(register("main")(call, ctx("plain main prompt"))).toBeUndefined()
    expect(register("code-reviewer")(call, ctx('<active_agent name="code-reviewer"/>', "/p.jsonl"))).toBeUndefined()
    // OMP may name a child session after its agent; only the pi-subagents tag engages the gate.
    expect(register("pr-reviewer")(call, ctx("plain prompt", "/p.jsonl"))).toBeUndefined()
  })

  describe("a Kiro Crew session", () => {
    const crewCtx = (...userTexts: unknown[]) => ({
      cwd: "/repo",
      getSystemPrompt: () => "[AGENT SYSTEM PROMPT]\n# Kiro Crew Worker",
      sessionManager: {
        getHeader: () => ({ type: "session", id: "c" }),
        getEntries: () =>
          userTexts.map((content, i) => ({ type: "message", id: `m${i}`, message: { role: "user", content } })),
      },
    })
    /** Crew wraps a spawn_run task in its own context before the child sees it. */
    const assembled = (task: string) => `[SESSION CONTEXT]\nmemory\n[END OF SESSION CONTEXT]\n[CURRENT USER REQUEST]\n${task}`
    const task = `${PR_REVIEWER_TAG}\nReview PR 7 in o/r.`
    /** The first line the shipped delivery orchestrator tells a Crew caller to put in a pr-reviewer task. */
    const shippedCallerTag = (): string => {
      const body = readFileSync(join(import.meta.dir, "..", "..", "delivery", "pi", "agents", "orchestrator.md"), "utf8")
      return /under Kiro Crew, start its `spawn_run` task with `([^`]+)` on a line of its own/.exec(body)?.[1] ?? ""
    }
    const keys = [CREW_GATE_ENV, CREW_SESSION_KEY_ENV] as const
    const saved = keys.map((key) => process.env[key])
    afterEach(() => {
      keys.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key]
        else process.env[key] = saved[i]
      })
    })

    // Invariant: exactly the pr-reviewer child is gated, never the session that launches it.
    const rows: [string, { gate?: string; key?: string; messages: () => unknown[]; gated: boolean }][] = [
      ["a parent forwarding the tagged brief", { gate: "s", key: "dashboard:chat-1", messages: () => [task], gated: false }],
      ["a cron parent forwarding the tagged brief", { gate: "s", key: "cron:job-1", messages: () => [task], gated: false }],
      ["a tagged spawn_run child", { gate: "s", key: "subagent:abc", messages: () => [assembled(task)], gated: true }],
      ["a tagged child whose task arrives as content parts", { gate: "s", key: "subagent:abc", messages: () => [[{ type: "text", text: assembled(task) }]], gated: true }],
      [
        "a child launched as the shipped delivery caller says",
        { gate: "s", key: "subagent:abc", messages: () => [assembled(`${shippedCallerTag()}\nReview PR 7 in o/r.`)], gated: true },
      ],
      ["a continued child, whose key keeps the original id", { gate: "s", key: "subagent:abc", messages: () => [assembled(task), "Re-review the new head."], gated: true }],
      ["an untagged spawn_run child (another agent)", { gate: "s", key: "subagent:abc", messages: () => [assembled("Review PR 7 in o/r.")], gated: false }],
      ["a child quoting the tag inline", { gate: "s", key: "subagent:abc", messages: () => [assembled(`Quote: ${PR_REVIEWER_TAG} inline`)], gated: false }],
      ["a child given the tag only in a later message", { gate: "s", key: "subagent:abc", messages: () => ["Review PR 7.", task], gated: false }],
      ["a normal Crew session", { gate: "s", key: "dashboard:chat-1", messages: () => ["Fix the build."], gated: false }],
      ["standalone pi with a tagged first message", { messages: () => [task], gated: false }],
      ["a spawn_run child of a non-pi harness", { key: "subagent:abc", messages: () => [assembled(task)], gated: false }],
    ]
    test.each(rows)("%s", (_name, row) => {
      for (const [key, value] of [[CREW_GATE_ENV, row.gate], [CREW_SESSION_KEY_ENV, row.key]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      const hook = register(undefined)
      const context = crewCtx(...row.messages())
      const command = hook({ toolName: "bash", input: { command: "cat .env" } }, context)
      const spawn = hook({ toolName: "mcp__kirocrew_core__spawn_run", input: {} }, context)
      if (row.gated) {
        expect(command).toEqual({ block: true, reason: COMMAND_REASON })
        expect(spawn).toEqual({ block: true, reason: TOOL_REASON })
        expect(hook({ toolName: "bash", input: { command: "gh pr diff 7 --repo o/r" } }, context)).toBeUndefined()
      } else {
        expect(command).toBeUndefined()
        expect(spawn).toBeUndefined()
      }
    })

    test("standalone pi still gates a pi-subagents pr-reviewer child by its prompt tag", () => {
      for (const key of keys) delete process.env[key]
      expect(register("pr-reviewer: review")({ toolName: "bash", input: { command: "cat .env" } }, ctx(prompt, "/p.jsonl"))).toEqual({
        block: true,
        reason: COMMAND_REASON,
      })
    })
  })
})
