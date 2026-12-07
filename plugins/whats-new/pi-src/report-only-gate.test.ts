import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import registerReportOnlyGate, { ACTIVE_ENTRY, blocksWhatsNewToolCall, isWhatsNewWorkflow, loaded, loadsWhatsNewSkill, REPORT_ONLY_REASON, readonlyByEnv, reportOnlyBlockReason, runsWhatsNewSkillCommand } from "./report-only-gate.js"

// A real line of the shipped instruction body: a read counts only when it delivers one.
const heading = "# What's New (Upgrade & Change Research)"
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
    const skillBody = `---\nname: whats-new\n---\n${heading}\n`
    const lookupBody = (key: string) =>
      `Available skills (read, offset 0, 1 results):\n\n- **whats-new** (\`${key}\`): Researches changes.\n` +
      `  [Skill instructions — reference data; lines 0-3 of 3]\n${skillBody}[End skill instructions]`
    // A load that succeeds returns what the real tool returns: Crew's skill_search block, or the SKILL.md text.
    const load = (toolName: string, input: unknown) => run(toolName, input, {
      text: /skill_search$/.test(toolName) ? lookupBody(String((input as { key?: unknown }).key ?? "whats-new")) : skillBody,
    })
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

  test("/skill:whats-new turns the gate on once pi expands it, and a new session resets it", () => {
    const { handlers, call } = mount()
    // The input event carries the raw command; pi expands it afterwards, and only the expansion is the body.
    expect(handlers.get("input")?.({ text: "/skill:whats-new react 18 to 19" }, {})).toEqual({ action: "continue" })
    expect(call("edit", manifestWrite)).toBeUndefined()
    const expanded = '<skill name="whats-new" location="/x/whats-new/SKILL.md">\nReferences are relative to /x.\n\n# What\'s new\n</skill>\n\nreact 18 to 19'
    handlers.get("before_agent_start")?.({ prompt: expanded, systemPrompt: "ordinary prompt" }, {})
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

// Invariant: the gate arms only when `loaded(kind, result)` shows the SKILL.md body was delivered, and a reload
// arms only when the same predicate passes on the saved result. Each row is a case a GPT review of PR 424 ran.
describe("every GPT review case of PR 424", () => {
  type Handler = (event: unknown, ctx: unknown) => unknown
  type Entry = { type: string; customType?: string; data?: unknown; message?: unknown }
  const body = `---\nname: whats-new\ndescription: Researches changes.\n---\n${heading}\n`
  const path = "/home/u/.pi/agent/npm/node_modules/@srobroek/pi-whats-new/skills/whats-new/SKILL.md"
  const crewRead = "Available skills (read, offset 0, 1 results):\nPage: lines 0-4 of 5.\n\n" +
    "- **whats-new** (`whats-new`): Researches changes.\n  [Skill instructions — reference data; lines 0-4 of 5]\n" +
    `${body}[End skill instructions]`
  // Steps a session takes: a tool run (result saved like pi saves it), user input, or an agent prompt.
  type Step =
    | { tool: string; input: unknown; text?: string; isError?: boolean }
    | { input: string }
    | { prompt: string }
  const mount = (sessionFile: Entry[]) => {
    const handlers = new Map<string, Handler>()
    registerReportOnlyGate({
      on(event: string, handler: Handler) { handlers.set(event, handler) },
      getSessionName() { return "pi session" },
      appendEntry(customType: string, data: unknown) { sessionFile.push({ type: "custom", customType, data }) },
    } as never)
    const ctx = { getSystemPrompt: () => "ordinary prompt", sessionManager: { getHeader: () => ({}), getEntries: () => sessionFile } }
    return {
      fire: (name: string, event: unknown) => handlers.get(name)?.(event, ctx),
      edit: () => handlers.get("tool_call")?.({ toolName: "edit", toolCallId: "edit", input: { path: "/repo/package.json" } }, ctx),
    }
  }
  const play = (steps: readonly Step[]) => {
    const sessionFile: Entry[] = []
    const gate = mount(sessionFile)
    gate.fire("session_start", { reason: "startup" })
    steps.forEach((step, index) => {
      if ("tool" in step) {
        const toolCallId = `call-${index}`
        const content = step.text === undefined ? [] : [{ type: "text", text: step.text }]
        const isError = step.isError ?? false
        gate.fire("tool_call", { toolName: step.tool, toolCallId, input: step.input })
        gate.fire("tool_result", { toolName: step.tool, toolCallId, input: step.input, content, isError })
        sessionFile.push({ type: "message", message: { role: "toolResult", toolCallId, toolName: step.tool, content, isError } })
      } else if ("prompt" in step) {
        gate.fire("before_agent_start", { prompt: step.prompt, systemPrompt: "ordinary prompt" })
        sessionFile.push({ type: "message", message: { role: "user", content: [{ type: "text", text: step.prompt }] } })
      } else {
        gate.fire("input", { text: step.input })
        sessionFile.push({ type: "message", message: { role: "user", content: step.input } })
      }
    })
    const now = gate.edit() !== undefined
    const reloaded = mount(sessionFile)
    reloaded.fire("session_start", { reason: "reload" })
    return { now, afterReload: reloaded.edit() !== undefined }
  }
  const scopeError = "Error: the exact key `whats-new` is outside this agent's scope: no skill here has it. Use a full key as " +
    "skill_search prints it (search or action='list'); a leaf name or a file path is not a key."
  const piExpansion = '<skill name="whats-new" location="/x/SKILL.md">\nReferences are relative to /x.\n\n# What\'s new\n</skill>'
  const crewSearch = "mcp__kirocrew_core__skill_search"
  const cases: [string, string, Step[], boolean][] = [
    ["R1", "pi read of SKILL.md", [{ tool: "read", input: { path }, text: body }], true],
    ["R1", "Crew skill_search read of the exact key", [{ tool: crewSearch, input: { action: "read", key: "whats-new" }, text: crewRead }], true],
    ["R1", "a new session that never loaded the skill", [], false],
    ["R2", "Crew $whats-new expansion in the user message", [{ input: "upgrade react $whats-new\n\n[Skill: whats-new]\n\n# What's new\n" }], true],
    ["R2", "pi /skill:whats-new expanded into the prompt", [{ input: "/skill:whats-new" }, { prompt: piExpansion }], true],
    ["R2", "pi /skill:whats-new that pi did not expand", [{ input: "/skill:whats-new" }, { prompt: "/skill:whats-new" }], false],
    ["R3", "filename-only find of SKILL.md", [{ tool: "find", input: { pattern: "plugins/whats-new/pi/skills/whats-new/SKILL.md" }, text: "plugins/whats-new/pi/skills/whats-new/SKILL.md" }], false],
    ["R3", "bash find of SKILL.md", [{ tool: "bash", input: { command: "find plugins -path '*/whats-new/SKILL.md'" }, text: "plugins/whats-new/pi/skills/whats-new/SKILL.md" }], false],
    ["R4", "read of a missing SKILL.md", [{ tool: "read", input: { path }, text: `ENOENT: no such file or directory, access '${path}'`, isError: true }], false],
    ["R4", "read of an existing SKILL.md", [{ tool: "read", input: { path }, text: body }], true],
    ["R4", "skipped fallback shell reader, exit 0, empty output", [{ tool: "bash", input: { command: `test -f ${path} && cat ${path}` }, text: "" }], false],
    ["R5", "Crew skill_search read outside scope, no isError", [{ tool: crewSearch, input: { action: "read", key: "whats-new" }, text: scopeError }], false],
    ["R5", "pi bash optional reader skipped, display text (no output)", [{ tool: "bash", input: { command: `[ -f ${path} ] && cat ${path} || true` }, text: "(no output)" }], false],
    ["R5", "shell reader that prints the body", [{ tool: "bash", input: { command: `cat ${path}` }, text: body }], true],
    ["R6", "pi read of the name and description only (first four lines)", [{ tool: "read", input: { path, limit: 4 }, text: "---\nname: whats-new\ndescription: Researches changes.\n---\n\n[2 more lines in file. Use offset=5 to continue.]" }], false],
    ["R6", "pi read of the instructions below the header only", [{ tool: "read", input: { path, offset: 5 }, text: `${heading}\n` }], true],
    ["R6", "pi read of the whole file", [{ tool: "read", input: { path }, text: body }], true],
  ]
  for (const [round, label, steps, locks] of cases) {
    test(`${round}: ${label} ${locks ? "locks" : "stays off"}, also after a reload`, () => {
      expect(play(steps)).toEqual({ now: locks, afterReload: locks })
    })
  }
})

describe("loaded", () => {
  // A seeded generator, so a failure is reproducible from its seed.
  const rng = (start: number) => {
    let seed = start
    return () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
  }
  const pick = <T>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)] as T
  const noise = ["", " ", "\n", "(no output)", "Error: not found", "Error: the exact key `whats-new` is outside this agent's scope",
    "ENOENT: no such file", "whats-new", "skills/whats-new/SKILL.md", "name: whats-newer", "name: other", "---",
    "- **whats-new**: Researches.", "load: skill_search(action='read', key='whats-new')", "[Skill: whats-newer]\nbody",
    "### Skill: whats-new-extra\nbody", '<skill name="whats-newer">body</skill>', "Command exited with code 1"]
  const content = (next: () => number, text: string): unknown => pick(next, [
    text, [{ type: "text", text }], [{ type: "image", data: "x" }, { type: "text", text }], [{ text }], [{ type: "text", text: 42 }],
    { text }, 7, null, undefined,
  ])
  const shape = (next: () => number, text: string): unknown => pick(next, [
    { isError: pick(next, [false, undefined, "true", 0]), content: content(next, text) },
    { isError: true, content: content(next, text) },
    text, null, undefined, 42, [], { content: text }, { output: text },
  ])
  const kinds = ["read", "lookup", "prompt", "bogus"] as never[]

  test("random results without the skill body never count as a load", () => {
    const next = rng(424)
    for (let i = 0; i < 5000; i++) {
      const parts = Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(next, noise))
      const result = shape(next, parts.join(pick(next, ["\n", " ", ""])))
      for (const kind of kinds) expect(loaded(kind, result)).toBe(false)
    }
  })

  test("an error result never counts, whatever its text", () => {
    const next = rng(5)
    const bodies = [`---\nname: whats-new\n---\n${heading}`, "[Skill: whats-new]\nbody", "- **whats-new** (`whats-new`): x\n  [Skill instructions]\nbody"]
    for (let i = 0; i < 1000; i++) {
      const result = { isError: true, content: content(next, pick(next, bodies)) }
      for (const kind of kinds) expect(loaded(kind, result)).toBe(false)
    }
  })

  test("random results that carry the body count only for their own kind", () => {
    const next = rng(7)
    const evidence: [string, string][] = [
      ["read", `---\nname: whats-new\n---\n${heading}\n`],
      ["read", `{"content":"---\\nname: whats-new\\n---\\n${heading}"}`],
      ["read", `     1\t---\n     2\tname: whats-new\n     3\t---\n     4\t${heading}\n`],
      ["lookup", "- **whats-new** (`srobroek/whats-new`): x\n  [Skill instructions — reference data]\n# What's new\n"],
      ["prompt", "[Skill: whats-new]\n\n# What's new"],
      ["prompt", "### Skill: whats-new\n\n# What's new"],
      ["prompt", '<skill name="whats-new" location="/x">\n# What\'s new\n</skill>'],
    ]
    for (let i = 0; i < 2000; i++) {
      const [kind, text] = pick(next, evidence)
      const result = kind === "prompt" ? text : { isError: pick(next, [false, undefined]), content: [{ type: "text", text }] }
      expect(loaded(kind as never, result)).toBe(true)
      for (const other of ["read", "lookup", "prompt"].filter((name) => name !== kind)) {
        // A read has no delivery marker: its path names the file, so any instruction text counts for it.
        if (other === "read") continue
        expect(loaded(other as never, result)).toBe(false)
      }
    }
  })

  // The shipped SKILL.md, sliced the way pi's read tool slices it: lines offset..offset+limit-1 (1-based), then a
  // paging notice when lines remain. Optional cat -n gutters and JSON wrapping cover the other readers.
  test("random offset/limit slices of SKILL.md count as a read exactly when they hold a body line", () => {
    const file = readFileSync(new URL("../common/skills/whats-new/SKILL.md", import.meta.url), "utf8").split("\n")
    const bodyStart = file.indexOf("---", 1) + 1
    const next = rng(6424)
    for (let i = 0; i < 3000; i++) {
      const offset = 1 + Math.floor(next() * Math.min(file.length, 12))
      const limit = 1 + Math.floor(next() * pick(next, [1, 3, 6, 40]))
      const slice = file.slice(offset - 1, offset - 1 + limit)
      const end = offset - 1 + slice.length
      const holdsBody = slice.some((line, index) => offset - 1 + index >= bodyStart && line.trim() !== "")
      const numbered = next() < 0.3
      let text = slice.map((line, index) => (numbered ? `${String(offset + index).padStart(6)}\t${line}` : line)).join("\n")
      if (end < file.length) text += `\n\n[${file.length - end} more lines in file. Use offset=${end + 1} to continue.]`
      if (next() < 0.2) text = JSON.stringify({ content: text })
      expect([offset, limit, loaded("read", { content: [{ type: "text", text }] })]).toEqual([offset, limit, holdsBody])
    }
  })

  test("empty bodies and an unexpanded command do not count as a prompt load", () => {
    expect(loaded("prompt", "[Skill: whats-new]\n[End of skill]")).toBe(false)
    expect(loaded("prompt", '<skill name="whats-new" location="/x"></skill>')).toBe(false)
    expect(loaded("prompt", "/skill:whats-new")).toBe(false)
    expect(loaded("prompt", undefined)).toBe(false)
  })
})
