import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Finding } from "@srobroek/opencode-lib/authoring-lint"
import {
  authoringSettings,
  autoLintEnabled,
  autoLintFiles,
  autoLintText,
  formatReport,
  lintTargets,
  resolveToolPath,
  runLint,
} from "./lint.ts"

const CLEAN_SKILL = "---\nname: demo\ndescription: Use when demonstrating the lint.\n---\n\n# Demo\n\nRead the file, then report.\n"
const HEDGED_SKILL = "---\nname: demo\ndescription: Use when demonstrating the lint.\n---\n\n# Demo\n\nYou should read the file.\n"
const BROKEN_SKILL = "---\nname: demo\n---\n\n# Demo\n"

const roots: string[] = []
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "authoring-lint-"))
  roots.push(root)
  return root
}
function put(root: string, file: string, text: string): string {
  const target = join(root, file)
  mkdirSync(join(target, ".."), { recursive: true })
  writeFileSync(target, text)
  return target
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const finding = (severity: Finding["severity"], rule: string): Finding => ({ file: "/repo/skills/demo/SKILL.md", line: 3, rule, severity, message: `${rule} message` })

describe("resolveToolPath", () => {
  test("drops a leading @, expands ~ and resolves relative paths against cwd", () => {
    expect(resolveToolPath("@skills/a/SKILL.md", "/repo", "/home/u")).toBe("/repo/skills/a/SKILL.md")
    expect(resolveToolPath("~/.pi/agent/AGENTS.md", "/repo", "/home/u")).toBe("/home/u/.pi/agent/AGENTS.md")
    expect(resolveToolPath("/abs/rules/x.md", "/repo", "/home/u")).toBe("/abs/rules/x.md")
  })
})

describe("lintTargets", () => {
  test("walks directories for agentic files and skips .git and node_modules", () => {
    const root = scratch()
    const skill = put(root, "skills/demo/SKILL.md", CLEAN_SKILL)
    const steering = put(root, "AGENTS.md", "# Steering\n")
    put(root, "node_modules/pkg/skills/other/SKILL.md", BROKEN_SKILL)
    put(root, ".git/rules/x.md", "# x\n")
    put(root, "docs/notes.md", "# notes\n")
    expect(lintTargets([root], "/").files).toEqual([steering, skill].sort())
  })

  test("reports missing paths and named files that are not agentic", () => {
    const root = scratch()
    put(root, "README.md", "# readme\n")
    const targets = lintTargets(["README.md", "gone"], root)
    expect(targets).toEqual({ files: [], missing: ["gone"], skipped: ["README.md"] })
  })
})

describe("formatReport", () => {
  const targets = { files: ["/repo/skills/demo/SKILL.md"], missing: [], skipped: [] }

  test("fails on an error and lists errors before warnings", () => {
    const report = formatReport(targets, [finding("warning", "hedge"), finding("error", "skill-frontmatter")], [], "/repo")
    expect(report.failed).toBe(true)
    expect(report.text.split("\n")).toEqual([
      "authoring_lint: 1 file, 1 error, 1 warning",
      "skills/demo/SKILL.md:3 error skill-frontmatter: skill-frontmatter message",
      "skills/demo/SKILL.md:3 warning hedge: hedge message",
    ])
  })

  test("passes with warnings only", () => {
    const report = formatReport(targets, [finding("warning", "hedge")], [], "/repo")
    expect(report.failed).toBe(false)
    expect(report.warnings).toBe(1)
  })

  test("fails on a missing path or an unreadable file", () => {
    expect(formatReport({ ...targets, missing: ["gone"] }, [], [], "/repo").failed).toBe(true)
    expect(formatReport(targets, [], ["/repo/skills/demo/SKILL.md"], "/repo").failed).toBe(true)
  })
})

describe("runLint", () => {
  test("reports an injected error as a failure and a hedge as a warning", () => {
    const root = scratch()
    put(root, "skills/broken/SKILL.md", BROKEN_SKILL)
    put(root, "skills/hedged/SKILL.md", HEDGED_SKILL)
    const report = runLint(["skills"], root)
    expect(report.failed).toBe(true)
    expect(report.text).toContain("skills/broken/SKILL.md:1 error skill-frontmatter")
    expect(report.text).toContain("skills/hedged/SKILL.md:8 warning hedge")
  })

  test("passes a clean file", () => {
    const root = scratch()
    put(root, "skills/demo/SKILL.md", CLEAN_SKILL)
    expect(runLint(["skills/demo/SKILL.md"], root)).toMatchObject({ failed: false, errors: 0, warnings: 0, files: 1 })
  })
})

describe("autoLintFiles", () => {
  test("covers a successful write or edit of an agentic file", () => {
    expect(autoLintFiles("write", { path: "skills/demo/SKILL.md", content: "" }, false, "/repo")).toEqual(["/repo/skills/demo/SKILL.md"])
    expect(autoLintFiles("edit", { path: "/repo/AGENTS.md", edits: [] }, false, "/repo")).toEqual(["/repo/AGENTS.md"])
  })

  test("covers no failed call, other tool or other file", () => {
    expect(autoLintFiles("write", { path: "skills/demo/SKILL.md" }, true, "/repo")).toEqual([])
    expect(autoLintFiles("read", { path: "skills/demo/SKILL.md" }, false, "/repo")).toEqual([])
    expect(autoLintFiles("write", { path: "src/index.ts" }, false, "/repo")).toEqual([])
  })
})

describe("settings", () => {
  test("auto-lint is on unless autoLint is false", () => {
    expect(autoLintEnabled({})).toBe(true)
    expect(autoLintEnabled({ autoLint: "no" })).toBe(true)
    expect(autoLintEnabled({ autoLint: false })).toBe(false)
  })

  test("reads the authoring key of the settings file and keeps auto-lint on when it is unusable", () => {
    const root = scratch()
    expect(authoringSettings(join(root, "absent.json"))).toEqual({ autoLint: true, warning: undefined })
    const off = put(root, "off.json", JSON.stringify({ authoring: { autoLint: false } }))
    expect(authoringSettings(off).autoLint).toBe(false)
    const broken = put(root, "broken.json", "{")
    const settings = authoringSettings(broken)
    expect(settings.autoLint).toBe(true)
    expect(settings.warning).toContain("auto-lint stays on")
  })
})

describe("autoLintText", () => {
  test("shows errors only and stays silent without them", () => {
    expect(autoLintText([finding("warning", "hedge")], "/repo")).toBeUndefined()
    expect(autoLintText([finding("error", "skill-frontmatter"), finding("warning", "hedge")], "/repo")).toBe(
      "authoring_lint found 1 error in the file just written:\nskills/demo/SKILL.md:3 error skill-frontmatter: skill-frontmatter message",
    )
  })
})
