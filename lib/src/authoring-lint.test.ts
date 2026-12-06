import { describe, expect, test } from "bun:test"
import { parseYamlMapping, parseYamlMappingWithPackage } from "./authoring-lint/markdown.ts"
import {
  AGENT_DESCRIPTION,
  agenticFileKind,
  CONTEXT_BLOCK,
  instructionLines,
  isUnshippedDocFile,
  lintAgentDescription,
  lintAgenticFile,
  lintAgentRoles,
  lintContextBlock,
  lintEmphasis,
  lintHedge,
  lintModelName,
  lintOmpSyntax,
  lintPitfalls,
  lintPitfallsPointer,
  lintRelativeLinks,
  lintSkillDescription,
  lintSkillFrontmatter,
  lintTool,
  SKILL_DESCRIPTION,
  TOOL_FIRST_LINE,
} from "./authoring-lint.ts"

const long = (n: number) => "x".repeat(n)
const skill = (description: string) => `---\nname: s\ndescription: ${description}\n---\nbody\n`
const agent = (fields: string) => `---\n${fields}\n---\nbody\n`
const GOOD_AGENT = "description: d\nsteps: 10\nrequest:\n  headers:\n    x-opencode-model-role: standard"
const rules = (findings: { rule: string }[]) => findings.map((finding) => finding.rule)
const none = { exists: () => false }

describe("instructionLines", () => {
  test("skips frontmatter, fenced code, headings, comments and blank lines, and strips code spans", () => {
    const text = "---\nname: MUST\n---\n# Heading\n\n<!-- c -->\nplain `MUST` text\n```\nMUST\n```\nlast"
    expect(instructionLines(text)).toEqual([
      { line: 7, text: "plain  text" },
      { line: 11, text: "last" },
    ])
  })
})

describe("lintTool", () => {
  test("hits a long first line, a large schema and an unjustified codemode opt-out", () => {
    expect(rules(lintTool("w", { name: "a", description: long(TOOL_FIRST_LINE + 1) }, false))).toEqual(["tool-first-line"])
    expect(rules(lintTool("w", { name: "a", input: { d: long(3000) } }, false))).toEqual(["tool-schema"])
    expect(rules(lintTool("w", { name: "a", options: { codemode: false } }, false))).toEqual(["tool-codemode"])
  })
  test("misses a short first line with long detail and a justified opt-out", () => {
    expect(lintTool("w", { name: "a", description: `Do it.\n${long(500)}` }, false)).toEqual([])
    expect(lintTool("w", { name: "a", options: { codemode: false } }, true)).toEqual([])
  })
})

describe("lintSkillDescription", () => {
  test("hits one character over the limit, at the description line", () => {
    expect(lintSkillDescription("s.md", skill(long(SKILL_DESCRIPTION + 1)))).toEqual([
      {
        file: "s.md",
        line: 3,
        rule: "skill-description",
        severity: "error",
        message: `description is ${SKILL_DESCRIPTION + 1} characters (max ${SKILL_DESCRIPTION})`,
      },
    ])
  })
  test("misses at the limit, and skips a file without a name", () => {
    expect(lintSkillDescription("s.md", skill(long(SKILL_DESCRIPTION)))).toEqual([])
    expect(lintSkillDescription("s.md", `---\ndescription: ${long(200)}\n---\n`)).toEqual([])
  })
})

describe("lintAgentDescription", () => {
  test("hits over the limit and misses at it", () => {
    expect(rules(lintAgentDescription("a.md", agent(`description: ${long(AGENT_DESCRIPTION + 1)}`)))).toEqual(["agent-description"])
    expect(lintAgentDescription("a.md", agent(`description: ${long(AGENT_DESCRIPTION)}`))).toEqual([])
  })
  test("reports frontmatter that does not parse as an agent-frontmatter error", () => {
    expect(lintAgentDescription("a.md", agent("description: bad: YAML")).map((f) => [f.rule, f.severity])).toEqual([["agent-frontmatter", "error"]])
  })
})

describe("lintContextBlock", () => {
  test("hits over the limit and misses at it, ignoring surrounding whitespace", () => {
    expect(rules(lintContextBlock("b.md", long(CONTEXT_BLOCK + 1)))).toEqual(["context-block"])
    expect(lintContextBlock("b.md", `\n${long(CONTEXT_BLOCK)}\n\n`)).toEqual([])
  })
})

