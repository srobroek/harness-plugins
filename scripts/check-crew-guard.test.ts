import { describe, expect, test } from "bun:test"
import { agentNames, checkTree, summary } from "./check-crew-guard.ts"

const files = (entries: Record<string, string>) => new Map(Object.entries(entries))
const rulesHit = (text: string, plugin = "beads") =>
  checkTree(files({ [`plugins/${plugin}/README.md`]: text }), ["coder", "code-reviewer"]).map((f) => f.rule)

describe("checkTree", () => {
  test.each([
    ["parley_", "call `parley_ask` first"],
    ["plannotator", "open it in Plannotator"],
    ["question tool", "ask with the `question` tool"],
    ["question tool", `deny("question")`],
    ["context7_query", "use context7_query for docs"],
    ["mcp__playwright__", "mcp__playwright__browser_click"],
    ["-remote agent", "launch code-reviewer-remote"],
    ["subagent tool", "launch it with `subagent`"],
    ["subagent tool", `toolName === "subagent"`],
    ["subagent tool", `subagent({ action: "guide" })`],
  ])("flags %s in %p", (rule, text) => {
    expect(rulesHit(text)).toEqual([rule])
  })

  test.each([
    ["the English word", "answer the open question"],
    ["a question key", `{ "question": "Which?" }`],
    ["git ls-remote", "git ls-remote origin"],
    ["an OpenCode agent mode", `mode: "subagent"`],
    ["an execution mode", `execution_mode = "subagent"`],
    ["an asserted mode", `expect(agent.mode).toBe("subagent")`],
    ["the subagent-worktree plugin", "the subagent-worktree plugin"],
  ])("ignores %s", (_, text) => {
    expect(rulesHit(text)).toEqual([])
  })

  test("skips dropped plugins, CHANGELOG.md, and Plannotator in its own plugin", () => {
    expect(rulesHit("parley_ask", "parley")).toEqual([])
    expect(rulesHit("plannotator", "plannotator")).toEqual([])
    expect(checkTree(files({ "plugins/beads/CHANGELOG.md": "parley_ask" }), [])).toEqual([])
  })

  test("reports the line a hit is on", () => {
    const [hit] = checkTree(files({ "plugins/beads/a.md": "x\n\nuse parley_ask" }), [])
    expect(hit).toMatchObject({ plugin: "beads", file: "plugins/beads/a.md", line: 3 })
  })
})

test("agentNames reads agent files and strips the -remote twin", () => {
  expect(
    agentNames(["plugins/agent-coder/common/agents/coder-remote.pi.md", "plugins/agent-coder/agents.src/coder.md", "plugins/x/README.md"]),
  ).toEqual(["coder"])
})

test("summary counts by plugin, most findings first", () => {
  const f = (plugin: string, rule: string) => ({ plugin, file: "", line: 1, rule, text: "" })
  expect(summary([f("a", "parley_"), f("b", "parley_"), f("b", "parley_"), f("b", "question tool")])).toEqual([
    "b: 3 (parley_ 2, question tool 1)",
    "a: 1 (parley_ 1)",
  ])
})
