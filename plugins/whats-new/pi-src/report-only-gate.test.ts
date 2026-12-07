import { describe, expect, test } from "bun:test"
import registerReportOnlyGate, { ACTIVE_ENTRY, blocksWhatsNewToolCall, isWhatsNewWorkflow, loadsWhatsNewSkill, REPORT_ONLY_REASON, readonlyByEnv, reportOnlyBlockReason, runsWhatsNewSkillCommand } from "./report-only-gate.js"

const activePrompt = '<active_agent name="whats-new"/>\nReport only.'

describe("report-only pi gate", () => {
  test("detects pi-subagents child identity using its active-agent prompt tag", () => {
    expect(isWhatsNewWorkflow(activePrompt, "worker: researching", true)).toBe(true)
    expect(isWhatsNewWorkflow("ordinary prompt", "whats-new: research", true)).toBe(true)
    expect(isWhatsNewWorkflow("ordinary prompt", "whats-new: research", false)).toBe(false)
    expect(isWhatsNewWorkflow("ordinary prompt", "worker: research", true)).toBe(false)
  })

  test("blocks manifest writes/edits and installers only in whats-new child workflow", () => {
    for (const toolName of ["write", "edit"]) {
      for (const field of ["path", "file_path"]) {
        expect(blocksWhatsNewToolCall({ toolName, input: { [field]: "/tmp/npm/package.json" } }, activePrompt, "whats-new: research", true)).toBe(true)
      }
    }
    expect(blocksWhatsNewToolCall({ toolName: "bash", input: { command: "sudo npm install zod" } }, activePrompt, "whats-new: research", true)).toBe(true)
    expect(blocksWhatsNewToolCall({ toolName: "bash", input: { command: "npm view zod versions --json" } }, activePrompt, "whats-new: research", true)).toBe(false)
    expect(blocksWhatsNewToolCall({ toolName: "write", input: { path: "/tmp/REPORT.md" } }, activePrompt, "whats-new: research", true)).toBe(false)
    expect(blocksWhatsNewToolCall({ toolName: "write", input: { path: "/tmp/package.json" } }, "ordinary prompt", "main", false)).toBe(false)
  })

  test("returns a clear denial reason for blocked calls", () => {
    expect(reportOnlyBlockReason({ toolName: "write", input: { path: "package.json" } })).toBe(REPORT_ONLY_REASON)
  })
})

