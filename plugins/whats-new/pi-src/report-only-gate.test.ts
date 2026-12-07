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
  type Entry = { type: string; customType?: string; data?: unknown; message?: unknown }
  const mount = (sessionFile: Entry[] = []) => {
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
    let ids = 0
    const call = (toolName: string, input: unknown) => handlers.get("tool_call")?.({ toolName, input }, parentCtx)
    // Runs a tool the way pi does: tool_call, then tool_result, then the result message is saved to the session.
    const run = (toolName: string, input: unknown, result: { text?: string; isError?: boolean } = {}) => {
      const toolCallId = `call-${++ids}`
      const blocked = handlers.get("tool_call")?.({ toolName, toolCallId, input }, parentCtx)
      if (blocked) return blocked
      const content = result.text === undefined ? [] : [{ type: "text", text: result.text }]
      const isError = result.isError ?? false
      handlers.get("tool_result")?.({ toolName, toolCallId, input, content, isError }, parentCtx)
      sessionFile.push({ type: "message", message: { role: "toolResult", toolCallId, toolName, content, isError } })
      return undefined
    }
    const skillBody = "---\nname: whats-new\n---\n# What's new\n"
    const load = (toolName: string, input: unknown) => run(toolName, input, { text: skillBody })
    const start = (reason: string) => handlers.get("session_start")?.({ reason }, parentCtx)
    return { handlers, call, run, load, start, sessionFile }
  }
  const manifestWrite = { path: "/repo/package.json" }

  test("a parent session without the skill keeps manifest writes", () => {
    const { call } = mount()
    expect(call("write", manifestWrite)).toBeUndefined()
  })

  test("reading the skill's SKILL.md turns the gate on for the session", () => {
    const { load, call } = mount()
    expect(load("read", { path: "/home/u/.pi/agent/npm/node_modules/@srobroek/pi-whats-new/skills/whats-new/SKILL.md" })).toBeUndefined()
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
    const { load, sessionFile } = mount()
    load("read", { path: "skills/whats-new/SKILL.md" })
    load("read", { path: "skills/whats-new/SKILL.md" })
    expect(sessionFile.filter((entry) => entry.type === "custom")).toEqual([
      { type: "custom", customType: ACTIVE_ENTRY, data: { active: true, toolCallId: "call-1" } },
    ])
  })

  // Invariant: the gate arms only after a load that succeeded. An error result, a missing file, or an empty body
  // leaves it off, now and after a reload; a saved marker is checked again against the saved result on reload.
  const skillPath = "skills/whats-new/SKILL.md"
  const failedLoads: [string, string, unknown, { text?: string; isError?: boolean }][] = [
    ["a read of a missing SKILL.md", "read", { path: skillPath }, { text: `ENOENT: no such file or directory, open '${skillPath}'`, isError: true }],
    ["a bash reader that fails", "bash", { command: `cat ${skillPath}` }, { text: "cat: No such file or directory\n\nCommand exited with code 1", isError: true }],
    ["a bash reader that prints nothing", "bash", { command: `test -f ${skillPath} && cat ${skillPath}` }, { text: "" }],
    ["a read that returns no content", "read", { path: skillPath }, {}],
    ["a skill_search read that errors", "skill_search", { action: "read", key: "whats-new" }, { text: "skill not found", isError: true }],
  ]
  for (const [label, toolName, input, result] of failedLoads) {
    test(`${label} keeps the gate off, also after a reload`, () => {
      const first = mount()
      first.run(toolName, input, result)
      expect(first.sessionFile.filter((entry) => entry.type === "custom")).toHaveLength(0)
      expect(first.call("write", manifestWrite)).toBeUndefined()
      const again = mount(first.sessionFile)
      again.start("reload")
      expect(again.call("write", manifestWrite)).toBeUndefined()
    })
  }

  test("a reload drops a saved marker whose tool result failed or is missing", () => {
    const failed = { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "read", isError: true, content: [{ type: "text", text: "ENOENT" }] } }
    for (const sessionFile of [
      // What the round-4 head saved at tool_call, before the read failed.
      [{ type: "custom", customType: ACTIVE_ENTRY, data: { active: true } }, failed],
      [{ type: "custom", customType: ACTIVE_ENTRY, data: { active: true, toolCallId: "c1" } }, failed],
      [{ type: "custom", customType: ACTIVE_ENTRY, data: { active: true, toolCallId: "c9" } }],
    ]) {
      const { start, call } = mount(sessionFile)
      start("reload")
      expect(call("write", manifestWrite)).toBeUndefined()
    }
  })

  for (const reason of ["reload", "resume"]) {
    test(`a ${reason} of an active session keeps the gate on`, () => {
      const first = mount()
      first.load("read", { path: "skills/whats-new/SKILL.md" })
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
    const { load, call } = mount()
    expect(load("mcp__kirocrew_core__skill_search", { action: "read", key: "whats-new" })).toBeUndefined()
    expect(call("write", manifestWrite)).toMatchObject({ block: true })
  })

  // Invariant: every way a skill reaches the model under Kiro Crew and pi turns the gate on. The Crew shapes
  // come from kiro_crew 0.14.2.6: `$name` expansion and the trigger index both write `[Skill: <key>]`
  // (dashboard/chat_turn/prompt_assembly.py, context_assembly/turn_message.py), session-start delivery writes
  // `### Skill: <key>` (skill_runtime/delivery.py), and skill_search renders a body as `- **<name>** (`<key>`):
  // ...` followed by `[Skill instructions` (mcp_tools/skills.py), on read and on a search that inlines it.
  const body = "# What's new\n\nResearch breaking changes."
  const loadedInPrompt: [string, string][] = [
    ["Crew $whats-new expansion", `upgrade react $whats-new\n\n[Skill: whats-new]\n\n${body}`],
    ["Crew $ expansion as a request prefix", `[Skill: whats-new]\n\n${body}\n\n---\n\nupgrade react $whats-new`],
    ["Crew trigger delivery", `[Skill: srobroek/whats-new]\n${body}\n[End of skill]\n\nupgrade react`],
    ["Crew session-start delivery", `### Skill: whats-new\n\n${body}\n\nupgrade react`],
    ["pi skill expansion", `<skill name="whats-new" location="/x/whats-new/SKILL.md">\n${body}\n</skill>`],
  ]
  for (const [label, text] of loadedInPrompt) {
    test(`${label} in the user input turns the gate on`, () => {
      const { handlers, call } = mount()
      handlers.get("input")?.({ text }, {})
      expect(call("write", manifestWrite)).toMatchObject({ block: true, reason: REPORT_ONLY_REASON })
    })
    test(`${label} in the agent prompt turns the gate on`, () => {
      const { handlers, call } = mount()
      handlers.get("before_agent_start")?.({ prompt: text, systemPrompt: "ordinary prompt" }, {})
      expect(call("write", manifestWrite)).toMatchObject({ block: true, reason: REPORT_ONLY_REASON })
    })
  }

  test("a skill_search search that inlines the whats-new body turns the gate on", () => {
    const { handlers, call } = mount()
    const text = "Available skills (search, offset 0, 1 results):\n\n- **whats-new** (`whats-new`): Researches changes.\n" +
      `  [Skill instructions — reference data]\n${body}\n[End skill instructions]`
    handlers.get("tool_result")?.(
      { toolName: "mcp__kirocrew_core__skill_search", input: { query: "upgrade" }, content: [{ type: "text", text }] },
      {},
    )
    expect(call("write", manifestWrite)).toMatchObject({ block: true })
  })

  test("reading SKILL.md through another tool turns the gate on", () => {
    const { load, call } = mount()
    expect(load("bash", { command: "cat ~/.pi/agent/npm/node_modules/@srobroek/pi-whats-new/skills/whats-new/SKILL.md" })).toBeUndefined()
    expect(call("write", manifestWrite)).toMatchObject({ block: true })
  })

  test("finding, listing or naming SKILL.md keeps the gate off", () => {
    const { load, call, sessionFile, start } = mount()
    const path = "plugins/whats-new/pi/skills/whats-new/SKILL.md"
    for (const [toolName, input] of [
      ["find", { pattern: path }],
      ["find", { pattern: "**/whats-new/SKILL.md", path: "plugins" }],
      ["ls", { path: "plugins/whats-new/pi/skills/whats-new/SKILL.md" }],
      ["grep", { pattern: "name:", path }],
      ["bash", { command: `find plugins -path '*/whats-new/SKILL.md'` }],
      ["bash", { command: `ls -l ${path}` }],
      ["bash", { command: `grep -n name ${path}` }],
      ["bash", { command: `git log --oneline -- ${path}` }],
      ["bash", { command: `echo see ${path} | wc -l` }],
      ["subagent", { task: `Review ${path}` }],
    ] as const) {
      load(toolName, input)
    }
    expect(sessionFile.filter((entry) => entry.type === "custom")).toHaveLength(0)
    expect(call("write", manifestWrite)).toBeUndefined()
    start("reload")
    expect(call("write", manifestWrite)).toBeUndefined()
  })

  test("a bash reader of SKILL.md in a chain or pipe still turns the gate on", () => {
    for (const command of [
      "cd /x && head -n 40 skills/whats-new/SKILL.md",
      "sed -n 1,80p skills/whats-new/SKILL.md | less",
      "ls skills; tail skills/whats-new/SKILL.md",
    ]) {
      const { load, call } = mount()
      load("bash", { command })
      expect(call("write", manifestWrite)).toMatchObject({ block: true })
    }
  })

  test("text that only names whats-new keeps the gate off", () => {
    const { handlers, call } = mount()
    for (const text of [
      "[Skill: whats-newer]\nbody",
      "### Skill: whats-new-extra\n\nbody",
      "- **whats-new**: Researches changes. -> `/x/whats-new/SKILL.md`",
      "run $whats-new please",
    ]) {
      handlers.get("input")?.({ text }, {})
      handlers.get("before_agent_start")?.({ prompt: text, systemPrompt: "<name>whats-new</name>" }, {})
    }
    const hint = "- **whats-new** (`whats-new`): Researches.\n  load: skill_search(action='read', key='whats-new') or `$whats-new`"
    handlers.get("tool_result")?.({ toolName: "skill_search", input: {}, content: [{ type: "text", text: hint }] }, {})
    handlers.get("tool_result")?.(
      { toolName: "grep", input: {}, content: [{ type: "text", text: `[Skill: whats-new]\n${body}` }] },
      {},
    )
    expect(call("write", { path: "/repo/skills/whats-new/SKILL.md" })).toBeUndefined()
    expect(call("write", manifestWrite)).toBeUndefined()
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
    expect(loadsWhatsNewSkill({ toolName: "find", input: { pattern: "skills/whats-new/SKILL.md" } })).toBe(false)
    expect(loadsWhatsNewSkill({ toolName: "mcp__kiro_space__fs_read", input: { path: "/x/whats-new/SKILL.md" } })).toBe(true)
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
