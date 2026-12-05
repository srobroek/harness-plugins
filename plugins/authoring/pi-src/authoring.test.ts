import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { createAuthoringExtension } from "./authoring.ts"

type Content = Array<{ type: string; text?: string }>
type ToolResult = { content: Content; details: Record<string, number>; isError?: boolean }
type Tool = { name: string; execute: (id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<ToolResult> }
type ResultHandler = (event: unknown, ctx: unknown) => { content: Content } | undefined

function fakePi(): { api: ExtensionAPI; tools: Tool[]; results: ResultHandler[]; notices: string[] } {
  const tools: Tool[] = []
  const results: ResultHandler[] = []
  const notices: string[] = []
  const api = {
    registerTool: (tool: Tool) => tools.push(tool),
    on: (event: string, handler: ResultHandler) => {
      if (event === "tool_result") results.push(handler)
    },
  } as unknown as ExtensionAPI
  return { api, tools, results, notices }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A project with a broken and a clean skill, and a settings file holding `settings`. */
function project(settings?: unknown): { root: string; settingsFile: string } {
  const root = mkdtempSync(join(tmpdir(), "authoring-ext-"))
  roots.push(root)
  for (const [name, text] of [
    ["broken", "---\nname: broken\n---\n\n# Broken\n"],
    ["clean", "---\nname: clean\ndescription: Use when testing auto-lint.\n---\n\n# Clean\n\nYou should read it.\n"],
  ]) {
    mkdirSync(join(root, "skills", name as string), { recursive: true })
    writeFileSync(join(root, "skills", name as string, "SKILL.md"), text as string)
  }
  const settingsFile = join(root, "settings.json")
  if (settings !== undefined) writeFileSync(settingsFile, JSON.stringify(settings))
  return { root, settingsFile }
}

function setUp(settings?: unknown) {
  const { root, settingsFile } = project(settings)
  const pi = fakePi()
  createAuthoringExtension(() => settingsFile)(pi.api)
  const ctx = { cwd: root, hasUI: true, ui: { notify: (message: string) => pi.notices.push(message) } }
  const handler = pi.results[0]
  if (!handler) throw new Error("no tool_result handler")
  const written = (path: string, toolName = "write", isError = false) =>
    handler({ toolName, input: { path }, isError, content: [{ type: "text", text: "Wrote file" }] }, ctx)
  return { pi, ctx, written }
}

describe("auto-lint", () => {
  test("appends the errors of a written agentic file to the result", () => {
    const patch = setUp().written("skills/broken/SKILL.md")
    expect(patch?.content[0]).toEqual({ type: "text", text: "Wrote file" })
    expect(patch?.content[1]?.text).toContain("skills/broken/SKILL.md:1 error skill-frontmatter")
  })

  test("stays silent on a file with warnings only, a failed write and another file", () => {
    const { written } = setUp()
    expect(written("skills/clean/SKILL.md")).toBeUndefined()
    expect(written("skills/broken/SKILL.md", "write", true)).toBeUndefined()
    expect(written("src/index.ts")).toBeUndefined()
  })

  test("is off when the settings set autoLint to false", () => {
    expect(setUp({ authoring: { autoLint: false } }).written("skills/broken/SKILL.md", "edit")).toBeUndefined()
  })

  test("lints an edit whose path holds a non-breaking space where the file has a plain one", () => {
    const { ctx, written } = setUp()
    const { cwd } = ctx
    mkdirSync(join(cwd, "my skills", "broken"), { recursive: true })
    writeFileSync(join(cwd, "my skills", "broken", "SKILL.md"), "---\nname: broken\n---\n\n# Broken\n")
    const patch = written("my\u00A0skills/broken/SKILL.md", "edit")
    expect(patch?.content[1]?.text).toContain("my skills/broken/SKILL.md:1 error skill-frontmatter")
  })

  test("warns once about unusable settings and keeps linting", () => {
    const { pi, written } = setUp({ authoring: true })
    expect(written("skills/broken/SKILL.md")?.content[1]?.text).toContain("error skill-frontmatter")
    written("skills/broken/SKILL.md")
    expect(pi.notices).toHaveLength(1)
    expect(pi.notices[0]).toContain("auto-lint stays on")
  })
})

describe("authoring_lint", () => {
  test("fails on errors and lists warnings", async () => {
    const { pi, ctx } = setUp()
    const tool = pi.tools.find((candidate) => candidate.name === "authoring_lint")
    if (!tool) throw new Error("authoring_lint was not registered")
    const failed = await tool.execute("call", { paths: ["skills"] }, undefined, undefined, ctx)
    expect(failed.isError).toBe(true)
    expect(failed.details).toEqual({ files: 2, errors: 1, warnings: 1 })
    const passed = await tool.execute("call", { paths: ["skills/clean"] }, undefined, undefined, ctx)
    expect(passed.isError).toBe(false)
    expect(passed.content[0]?.text).toContain("warning hedge")
  })
})
