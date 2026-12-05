import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FORMULAS, FORMULAS_DIR, FORMULAS_TOOL, formulaWorkspace, installFormulas, runFormulas } from "./formulas.ts"

const dir = mkdtempSync(join(tmpdir(), "beads-formulas-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

type Step = { id: string; title: string; needs?: string[]; condition?: string; labels?: string[]; description?: string; metadata?: Record<string, unknown> }
type Formula = { formula: string; vars: Record<string, { default?: string; required?: boolean; enum?: string[] }>; steps: Step[] }

const shipped = readdirSync(FORMULAS_DIR).filter((file) => file.endsWith(".formula.toml"))
const feature = Bun.TOML.parse(readFileSync(join(FORMULAS_DIR, "beads-feature.formula.toml"), "utf8")) as Formula

test("ships exactly the formulas beads_formulas installs, each named for its file", () => {
  expect(shipped.map((file) => file.replace(/\.formula\.toml$/, "")).sort()).toEqual([...FORMULAS].sort())
  expect(feature.formula).toBe("beads-feature")
})

describe("beads-feature", () => {
  test("runs design, tests, implement, docs, review, signoff, deliver in that order", () => {
    expect(feature.steps.map((step) => step.id)).toEqual(["design", "tests", "implement", "docs", "review", "signoff", "deliver"])
    const needs = Object.fromEntries(feature.steps.map((step) => [step.id, step.needs ?? []]))
    expect(needs).toEqual({
      design: [],
      tests: ["design"],
      implement: ["design", "tests"],
      docs: ["implement"],
      review: ["docs"],
      signoff: ["review"],
      deliver: ["review", "signoff"],
    })
  })

  test("tests and signoff are conditional, each on its own var, which defaults to yes", () => {
    expect(feature.steps.filter((step) => step.condition).map((step) => [step.id, step.condition])).toEqual([
      ["tests", "{{tdd}} == yes"],
      ["signoff", "{{signoff}} == yes"],
    ])
    expect(feature.vars.tdd).toMatchObject({ default: "yes", enum: ["yes", "no"] })
    expect(feature.vars.signoff).toMatchObject({ default: "yes", enum: ["yes", "no"] })
    expect(feature.vars.title?.required).toBe(true)
    expect((feature.steps.find((step) => step.id === "signoff") as { gate?: { type: string } }).gate).toEqual({ type: "human" })
  })

  test("labels every step feature:<id>", () => {
    for (const step of feature.steps) expect(step.labels).toEqual([`feature:${step.id}`])
  })

  test("routes every agent step to a shipped agent; review loops on findings; deliver files flag follow-ups", () => {
    const step = (id: string) => feature.steps.find((candidate) => candidate.id === id)
    const routes = Object.fromEntries(
      feature.steps.filter((s) => s.id !== "signoff").map((s) => [s.id, String(s.metadata?.execution_agent_type)]),
    )
    expect(routes).toEqual({
      design: "implementer-high",
      tests: "implementer",
      implement: "operator",
      docs: "implementer",
      review: "code-reviewer",
      deliver: "shepherd",
    })
    expect(step("signoff")?.metadata).toBeUndefined()
    const plugins = join(FORMULAS_DIR, "..", "..", "..")
    const agents = new Set(
      readdirSync(plugins, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((plugin) => {
          try {
            return readdirSync(join(plugins, plugin.name, "agents.src")).map((file) => file.replace(/\.md$/, ""))
          } catch {
            return []
          }
        }),
    )
    for (const agent of Object.values(routes)) expect(agents).toContain(agent)
    expect(step("review")?.description).toContain("child of this step")
    expect(step("review")?.description).toContain("review_pass")
    expect(step("review")?.description).toContain("After pass 3")
    expect(step("review")?.description).toContain("updates those docs in the same change")
    expect(step("deliver")?.description).toContain("Flag:")
    expect(step("design")?.description).toContain("close this step with a note")
    expect(step("docs")?.description).toContain("README")
  })

  test("names every step after the feature and uses only declared vars", () => {
    const text = readFileSync(join(FORMULAS_DIR, "beads-feature.formula.toml"), "utf8")
    const used = new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]))
    expect([...used].sort()).toEqual(Object.keys(feature.vars).sort())
    for (const step of feature.steps) expect(step.title).toBe(`${step.id} {{title}}`)
  })
})

describe("formulaWorkspace", () => {
  test("an explicit workspace wins, resolved against the session directory", () => {
    expect(formulaWorkspace("ledger", "/w", "/elsewhere/.beads")).toBe("/w/ledger")
  })
  test("otherwise the directory holding the pinned store", () => {
    expect(formulaWorkspace(undefined, "/w", "/ledgers/app/.beads/")).toBe("/ledgers/app")
  })
  test("a pin that is not a .beads directory, or none, falls back to the session directory", () => {
    expect(formulaWorkspace(undefined, "/w", "/ledgers/custom-store")).toBe("/w")
    expect(formulaWorkspace(undefined, "/w", undefined)).toBe("/w")
  })
})

describe("runFormulas", () => {
  const workspace = (name: string) => {
    const path = join(dir, name)
    mkdirSync(join(path, ".beads"), { recursive: true })
    return path
  }

  test("installs, then leaves an identical copy alone", async () => {
    const repo = workspace("fresh")
    expect((await runFormulas({}, repo, undefined)).metadata).toMatchObject({ ok: true, copied: ["beads-feature"] })
    const again = await runFormulas({}, repo, undefined)
    expect(again.metadata).toMatchObject({ ok: true, unchanged: ["beads-feature"] })
    expect(again.content).toContain("bd mol bond beads-feature <epic>")
  })

  test("refuses a divergent copy unless force, and asks the host for the resolved workspace first", async () => {
    const repo = workspace("divergent")
    mkdirSync(join(repo, ".beads", "formulas"))
    writeFileSync(join(repo, ".beads", "formulas", "beads-feature.formula.toml"), "formula = \"local\"\n")
    expect((await runFormulas({}, repo, undefined)).metadata.ok).toBe(false)
    const asked: Array<[string, boolean]> = []
    const forced = await runFormulas({ force: true }, repo, undefined, async (target, force) => void asked.push([target, force]))
    expect(forced.metadata.ok).toBe(true)
    expect(asked).toEqual([[repo, true]])
  })

  test("a host refusal stops the install", async () => {
    const repo = workspace("refused")
    const refuse = async () => {
      throw new Error("denied")
    }
    await expect(runFormulas({}, repo, undefined, refuse)).rejects.toThrow("denied")
    expect(readdirSync(join(repo, ".beads"))).toEqual([])
  })

  test.each([
    [{ workspace: "" }, "workspace must be a non-empty string"],
    [{ workspace: 3 }, "workspace must be a non-empty string"],
    [{ force: "yes" }, "force must be a boolean"],
  ])("rejects %j", async (input, message) => {
    expect((await runFormulas(input, dir, undefined)).content).toBe(`${FORMULAS_TOOL}: ${message}`)
  })
})

describe("installFormulas", () => {
  test("refuses a .beads that is a regular file without throwing", () => {
    const repo = mkdtempSync(join(tmpdir(), "beads-formulas-file-"))
    try {
      writeFileSync(join(repo, ".beads"), "x\n")
      expect(installFormulas(repo, repo)).toMatchObject({ ok: false, copied: [], unchanged: [] })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