describe("lintOmpSyntax", () => {
  test("hits omp URIs and tool names with their match", () => {
    expect(lintOmpSyntax("x.md", "ok\nLoad skill://debate with `bash`.").map((f) => [f.line, f.match])).toEqual([
      [2, "skill://"],
      [2, "`bash`"],
    ])
  })
  test("misses other URLs and plain words", () => {
    expect(lintOmpSyntax("x.md", "See https://example.com, then run bash.")).toEqual([])
  })
})

describe("parseYamlMapping", () => {
  test("parses a mapping, takes the last of a duplicate key, and gives {} for a list or an empty text", () => {
    for (const parse of [parseYamlMapping, parseYamlMappingWithPackage]) {
      expect(parse("name: a\nname: b\nsteps: 3\n")).toEqual({ name: "b", steps: 3 })
      expect(parse("- a\n- b\n")).toEqual({})
      expect(parse("")).toEqual({})
    }
  })
  test("under Bun throws the SyntaxError wording of Bun.YAML.parse that the CI scripts print", () => {
    expect(typeof Bun).toBe("object")
    expect(() => parseYamlMapping("description: a: b")).toThrow(new SyntaxError("YAML Parse error: Unexpected token"))
    expect(() => parseYamlMapping("name: x\n\tdescription: y")).toThrow("YAML Parse error: Tab characters cannot be used as indentation")
    expect(() => parseYamlMapping('description: "open')).toThrow("YAML Parse error: Unexpected EOF")
  })
  test("without Bun throws a SyntaxError with the first line of the yaml package's message", () => {
    expect(() => parseYamlMappingWithPackage("description: a: b")).toThrow(
      new SyntaxError("YAML Parse error: Nested mappings are not allowed in compact mappings at line 1, column 14:"),
    )
    expect(() => parseYamlMappingWithPackage("name: x\n\tdescription: y")).toThrow("YAML Parse error: Tabs are not allowed as indentation")
    expect(() => parseYamlMappingWithPackage('description: "open')).toThrow('YAML Parse error: Missing closing "quote')
  })
})

describe("lintSkillFrontmatter", () => {
  test("hits a missing frontmatter, a missing field and invalid YAML", () => {
    expect(lintSkillFrontmatter("s.md", "body").map((f) => f.message)).toEqual(["SKILL.md has no frontmatter"])
    expect(lintSkillFrontmatter("s.md", "---\nname: a\n---\nbody").map((f) => f.message)).toEqual(["frontmatter has no description"])
    expect(lintSkillFrontmatter("s.md", "---\nname: a\ndescription: Use when x: y.\n---\n")[0]?.message).toContain("not valid YAML")
  })
  test("misses a quoted description with a colon", () => {
    expect(lintSkillFrontmatter("s.md", '---\nname: a\ndescription: "Use when x: y."\n---\nbody')).toEqual([])
  })
})

describe("lintRelativeLinks", () => {
  const present = new Set(["s/references/a.md"])
  const missing = (text: string) => lintRelativeLinks("s/SKILL.md", text, (target) => present.has(target)).map((f) => [f.line, f.match])
  test("hits a missing relative target", () => {
    expect(missing("ok\n[b](references/b.md)")).toEqual([[2, "references/b.md"]])
  })
  test("misses a present target, URLs and absolute paths", () => {
    expect(missing("[a](references/a.md) [w](https://x.io/b.md) [r](/abs.md)")).toEqual([])
  })
  test("skips code spans and fenced code", () => {
    expect(missing("`[x](gone.md)`\n```\n[y](gone.md)\n```")).toEqual([])
  })
})

describe("lintPitfalls", () => {
  const entry = "## Title\n\n**Symptom:** `exact text`\n**Cause:** why\n**Fix:** do this\n"
  test("misses a well-formed entry", () => {
    expect(lintPitfalls("p.md", `# Pitfalls\n\n${entry}`)).toEqual([])
  })
  test("hits a file without entries, a missing field and an unquoted symptom", () => {
    expect(lintPitfalls("p.md", "# Pitfalls\n").map((f) => f.message)).toEqual(["no `## <title>` entry"])
    expect(lintPitfalls("p.md", "## T\n**Symptom:** `x`\n**Fix:** y\n").map((f) => [f.line, f.rule])).toEqual([[1, "pitfalls-format"]])
    expect(lintPitfalls("p.md", "## T\n**Symptom:** plain\n**Cause:** c\n**Fix:** f\n").map((f) => f.line)).toEqual([2])
  })
})

describe("lintPitfallsPointer", () => {
  test("hits a SKILL.md without the pointer, or a missing one", () => {
    expect(rules(lintPitfallsPointer("SKILL.md", "body"))).toEqual(["pitfalls-pointer"])
    expect(rules(lintPitfallsPointer("SKILL.md", undefined))).toEqual(["pitfalls-pointer"])
  })
  test("misses a SKILL.md that points to it", () => {
    expect(lintPitfallsPointer("SKILL.md", "See references/pitfalls.md.")).toEqual([])
  })
})

