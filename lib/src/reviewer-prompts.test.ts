import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const plugins = join(import.meta.dir, "../../plugins")
// A plugin that also ships to Claude Code keeps the OpenCode form as `<agent>.opencode.md`.
const shipped = (plugin: string, agent: string): string => {
  const directory = join(plugins, plugin, "common", "agents")
  const file = [`${agent}.opencode.md`, `${agent}.md`].map((name) => join(directory, name)).find(existsSync)
  return readFileSync(file ?? join(directory, `${agent}.md`), "utf8")
}

// The rules every reviewer applies (review-standards: rules), and the checklist the full reviewers add.
const RULES = ["Standards check: load `lang-<language>`", "`quality-code-policy`", "A departure with no stated reason", "stack-changing diff"]
const CHECKLIST = ["a helper copied where one shared home exists", "a lint allowed without a stated reason", "serialized or published contract with no authoritative source", "TypeSpec for owned contracts", "`.proto` or GraphQL SDL for their native protocols", "published schema for third-party contracts", "cannot be reproduced from the pinned inputs"]

const reviewers = [
  { plugin: "agent-reviewer", agent: "code-reviewer", checklist: true },
  { plugin: "agent-reviewer", agent: "pr-reviewer", checklist: true },
  { plugin: "delivery", agent: "pr-reviewer", checklist: true },
  { plugin: "agent-reviewer", agent: "security-auditor", checklist: false },
]

describe("shipped reviewer prompts carry the standards instructions", () => {
  for (const { plugin, agent, checklist } of reviewers) {
    test(`${plugin}/${agent}`, () => {
      const prompt = shipped(plugin, agent)
      for (const phrase of RULES) expect(prompt).toContain(phrase)
      for (const phrase of CHECKLIST) checklist ? expect(prompt).toContain(phrase) : expect(prompt).not.toContain(phrase)
    })
  }
})

// One phrase per part of review-depth.md, in part order: chain, critique, fidelity, latent, observability, design.
const DEPTH_ALL = ["cause -> mechanism -> effect", "head SHA already enforces", "claim with no hunk behind it", "works today but is likely", "logs nothing", "what alternative was rejected"]
const DEPTH_SECURITY = ["cause -> mechanism -> effect", "head SHA already enforces", "logs nothing"]

const depthFull = [
  { plugin: "agent-reviewer", agent: "code-reviewer" },
  { plugin: "agent-reviewer", agent: "pr-reviewer" },
  { plugin: "delivery", agent: "pr-reviewer" },
]
const depthNone = [
  { plugin: "agent-reviewer", agent: "adversarial-challenger" },
  { plugin: "design", agent: "design-critic" },
  { plugin: "design", agent: "a11y-auditor" },
  { plugin: "speckit-beads", agent: "speckit-verify" },
]

describe("shipped reviewer prompts carry the review-depth rules they include", () => {
  for (const { plugin, agent } of depthFull) {
    test(`${plugin}/${agent} has every part`, () => {
      const prompt = shipped(plugin, agent)
      for (const phrase of DEPTH_ALL) expect(prompt).toContain(phrase)
    })
  }

  test("agent-reviewer/security-auditor has chain, critique and observability only", () => {
    const prompt = shipped("agent-reviewer", "security-auditor")
    for (const phrase of DEPTH_ALL) DEPTH_SECURITY.includes(phrase) ? expect(prompt).toContain(phrase) : expect(prompt).not.toContain(phrase)
  })

  for (const agent of ["code-challenger", "refactor-challenger"]) {
    test(`code-challenge/${agent} has the chain only`, () => {
      const prompt = shipped("code-challenge", agent)
      for (const phrase of DEPTH_ALL) phrase === "cause -> mechanism -> effect" ? expect(prompt).toContain(phrase) : expect(prompt).not.toContain(phrase)
    })
  }

  for (const { plugin, agent } of depthNone) {
    test(`${plugin}/${agent} has none`, () => {
      const prompt = shipped(plugin, agent)
      for (const phrase of DEPTH_ALL) expect(prompt).not.toContain(phrase)
    })
  }

  test("review-depth.md stays within 400 tokens", () => {
    const fragment = readFileSync(join(import.meta.dir, "review-depth.md"), "utf8")
    expect(fragment.length / 4).toBeLessThanOrEqual(400)
  })
})

// The pi forms are hand-written, so this keeps them in step with the composed forms.
const piForm = (plugin: string, agent: string): string => readFileSync(join(plugins, plugin, "common", "agents", `${agent}.pi.md`), "utf8")
const piDepth = [
  { agent: "code-reviewer", latent: "A latent must-fix is P1." },
  { agent: "pr-reviewer", latent: "A latent must-fix is a Blocker." },
  { agent: "security-auditor", latent: undefined },
]

describe("pi reviewer forms carry the same review-depth rules as their other forms", () => {
  for (const { agent, latent } of piDepth) {
    test(`agent-reviewer/${agent}.pi`, () => {
      const pi = piForm("agent-reviewer", agent)
      const other = shipped("agent-reviewer", agent)
      expect(DEPTH_ALL.filter((phrase) => pi.includes(phrase))).toEqual(DEPTH_ALL.filter((phrase) => other.includes(phrase)))
      expect(DEPTH_ALL.some((phrase) => pi.includes(phrase))).toBe(true)
      if (latent) {
        expect(pi).toContain(latent)
        expect(other).toContain(latent)
      } else expect(pi).not.toContain("A latent must-fix")
    })
  }
})
