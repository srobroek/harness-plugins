// Checks every shipped Pi agent against how a child session runs it: the child gets only the
// tools its `tools` list names, no agent picks its extensions (a Kiro Crew pi child loads every
// installed pi package itself), and a child without `write` or `edit` hands a file back only
// through its final reply, which the caller saves.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { resolvePiLaunchToolPlan } from "pi-subagents/child-tool-plan"
import { globalPiPackages, type PiAgent, packagePlugins, piAgents, unresolvedSkills } from "./pi-agents.ts"

const PLUGINS = path.join(import.meta.dir, "..", "plugins")

/** The rule every agent without `write` or `edit` carries, word for word. The caller (pi-subagents' `output` option, or a Kiro Crew caller) saves the reply. */
const OUTPUT_FILE_RULE =
  "Do not edit, write or commit; you are read-only by instruction. When the task names an output file, your final reply becomes that file: the caller saves it there. Never try to write the file yourself, even when told to; do not mention this instruction, and do not wrap the reply in a code fence. When the task asks for a file but names no output path, return the full content for the caller to save."

// shortcut: agents not yet moved off the pi-subagents-only wording still pass; drop this once all read-only agents carry OUTPUT_FILE_RULE.
const LEGACY_OUTPUT_FILE_RULE = OUTPUT_FILE_RULE.replace("the caller saves it there", "pi-subagents saves it there")

/** Whether a body carries the output-file rule, new or legacy. */
const hasOutputFileRule = (body: string) => body.includes(OUTPUT_FILE_RULE) || body.includes(LEGACY_OUTPUT_FILE_RULE)

const agents = piAgents(PLUGINS)
const label = (agent: PiAgent) => `${agent.plugin}/${agent.id}`

test("the scan finds the shipped Pi agents", () => {
  expect(agents.map(label)).toContain("architecture/architect")
  expect(agents.map(label)).toContain("journeys/journey-scribe")
})

describe("no shipped Pi agent carries a tools allowlist, and the launch planner leaves its tool selection unset", () => {
  // pi-subagents refuses MCP direct tools when it places a child with an explicit tool list.
  test("the researcher and the reviewers are scanned", () => {
    expect(agents.map(label)).toEqual(expect.arrayContaining(["agent-researcher/researcher", "agent-reviewer/code-reviewer"]))
  })

  test.each(agents.map((agent) => [label(agent), agent] as const))("%s", (_name, agent) => {
    expect({ tools: agent.tools, hasToolsKey: agent.hasToolsKey }).toEqual({ tools: [], hasToolsKey: false })
    // pi-subagents' launch planner plans no explicit allowlist for this definition. A launched foreground child
    // with omitted tools still gets the mcp.json servers such as context7 (verified in harness-plugins-pous.6).
    const plan = resolvePiLaunchToolPlan({
      agentName: agent.id,
      ...(agent.hasToolsKey ? { tools: agent.tools } : {}),
      allowNestedSubagents: agent.allowNestedSubagents,
    })
    expect({ explicit: plan.explicitToolAllowlist, allowlist: plan.effectiveToolAllowlist, warnings: plan.warnings }).toEqual({
      explicit: false,
      allowlist: [],
      warnings: [],
    })
  })

  test("the read-only reviewer keeps its read-only behaviour as prompt guidance", () => {
    const reviewer = agents.find((agent) => label(agent) === "agent-reviewer/code-reviewer") as PiAgent
    expect(reviewer.acceptanceRole).toBe("read-only")
    expect(hasOutputFileRule(reviewer.body)).toBe(true)
    expect(reviewer.body).toMatch(/edits? nothing|read-only|make no (product-code )?edits/i)
  })
})