describe("lintAgentRoles", () => {
  test("misses a tiered agent with steps, and returns its role", () => {
    expect(lintAgentRoles("a.md", agent(GOOD_AGENT), false)).toEqual({ role: "standard", findings: [] })
  })
  test("hits no frontmatter, a missing tier, a pinned model and bad steps", () => {
    expect(rules(lintAgentRoles("a.md", "body", false).findings)).toEqual(["agent-frontmatter"])
    expect(rules(lintAgentRoles("a.md", agent("steps: 0\nmodel: x/y"), false).findings)).toEqual([
      "agent-model-tier",
      "agent-model-pin",
      "agent-steps",
    ])
  })
  test("accepts a pinned model when allowed, and reports an unknown tier", () => {
    expect(lintAgentRoles("a.md", agent(`${GOOD_AGENT}\nmodel: x/y`), true).findings).toEqual([])
    const unknown = lintAgentRoles("a.md", agent(GOOD_AGENT.replace("standard", "huge")), false)
    expect(unknown.role).toBeUndefined()
    expect(unknown.findings.map((f) => f.message)).toEqual([expect.stringContaining('unknown model tier "huge"')])
  })
})

describe("lintEmphasis", () => {
  test("hits markers and all-caps keywords mid-line, with the fixed message", () => {
    const findings = lintEmphasis("x.md", "IMPORTANT: read this.\nYou MUST run it, and NEVER skip.\nCRITICAL step.")
    expect(findings.map((f) => [f.line, f.match])).toEqual([
      [1, "IMPORTANT"],
      [2, "MUST, NEVER"],
      [3, "CRITICAL"],
    ])
    expect(
      findings.every(
        (f) =>
          f.severity === "warning" &&
          f.message === "Current models overtrigger on emphasis; use a plain instruction, with the reason in one clause.",
      ),
    ).toBe(true)
  })
  test("misses lower-case and title-case words", () => {
    expect(lintEmphasis("x.md", "You must run it. Never skip. Always check. Important detail.")).toEqual([])
  })
  test("skips code spans, fenced code and frontmatter", () => {
    expect(lintEmphasis("x.md", "---\ndescription: MUST\n---\nUse `MUST` here.\n```\nNEVER\n```")).toEqual([])
  })
  test("gives one warning per file for the line-start keyword format", () => {
    const text = "MUST run the tests.\n- NEVER push.\n- **ALWAYS** lint.\nPlain text with IMPORTANT inside."
    expect(lintEmphasis("x.md", text).map((f) => [f.line, f.match])).toEqual([
      [1, "MUST"],
      [4, "IMPORTANT"],
    ])
    expect(lintEmphasis("x.md", "Intro.\n- **NEVER** push.\n- MUST lint.").map((f) => [f.line, f.match])).toEqual([[2, "NEVER"]])
  })
})

describe("lintHedge", () => {
  test("hits hedge words, one warning per line", () => {
    expect(lintHedge("x.md", "You should run it if possible.\nTry to lint, and consider the cost.").map((f) => [f.line, f.match])).toEqual([
      [1, "should, if possible"],
      [2, "Try to, consider"],
    ])
  })
  test("misses direct instructions and words that only contain a hedge", () => {
    expect(lintHedge("x.md", "Run the tests. It was considered and shoulders it.")).toEqual([])
  })
  test("skips code spans, fenced code, blockquotes and quoted text", () => {
    expect(lintHedge("x.md", 'Use `should` here.\n```\nyou might\n```\n> you should\nSay "try to" verbatim.')).toEqual([])
    expect(lintHedge("x.md", "Say 'try to' verbatim.\nSay \u2018try to\u2019 verbatim.\nSay \u201ctry to\u201d verbatim.")).toEqual([])
  })
  test("treats an apostrophe as no quote", () => {
    expect(lintHedge("x.md", "Don't try to fix it; it's fine.").map((f) => f.match)).toEqual(["try to"])
  })
  test("skips a single-quoted span that holds a contraction", () => {
    expect(lintHedge("x.md", "Print 'Don't try to reconnect' verbatim.")).toEqual([])
  })
  test("a decade abbreviation opens no quote", () => {
    expect(lintHedge("x.md", "For '90s data, consider using John's copy of the customers' records.").map((f) => f.match)).toEqual(["consider"])
  })
  test("skips a code span that holds a shorter backtick run", () => {
    expect(lintHedge("x.md", "Run ``echo `should` now`` first.")).toEqual([])
  })
  test("keeps a three-backtick line inside a four-backtick fence as code", () => {
    expect(lintHedge("x.md", "````md\n```\nyou should\n```\nyou might\n````\nRun it.")).toEqual([])
  })
  test("a backtick line does not close a tilde fence, and prose after the real closer is checked", () => {
    expect(lintHedge("x.md", "~~~md\n```\nyou should\n~~~\nyou might").map((f) => [f.line, f.match])).toEqual([[5, "might"]])
  })
})

