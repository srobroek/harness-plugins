import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Finding } from "@srobroek/opencode-lib/authoring-lint"
import {
  authoringProfiles,
  authoringSettings,
  autoLintEnabled,
  autoLintFiles,
  autoLintText,
  formatReport,
  isAuthoredSource,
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

  test("reads Unicode spaces as plain spaces and converts a file URL, as pi's write and edit do", () => {
    expect(resolveToolPath("my\u00A0skills/a/SKILL.md", "/repo", "/home/u")).toBe("/repo/my skills/a/SKILL.md")
    expect(resolveToolPath("@~/a\u202Fb/AGENTS.md", "/repo", "/home/u")).toBe("/home/u/a b/AGENTS.md")
    expect(resolveToolPath("file:///abs/rules/x.md", "/repo", "/home/u")).toBe("/abs/rules/x.md")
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
    expect(lintTargets([root], root).files).toEqual([steering, skill].sort())
  })

  test("reports missing paths and named files that are not agentic", () => {
    const root = scratch()
    put(root, "README.md", "# readme\n")
    const targets = lintTargets(["README.md", "gone"], root)
    expect(targets).toEqual({ files: [], missing: ["gone"], skipped: ["README.md"], refused: [] })
  })

  test("a path that cannot be resolved is reported and the other paths are still linted", () => {
    const root = scratch()
    const skill = put(root, "skills/demo/SKILL.md", "---\nname: demo\ndescription: d\n---\n")
    const targets = lintTargets(["file://host/not-local", "skills/demo/SKILL.md"], root)
    expect(targets.missing).toEqual(["file://host/not-local"])
    expect(targets.files).toEqual([skill])
  })

  test("refuses a named symbolic link or excluded directory instead of following it", () => {
    const root = scratch()
    put(root, "real/SKILL.md", CLEAN_SKILL)
    put(root, "node_modules/pkg/skills/other/SKILL.md", BROKEN_SKILL)
    mkdirSync(join(root, "skills/linked"), { recursive: true })
    symlinkSync(join(root, "real/SKILL.md"), join(root, "skills/linked/SKILL.md"))
    symlinkSync(join(root, "real"), join(root, "skills/dir-link"))
    const targets = lintTargets(["skills/linked/SKILL.md", "skills/dir-link", "node_modules"], root)
    expect(targets).toEqual({ files: [], missing: [], skipped: [], refused: ["skills/linked/SKILL.md", "skills/dir-link", "node_modules"] })
  })

  test("treats a child named ..skills as below cwd, not as outside it", () => {
    const root = scratch()
    put(root, "real/demo/SKILL.md", CLEAN_SKILL)
    put(root, "..plain/demo/SKILL.md", CLEAN_SKILL)
    symlinkSync(join(root, "real"), join(root, "..skills"))
    expect(lintTargets(["..skills/demo/SKILL.md"], root).refused).toEqual(["..skills/demo/SKILL.md"])
    expect(lintTargets(["..plain/demo/SKILL.md"], root).files).toEqual([join(root, "..plain/demo/SKILL.md")])
    expect(lintTargets(["../outside/SKILL.md"], root).missing).toEqual(["../outside/SKILL.md"])
  })

  test("refuses a named path under a symbolic link below cwd, and under one below its repository root", () => {
    const root = scratch()
    mkdirSync(join(root, ".git"))
    put(root, "real/demo/SKILL.md", CLEAN_SKILL)
    symlinkSync(join(root, "real"), join(root, "linked-skills"))
    const named = ["linked-skills/demo/SKILL.md", "linked-skills/demo", "linked-skills"]
    expect(lintTargets(named, root)).toEqual({ files: [], missing: [], skipped: [], refused: named })
    const outside = scratch()
    expect(lintTargets([join(root, named[0] as string)], outside).refused).toEqual([join(root, named[0] as string)])
    expect(lintTargets(["real/demo/SKILL.md"], root).files).toEqual([join(root, "real/demo/SKILL.md")])
  })

  test("refuses a named path with a .git or node_modules component, even when it is not the last", () => {
    const root = scratch()
    put(root, "node_modules/pkg/skills/other/SKILL.md", BROKEN_SKILL)
    put(root, ".git/skills/hook/SKILL.md", BROKEN_SKILL)
    const named = ["node_modules/pkg/skills", "node_modules/pkg/skills/other/SKILL.md", ".git/skills/hook/SKILL.md"]
    expect(lintTargets(named, root)).toEqual({ files: [], missing: [], skipped: [], refused: named })
  })

  test("auto-lint still follows a symbolic link", () => {
    const root = scratch()
    put(root, "real/demo/SKILL.md", CLEAN_SKILL)
    symlinkSync(join(root, "real"), join(root, "linked-skills"))
    expect(autoLintFiles("write", { path: "linked-skills/demo/SKILL.md" }, false, root)).toEqual([join(root, "linked-skills/demo/SKILL.md")])
  })

  test.skipIf(process.platform === "win32")("refuses a named FIFO with a recognised name, so the lint never reads it", () => {
    const root = scratch()
    mkdirSync(join(root, "skills/pipe"), { recursive: true })
    const fifo = spawnSync("mkfifo", [join(root, "skills/pipe/SKILL.md")])
    expect(fifo.status).toBe(0)
    expect(lintTargets(["skills/pipe/SKILL.md"], root)).toEqual({ files: [], missing: [], skipped: [], refused: ["skills/pipe/SKILL.md"] })
    const report = runLint(["skills/pipe/SKILL.md"], root)
    expect(report).toMatchObject({ failed: false, files: 0 })
    expect(report.text).toContain("skills/pipe/SKILL.md: not a regular file or a directory the lint enters; not linted")
  })
})