describe("skill-keyed gate", () => {
  type Handler = (event: unknown, ctx: unknown) => unknown
  const mount = (sessionFile: { type: string; customType: string; data: unknown }[] = []) => {
    const handlers = new Map<string, Handler>()
    registerReportOnlyGate({
      on(event: string, handler: Handler) { handlers.set(event, handler) },
      getSessionName() { return "pi session" },
      appendEntry(customType: string, data: unknown) { sessionFile.push({ type: "custom", customType, data }) },
    } as never)
    const parentCtx = {
      getSystemPrompt: () => "ordinary prompt",
      sessionManager: { getHeader: () => ({}), getEntries: () => sessionFile },
    }
    const call = (toolName: string, input: unknown) => handlers.get("tool_call")?.({ toolName, input }, parentCtx)
    const start = (reason: string) => handlers.get("session_start")?.({ reason }, parentCtx)
    return { handlers, call, start, sessionFile }
  }
  const manifestWrite = { path: "/repo/package.json" }

  test("a parent session without the skill keeps manifest writes", () => {
    const { call } = mount()
    expect(call("write", manifestWrite)).toBeUndefined()
  })

  test("reading the skill's SKILL.md turns the gate on for the session", () => {
    const { call } = mount()
    expect(call("read", { path: "/home/u/.pi/agent/npm/node_modules/@srobroek/pi-whats-new/skills/whats-new/SKILL.md" })).toBeUndefined()
    expect(call("write", manifestWrite)).toMatchObject({ block: true, reason: REPORT_ONLY_REASON })
    expect(call("bash", { command: "npm install left-pad" })).toMatchObject({ block: true })
    expect(call("write", { path: "/repo/notes.md" })).toBeUndefined()
  })

  test("/skill:whats-new turns the gate on, and a new session resets it", () => {
    const { handlers, call } = mount()
    expect(handlers.get("input")?.({ text: "/skill:whats-new react 18 to 19" }, {})).toEqual({ action: "continue" })
    expect(call("edit", manifestWrite)).toMatchObject({ block: true })
    // A new session has a new, empty session file: the next extension instance starts inactive.
    const fresh = mount()
    fresh.start("new")
    expect(fresh.call("edit", manifestWrite)).toBeUndefined()
  })

  test("activation is written to the session file once", () => {
    const { call, sessionFile } = mount()
    call("read", { path: "skills/whats-new/SKILL.md" })
    call("read", { path: "skills/whats-new/SKILL.md" })
    expect(sessionFile).toEqual([{ type: "custom", customType: ACTIVE_ENTRY, data: { active: true } }])
  })

  for (const reason of ["reload", "resume"]) {
    test(`a ${reason} of an active session keeps the gate on`, () => {
      const first = mount()
      first.call("read", { path: "skills/whats-new/SKILL.md" })
      // pi rebinds a fresh extension instance over the same session file, then emits session_start.
      const again = mount(first.sessionFile)
      again.start(reason)
      expect(again.call("write", manifestWrite)).toMatchObject({ block: true, reason: REPORT_ONLY_REASON })
      // The same instance seeing session_start again (in-place reload) stays on too.
      first.start(reason)
      expect(first.call("write", manifestWrite)).toMatchObject({ block: true })
    })
  }

  test("a resumed session that never loaded the skill stays off", () => {
    const { call, start } = mount([{ type: "custom", customType: "other-plugin", data: {} }])
    start("resume")
    expect(call("write", manifestWrite)).toBeUndefined()
  })

  test("Kiro Crew's native skill_search read turns the gate on", () => {
    const { call } = mount()
    expect(call("mcp__kirocrew_core__skill_search", { action: "read", key: "whats-new" })).toBeUndefined()
    expect(call("write", manifestWrite)).toMatchObject({ block: true })
  })

  test("WHATS_NEW_READONLY=1 turns the gate on", () => {
    const { call } = mount()
    process.env.WHATS_NEW_READONLY = "1"
    try {
      expect(call("write", manifestWrite)).toMatchObject({ block: true })
    } finally {
      delete process.env.WHATS_NEW_READONLY
    }
  })

  test("skill detection helpers", () => {
    expect(loadsWhatsNewSkill({ toolName: "read", input: { path: "skills/whats-new/SKILL.md" } })).toBe(true)
    expect(loadsWhatsNewSkill({ toolName: "read", input: { path: "skills/whats-new-extra/SKILL.md" } })).toBe(false)
    expect(loadsWhatsNewSkill({ toolName: "read", input: { path: "skills/whats-new/references/recipes.md" } })).toBe(false)
    expect(loadsWhatsNewSkill({ toolName: "write", input: { path: "skills/whats-new/SKILL.md" } })).toBe(false)
    expect(runsWhatsNewSkillCommand("/skill:whats-new")).toBe(true)
    expect(loadsWhatsNewSkill({ toolName: "skill_search", input: { action: "read", key: "whats-new" } })).toBe(true)
    expect(loadsWhatsNewSkill({ toolName: "mcp__kirocrew_core__skill_search", input: { action: "read", key: "srobroek/whats-new" } })).toBe(true)
    expect(loadsWhatsNewSkill({ toolName: "skill_search", input: { action: "search", query: "whats-new" } })).toBe(false)
    expect(loadsWhatsNewSkill({ toolName: "skill_search", input: { action: "read", key: "whats-newer" } })).toBe(false)
    expect(loadsWhatsNewSkill({ toolName: "not_skill_search", input: { action: "read", key: "whats-new" } })).toBe(false)
    expect(runsWhatsNewSkillCommand("/skill:whats-newer")).toBe(false)
    expect(readonlyByEnv({ WHATS_NEW_READONLY: "1" })).toBe(true)
    expect(readonlyByEnv({})).toBe(false)
  })
})