describe("lintModelName", () => {
  test("hits model names and provider/model ids in prose", () => {
    const text = "Use claude-sonnet-4-5 or gpt-5.\nOpus is slow; try anthropic/claude-opus-4.\nGemini works."
    expect(lintModelName("plugins/p/common/skills/s/SKILL.md", text).map((f) => [f.line, f.match])).toEqual([
      [1, "claude-sonnet-4-5, gpt-5"],
      [2, "Opus, anthropic/claude-opus-4"],
      [3, "Gemini"],
    ])
  })
  test("misses product names that share a prefix", () => {
    expect(lintModelName("x.md", "Claude Code reads .claude-plugin and claude-hooks.json; see GPT docs.")).toEqual([])
  })
  test("misses npm scopes and provider pairs in prose", () => {
    expect(lintModelName("x.md", "Run npx @google/design.md; an OpenAI/provider abstraction; Anthropic/Claude models.")).toEqual([])
    expect(lintModelName("x.md", "Install @google/gemini-cli or @anthropic/claude-3-tools.")).toEqual([])
  })
  test("skips code spans, fenced code, URLs and unshipped docs or lib files", () => {
    expect(lintModelName("x.md", "Pin `claude-opus-4`.\n```\ngpt-5\n```\n[x](https://h/claude-3)")).toEqual([])
    expect(lintModelName("docs/engineering.md", "Use opus.")).toEqual([])
    expect(lintModelName("lib/src/coding-core.md", "Use opus.")).toEqual([])
  })
})

describe("isUnshippedDocFile", () => {
  test("is true under docs/ or lib/, false under a shipped tree below them", () => {
    expect(isUnshippedDocFile("docs/a.md")).toBe(true)
    expect(isUnshippedDocFile("/repo/lib/src/x.md")).toBe(true)
    expect(isUnshippedDocFile("/usr/lib/x/plugins/p/common/skills/s/SKILL.md")).toBe(false)
    expect(isUnshippedDocFile("plugins/p/common/agents/a.md")).toBe(false)
  })
})

describe("agenticFileKind", () => {
  test("chooses the kind from the path", () => {
    expect(agenticFileKind("p/skills/s/SKILL.md")).toBe("skill")
    expect(agenticFileKind("p/skills/s/SKILL.opencode.md")).toBe("skill")
    expect(agenticFileKind("p/skills/s/references/pitfalls.md")).toBe("pitfalls")
    expect(agenticFileKind("p/common/agents/a.md")).toBe("agent")
    expect(agenticFileKind("p/agents.src/a.md")).toBe("agent")
    expect(agenticFileKind("p/common/rules/r.md")).toBe("rule")
    expect(agenticFileKind("AGENTS.md")).toBe("steering")
    expect(agenticFileKind("x/CLAUDE.md")).toBe("steering")
    expect(agenticFileKind("p/skills/s/references/other.md")).toBe("reference")
    expect(agenticFileKind("p/docs/references/other.md")).toBeUndefined()
    expect(agenticFileKind("shared/agents/pr-reviewer.md")).toBe("agent-body")
    expect(agenticFileKind("p/common/agents/roles.json")).toBeUndefined()
  })
})