/** An OpenCode-form agent with neither a model-roles tier nor `steps`, and Oh My Pi syntax in its body. */
const BARE_AGENT = "---\ndescription: Reviews a change.\ntools: Read\n---\n\nReview the diff. Load skill://review first.\n"
const LONG_AGENT = `---\ndescription: ${"Reviews a change. ".repeat(10)}\n---\n\nReview the diff.\n`
const OMP_SKILL = "---\nname: demo\ndescription: Use when demonstrating the lint.\n---\n\n# Demo\n\nLoad skill://other first.\n"

describe("authoring profile", () => {
  /** A repository root: a `.git` directory, and `harness-kit.json` when `harnessKit` is set. */
  function repository(harnessKit: boolean): string {
    const root = scratch()
    mkdirSync(join(root, ".git"))
    if (harnessKit) put(root, "harness-kit.json", "{}\n")
    return root
  }

  test("one lint applies the repository contract in a harness-kit repository and the generic checks elsewhere", () => {
    const repo = repository(true)
    put(repo, "plugins/demo/agents.src/reviewer.md", BARE_AGENT)
    put(repo, "plugins/demo/common/skills/demo/SKILL.md", OMP_SKILL)
    put(repo, "plugins/demo/claude/agents/reviewer.md", BARE_AGENT)
    const plain = repository(false)
    put(plain, "agents/reviewer.md", BARE_AGENT)
    put(plain, "agents/long.md", LONG_AGENT)
    put(plain, "agents/bare.md", "Review the diff.\n")
    put(plain, "skills/demo/SKILL.md", OMP_SKILL)
    const report = runLint([repo, plain], scratch())
    const errors = report.text.split("\n").filter((line) => line.includes(" error "))
    expect(errors.map((line) => line.replace(/:\d+ error /, " ").replace(/:.*/, "")).sort()).toEqual(
      [
        `${join(repo, "plugins/demo/agents.src/reviewer.md")} agent-model-tier`,
        `${join(repo, "plugins/demo/agents.src/reviewer.md")} agent-steps`,
        `${join(repo, "plugins/demo/agents.src/reviewer.md")} omp-syntax`,
        `${join(repo, "plugins/demo/common/skills/demo/SKILL.md")} omp-syntax`,
        `${join(plain, "agents/bare.md")} agent-frontmatter`,
        `${join(plain, "agents/long.md")} agent-description`,
      ].sort(),
    )
  })

  test("is harness-plugins only for an authored source below a root with harness-kit.json", () => {
    const repo = repository(true)
    const plain = repository(false)
    const profileOf = authoringProfiles()
    expect(profileOf(join(repo, "plugins/demo/common/agents/a.md"))).toBe("harness-plugins")
    expect(profileOf(join(repo, "plugins/demo/pi/agents/a.md"))).toBe("generic")
    expect(profileOf(join(plain, "plugins/demo/common/agents/a.md"))).toBe("generic")
    const nested = join(repo, "vendor/other")
    mkdirSync(join(nested, ".git"), { recursive: true })
    expect(profileOf(join(nested, "plugins/demo/common/agents/a.md"))).toBe("generic")
  })

  test("authored sources are common/, agents.src/ and shared/agents/", () => {
    expect(isAuthoredSource("plugins/demo/common/skills/s/SKILL.md")).toBe(true)
    expect(isAuthoredSource("plugins/demo/agents.src/a.md")).toBe(true)
    expect(isAuthoredSource("shared/agents/pr-reviewer.md")).toBe(true)
    expect(isAuthoredSource("plugins/demo/omp/agents/a.md")).toBe(false)
    expect(isAuthoredSource("AGENTS.md")).toBe(false)
  })
})

describe("formatReport", () => {
  const targets = { files: ["/repo/skills/demo/SKILL.md"], missing: [], skipped: [], refused: [] }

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