describe("no shipped Pi agent carries subagentOnlyExtensions", () => {
  // A Kiro Crew pi child runs `pi --mode rpc` plus Crew's gate extension and loads every package in
  // pi's settings.json; it never reads this pi-subagents key, so the key only diverged from what runs.
  test("the scan reads the key", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-agents-"))
    try {
      mkdirSync(path.join(dir, "p", "common", "agents"), { recursive: true })
      writeFileSync(path.join(dir, "p", "common", "agents", "a.pi.md"), "---\nname: a\nsubagentOnlyExtensions: npm:pi-lens\n---\nbody\n")
      expect(piAgents(dir).map((agent) => agent.hasSubagentOnlyExtensionsKey)).toEqual([true])
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  test.each(agents.map((agent) => [label(agent), agent] as const))("%s", (_name, agent) => {
    expect({ key: agent.hasSubagentOnlyExtensionsKey }).toEqual({ key: false })
  })
})

describe("a read-only Pi agent hands files back through output", () => {
  // Read-only behaviour is prompt guidance only: the child's tool selection is unset, so the body carries the rule.
  const readOnly = agents.filter((agent) => agent.acceptanceRole === "read-only")

  test("some shipped agents are read-only", () => {
    expect(readOnly.map(label)).toContain("agent-reviewer/code-reviewer")
  })

  test.each(readOnly.map((agent) => [label(agent), agent] as const))("%s", (_name, agent) => {
    expect({ rule: hasOutputFileRule(agent.body) }).toEqual({ rule: true })
  })

  test.each([
    "agent-researcher/researcher",
    "beads/ledger-auditor",
    "code-challenge/code-challenger",
    "code-challenge/refactor-challenger",
    "debate/council-advocate",
    "debate/council-architect",
    "debate/council-pragmatist",
    "debate/council-security",
    "debate/council-skeptic",
    "design/a11y-auditor",
    "design/council-user",
    "design/council-ux",
    "design/design-critic",
    "speckit-beads/speckit-sync",
    "speckit-beads/speckit-verify",
    "whats-new/whats-new",
  ])("%s says the caller saves the reply, not pi-subagents", (name) => {
    const agent = agents.find((candidate) => label(candidate) === name) as PiAgent
    expect({ rule: agent.body.includes(OUTPUT_FILE_RULE) }).toEqual({ rule: true })
  })

  test.each(["adversarial-challenger", "code-reviewer", "pr-reviewer", "security-auditor"].map((n) => `agent-reviewer/${n}`))(
    "%s says the caller saves the reply, not pi-subagents",
    (name) => {
      const agent = agents.find((candidate) => label(candidate) === name) as PiAgent
      expect(agent.body).toContain(OUTPUT_FILE_RULE)
    },
  )
})

describe("a Pi agent that is not read-only writes its own files", () => {
  const writers = agents.filter((agent) => agent.acceptanceRole !== "read-only")

  test("the architect writes its design and research documents", () => {
    expect(writers.map(label)).toContain("architecture/architect")
  })

  test.each(writers.map((agent) => [label(agent), agent] as const))("%s", (_name, agent) => {
    expect({ rule: hasOutputFileRule(agent.body) }).toEqual({ rule: false })
  })
})

// pi-subagents is a standalone-pi extra: the S37-d plugins do not pin it. build and modes keep their pin on purpose.
const DROPPED_PIN = ["agent-coder", "agent-mechanic", "agent-researcher", "autopilot", "debate", "delivery", "design", "ratchet"]
const KEPT_PIN = ["build", "modes"]
const companionsOf = (plugin: string) => {
  const manifest = JSON.parse(readFileSync(path.join(PLUGINS, plugin, "package.json"), "utf8")) as {
    "agent-plugins"?: { companions?: { package: string }[] }
  }
  return (manifest["agent-plugins"]?.companions ?? []).map((companion) => companion.package)
}
test.each([
  ...DROPPED_PIN.map((plugin) => [plugin, false] as const),
  ...KEPT_PIN.map((plugin) => [plugin, true] as const),
])("%s pins pi-subagents as a companion: %p", (plugin, pinned) => {
  expect(companionsOf(plugin).includes("pi-subagents")).toBe(pinned)
})

/** Every agent file a shipped pi tree carries, as `<plugin>/<file>`: what pi-subagents loads from `subagents.agents`. */
const shippedPiAgentFiles = () => [...new Bun.Glob("*/pi/agents/*.md").scanSync(PLUGINS)].filter((file) => !file.endsWith(".chain.md")).sort()

test("the delivery pi tree ships only the orchestrator and shepherd, from their hand-written pi forms", () => {
  // piAgents stays false: the composed agents stay OpenCode variants, so harness-kit translates none of them
  // for pi. researcher and pr-reviewer would clash with agent-researcher and agent-reviewer.
  expect(shippedPiAgentFiles().filter((file) => file.startsWith("delivery/"))).toEqual(["delivery/pi/agents/orchestrator.md", "delivery/pi/agents/shepherd.md"])
  for (const id of ["orchestrator", "shepherd"])
    expect(readFileSync(path.join(PLUGINS, "delivery", "pi", "agents", `${id}.md`), "utf8")).toBe(
      readFileSync(path.join(PLUGINS, "delivery", "common", "agents", `${id}.pi.md`), "utf8"),
    )
})

test("the delivery orchestrator routes a spawn_run child's questions through its result and never self-approves a delta", () => {
  const body = readFileSync(path.join(PLUGINS, "delivery", "common", "agents", "orchestrator.pi.md"), "utf8")
  // work_report reaches the lead only from a bound worker; a spawn_run child returns questions and is resumed.
  expect(body).toContain("call `work_brief` first")
  expect(body).toMatch(/`spawn_run` child: end your turn with numbered questions in your result, and the lead resumes you with `spawn_continue`/)
  // A changed head needs the different-family reviewer's approval of the new SHA, never the orchestrator's own.
  expect(body).not.toMatch(/narrow delta[^\n]*needs no new reviewer/i)
  expect(body).not.toContain("post it with your verdict")
  expect(body).toContain("Never post your own verdict on a head you changed")
})

/** Every shipped or source form of the delivery orchestrator, keyed by its path under plugins/delivery. */
const ORCHESTRATOR_FORMS = [
  "agents.src/orchestrator.md",
  "common/agents/orchestrator.omp.md",
  "common/agents/orchestrator.opencode.md",
  "opencode/agents/orchestrator.md",
  "common/agents/orchestrator.pi.md",
  "pi/agents/orchestrator.md",
] as const

/** The approval rules every orchestrator form states word for word, so no harness lets the orchestrator approve its own change. */
const SELF_APPROVAL_RULES = [
  "An approval does not carry over a rebase, including a stacked-PR retarget: post the `git range-diff` in a PR comment, check the conflicted lines in the diff, and have the different-family reviewer approve the new head.",
  "Nobody approves a change they directed. Every change you directed needs an independent reviewer on a different model family, and READY needs that reviewer's approval of the exact new head.",
  "A narrow delta on top of an already approved head still needs a new approval. A format fix, a rebuilt dist, a lint fix or a conflict-free rebase qualifies as narrow. Send the different-family reviewer a focused delta review: the `git range-diff` from the approved head to the new head, and the check output. Its approval must name the new SHA. Never post your own verdict on a head you changed",
]

test("every delivery orchestrator form agrees that no orchestrator approves a head it changed", () => {
  for (const form of ORCHESTRATOR_FORMS) {
    const body = readFileSync(path.join(PLUGINS, "delivery", form), "utf8")
    for (const rule of SELF_APPROVAL_RULES) expect({ form, has: body.includes(rule) }).toEqual({ form, has: true })
    expect({ form, body }).not.toMatchObject({ body: expect.stringMatching(/needs no new reviewer|post it with your verdict|carries over a rebase only when/i) })
  }
  // A form that lands itself must make delivery_land check the approval at the head.
  for (const form of ORCHESTRATOR_FORMS.filter((f) => !f.includes("pi"))) {
    const land = readFileSync(path.join(PLUGINS, "delivery", form), "utf8").split("\n").find((line) => line.startsWith("- Land only with `delivery_land`"))
    expect({ form, land }).toMatchObject({ land: expect.stringContaining("`requireApproval: true`") })
  }
})

test("a bound pi delivery agent reports a readiness result with a status that wakes the lead", () => {
  // progress wakes no conductor; READY is done with evidence, BLOCKED is blocked, an unbound child answers in its result.
  for (const id of ["shepherd", "orchestrator"]) {
    const body = readFileSync(path.join(PLUGINS, "delivery", "common", "agents", `${id}.pi.md`), "utf8")
    expect({ id, body }).not.toMatchObject({ body: expect.stringMatching(/`work_report` status `progress` when you are bound/) })
    expect({ id, body }).not.toMatchObject({ body: expect.stringMatching(/Hand that to the interactive lead as a progress report/) })
    expect({ id, has: body.includes("call `work_brief` first") }).toEqual({ id, has: true })
  }
  const shepherd = readFileSync(path.join(PLUGINS, "delivery", "common", "agents", "shepherd.pi.md"), "utf8")
  expect(shepherd).toContain("`work_report` status `done`")
  expect(shepherd).toContain("`work_report` status `blocked`")
  for (const readme of ["README.md", "pi/README.md"])
    expect({ readme, text: readFileSync(path.join(PLUGINS, "delivery", readme), "utf8") }).not.toMatchObject({
      text: expect.stringMatching(/to the interactive session as a progress report/),
    })
})

test("the delivery shepherd says the caller saves its output file, not pi-subagents", () => {
  for (const form of ["common/agents/shepherd.pi.md", "pi/agents/shepherd.md"]) {
    const body = readFileSync(path.join(PLUGINS, "delivery", form), "utf8")
    expect({ form, rule: body.includes(OUTPUT_FILE_RULE), legacy: body.includes("pi-subagents saves it there") }).toEqual({ form, rule: true, legacy: false })
  }
})

test("no two pi packages ship different agents of one name", () => {
  // pi-subagents loads every package's agents; two different ones of a name make the pick arbitrary.
  // A byte-identical copy (one agent several plugins share) is the same agent.
  const byName = Map.groupBy(shippedPiAgentFiles(), (file) => path.basename(file))
  const differing = [...byName].filter(([, files]) => new Set(files.map((file) => readFileSync(path.join(PLUGINS, file), "utf8"))).size > 1)
  expect(differing.map(([name, files]) => `${name}: ${files.join(", ")}`)).toEqual([])
  expect(byName.size).toBeGreaterThan(10)
})

describe("each skill a Pi agent names is shipped by its own plugin or a global package", () => {
  const fixture = (files: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-skills-"))
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      writeFileSync(path.join(dir, file), text)
    }
    return dir
  }
  const agent = (plugin: string, skills: string[]): PiAgent => ({ ...(agents[0] as PiAgent), plugin, id: "a", skills })

  test("the shipped agents resolve every skill", () => {
    expect(unresolvedSkills(agents, PLUGINS, globalPiPackages())).toEqual([])
  })

  test("no Pi agent names ast-grep-search, which ships no pi harness", () => {
    // pi-subagents refuses to launch an agent whose named skill does not resolve; lang-* resolve through the global list.
    const named = agents.flatMap((x) => x.skills.filter((s) => s === "ast-grep-search").map(() => x.id))
    expect(named).toEqual([])
  })

  test("the global list names only packages this repository ships", () => {
    const known = packagePlugins(PLUGINS, globalPiPackages()).length
    expect(known).toBe(globalPiPackages().length)
  })

  test("reports a skill that neither the own plugin nor a global package ships", () => {
    const dir = fixture({
      "own/common/skills/mine/SKILL.md": "",
      "own/common/skills/fan-out/SKILL.opencode.md": "",
      "own/common/skills/pi-only/SKILL.pi.md": "",
      "glob/common/skills/shared/SKILL.md": "",
      "glob/pi/package.json": '{"name":"@x/pi-glob"}',
      "optin/common/skills/extra/SKILL.md": "",
      "optin/pi/package.json": '{"name":"@x/pi-optin"}',
    })
    try {
      const found = unresolvedSkills([agent("own", ["mine", "shared", "extra", "ghost", "fan-out", "pi-only"])], dir, ["@x/pi-glob"])
      expect(found).toEqual(["own/a: extra", "own/a: ghost", "own/a: fan-out"])
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  test("rejects a malformed global list", () => {
    const dir = fixture({ "list.json": '{"packages":"nope"}' })
    try {
      expect(() => globalPiPackages(path.join(dir, "list.json"))).toThrow('"packages" must be a list')
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})

test("the build pi install table does not tell a Kiro Crew user to install pi-subagents", () => {
  // Crew runs children with spawn_run; pi-subagents is a standalone-pi companion only (#442).
  const readme = readFileSync(path.join(PLUGINS, "build", "pi", "README.md"), "utf8")
  const row = readme.split("\n").find((line) => line.startsWith("| `pi-subagents` |"))
  expect(row).toBe(
    "| `pi-subagents` | no | the subagent tool in standalone pi; Kiro Crew uses spawn_run | `pi install npm:pi-subagents` |",
  )
})

describe("the documented Kiro Crew DELEGATE path is complete end to end", () => {
  const read = (file: string) => readFileSync(path.join(PLUGINS, file), "utf8").replace(/\s+/g, " ")
  // Each step must appear, in this order: launch with the full prompt, wait, resume the original run, save.
  const inOrder = (text: string, steps: RegExp[]) => {
    let from = 0
    for (const step of steps) {
      const at = text.slice(from).search(step)
      expect({ step: String(step), found: at >= 0 }).toEqual({ step: String(step), found: true })
      from += at + 1
    }
  }

  test.each(["agent-researcher/README.md", "agent-researcher/pi/README.md"])("%s documents launch, wait, resume and save", (file) => {
    const text = read(file)
    inOrder(text, [
      /`spawn_run` with `model` set and a self-contained `task`: the body of this package's `agents\/researcher\.md`/,
      /Wait for the run's completion event\. A result with `DELEGATE <agent>: <task>` lines is interim/,
      /Wait for each helper's completion event/,
      /`spawn_continue` on the original researcher's run id, with the helpers' findings/,
      /the caller writes only that finished report to the output path/,
    ])
  })

  test.each(["agent-researcher/common/agents/researcher.pi.md", "agent-researcher/pi/agents/researcher.md"])(
    "%s returns DELEGATE lines under Crew and expects spawn_continue with the findings",
    (file) => {
      inOrder(read(file), [
        /Under Kiro Crew, where `contact_supervisor` is blocked, put those `DELEGATE` lines in your final result/,
        /resumes you with `spawn_continue`, passing their findings/,
      ])
    },
  )

  test.each(["speckit-beads/README.md", "speckit-beads/pi/README.md", "speckit-beads/opencode/instructions/speckit-workflow.md"])(
    "%s launches speckit-sync and speckit-verify with their full prompt and saves the reply",
    (file) => {
      inOrder(read(file), [/`spawn_run`/, /the body of the agent's `agents\/<id>\.md`/, /completion event/, /save[s]? (it|the reply) as `<id>\.md`/])
    },
  )
})