describe("lintAgenticFile", () => {
  test("returns nothing for a file that is not an agentic asset", () => {
    expect(lintAgenticFile("README.md", "You MUST [x](gone.md)", none)).toEqual([])
  })
  test("runs the skill rules, and the pitfalls pointer only when the pitfalls file exists", () => {
    const text = `${skill(long(SKILL_DESCRIPTION + 1))}Load skill://x. You should [b](gone.md).\n`
    expect(rules(lintAgenticFile("s/SKILL.md", text, none))).toEqual(["skill-description", "omp-syntax", "relative-link", "hedge"])
    const withPitfalls = { exists: (target: string) => target === "s/references/pitfalls.md" }
    expect(rules(lintAgenticFile("s/SKILL.md", skill("d"), withPitfalls))).toEqual(["pitfalls-pointer"])
  })
  test("runs the agent rules, but not on a translated agent", () => {
    expect(rules(lintAgenticFile("p/agents/a.md", agent("description: d"), none))).toEqual(["agent-model-tier", "agent-steps"])
    expect(lintAgenticFile("p/agents/a.claude.md", agent("description: d"), none)).toEqual([])
  })
  test("reports agent frontmatter that does not parse once, as an error", () => {
    const findings = lintAgenticFile("p/agents/a.md", agent("description: bad: YAML"), none)
    expect(findings.map((f) => [f.rule, f.severity])).toEqual([["agent-frontmatter", "error"]])
  })
  test("accepts the delivery plugin's fallback model pins, and no other plugin's", () => {
    const pinned = agent(`${GOOD_AGENT}\nmodel: "amazon-bedrock/global.anthropic.claude-sonnet-5-5#medium"`)
    expect(rules(lintAgenticFile("plugins/delivery/agents.src/implementer.md", pinned, none))).toEqual([])
    expect(rules(lintAgenticFile("plugins/delivery/common/agents/implementer.md", pinned, none))).toEqual([])
    expect(rules(lintAgenticFile("plugins/other/agents.src/implementer.md", pinned, none))).toEqual(["agent-model-pin"])
  })
  test("checks a shared agent body for omp syntax and prose, not frontmatter or links", () => {
    const body = "<!-- part: body -->\nYou review. Use skill://x. You should [b](gone.md).\n"
    expect(rules(lintAgenticFile("shared/agents/pr-reviewer.md", body, none))).toEqual(["omp-syntax", "hedge"])
  })
  test("runs the steering and prose rules on a skill reference", () => {
    const text = "Use skill://x. You should [b](gone.md).\n"
    expect(rules(lintAgenticFile("p/skills/s/references/guide.md", text, none))).toEqual(["omp-syntax", "relative-link", "hedge"])
    expect(rules(lintAgenticFile("p/skills/s/references/guide.omp.md", text, none))).toEqual(["relative-link", "hedge"])
  })
  test("skips links in a code span with a shorter backtick run and in a four-backtick fence", () => {
    const text = "Run ``[a](gone.md) ` x`` now.\n````md\n```\n[b](gone.md)\n```\n[c](gone.md)\n````\n"
    expect(lintAgenticFile("p/skills/s/references/guide.md", text, none)).toEqual([])
    expect(lintRelativeLinks("s/SKILL.md", text, () => false)).toEqual([])
  })
  test("skips omp syntax in an OMP or pi variant and outside skills and agents", () => {
    expect(lintAgenticFile("p/agents/a.omp.md", "Use skill://x.", none)).toEqual([])
    expect(lintAgenticFile("AGENTS.md", "Use skill://x.", none)).toEqual([])
  })
  test("lets an OpenCode variant link to a file that exists only as an OpenCode variant", () => {
    const exists = (target: string) => target === "s/references/b.opencode.md"
    expect(lintAgenticFile("s/SKILL.opencode.md", `${skill("d")}[b](references/b.md)`, { exists })).toEqual([])
    expect(rules(lintAgenticFile("s/SKILL.md", `${skill("d")}[b](references/b.md)`, { exists }))).toEqual(["relative-link"])
  })
  test("runs the prose rules on rules files and AGENTS.md", () => {
    expect(rules(lintAgenticFile("p/rules/r.md", "NEVER use opus.", none))).toEqual(["emphasis", "model-name"])
    expect(rules(lintAgenticFile("CLAUDE.md", "You might [b](gone.md).", none))).toEqual(["relative-link", "hedge"])
  })
  test("skips the model-roles contract and omp syntax under the generic profile, and keeps the generic checks", () => {
    expect(lintAgenticFile("p/agents/a.md", agent("description: d\nmodel: x/y"), none, "generic")).toEqual([])
    expect(rules(lintAgenticFile("p/agents/a.md", agent(`description: ${long(AGENT_DESCRIPTION + 1)}`), none, "generic"))).toEqual(["agent-description"])
    expect(rules(lintAgenticFile("p/agents/a.md", "Review.\n", none, "generic"))).toEqual(["agent-frontmatter"])
    expect(rules(lintAgenticFile("p/agents/a.md", agent("description: bad: YAML"), none, "generic"))).toEqual(["agent-frontmatter"])
    const text = `${skill("d")}Load skill://x. You should [b](gone.md).\n`
    expect(rules(lintAgenticFile("s/SKILL.md", text, none, "generic"))).toEqual(["relative-link", "hedge"])
  })
})
