import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const ROOT = path.join(import.meta.dir, "..")
const PLUGINS = path.join(ROOT, "plugins")
const NEEDLE = "pi-subagents"

/** Lines that may still name pi-subagents, by line pattern. */
const ALLOWED_LINES: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  { pattern: /npm:pi-subagents|companion/i, reason: "companion pin, S37-d (#453)" },
]

/**
 * Files that may still name pi-subagents, with the reason. Keep this short: drop an entry
 * once its file is clean, which the last test below enforces.
 */
const ALLOWED_FILES: Readonly<Record<string, string>> = {
  // Plugins whose subject is pi-subagents itself.
  "plugins/child-gates/": "registers gates in pi-subagents children",
  "plugins/herdr-core/": "opens pi-subagents inspectors",
  "plugins/modes/": "dropped plugin, pi-subagents modes",
  "plugins/remote-workers/": "dropped plugin, pi-subagents remote children",
  "plugins/project/common/skills/project-scaffold/references/plugins.md": "describes child-gates and herdr-core",
  // pi agent definitions: frontmatter and output sentence (S37-a, S36).
  "common/agents/": "pi agent definitions, S37-a",
  // How a pi agent file loads its extensions (subagentOnlyExtensions), S37-a.
  "plugins/autopilot/pi/README.md": "child extension loading, S37-a",
  "plugins/beads/pi/README.md": "child extension loading and handoff check, S37-a",
  "plugins/delivery/pi/README.md": "ships pi agent files, S37-a",
  "plugins/design/pi/README.md": "agent tool table, S37-a",
  "plugins/journeys/pi/README.md": "agent tools lists, S37-a",
  "plugins/whats-new/pi/README.md": "agent marker gate, S37-b",
  // Rewritten by open S36 PRs; clean them after those land.
  "plugins/agent-researcher/pi/README.md": "#446",
  "plugins/agent-reviewer/pi/README.md": "#444",
  "plugins/speckit-beads/pi/README.md": "#446",
  "plugins/authoring/common/skills/agentic-authoring/references/pitfalls.md": "#442",
  "plugins/dep-update/pi/README.md": "#442",
  "plugins/find-tools/pi/README.md": "#442",
  "plugins/quality/pi/README.md": "#442",
  "plugins/trunk-dev/pi/README.md": "#442",
  "plugins/worktrunk/pi/README.md": "#442",
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : [full]
  })
}

/**
 * Every `common/` file and `pi/README.md` under plugins/, as repo-relative paths.
 * `pi/README.md` is built from the plugin's `README.md`: fix a hit there.
 */
function scannedFiles(): string[] {
  return readdirSync(PLUGINS).flatMap((plugin) => {
    const base = path.join(PLUGINS, plugin)
    const files: string[] = []
    const common = path.join(base, "common")
    if (existsSync(common)) files.push(...walk(common))
    const readme = path.join(base, "pi", "README.md")
    if (existsSync(readme)) files.push(readme)
    return files.map((file) => path.relative(ROOT, file))
  })
}

function allowedFile(rel: string): boolean {
  return Object.keys(ALLOWED_FILES).some((key) => (key.endsWith("/") ? rel.includes(key) : rel === key))
}

function hits(rel: string): string[] {
  return readFileSync(path.join(ROOT, rel), "utf8")
    .split("\n")
    .flatMap((line, i) => (line.includes(NEEDLE) ? [`${rel}:${i + 1}: ${line.trim()}`] : []))
}

test("scan covers the known sources", () => {
  const files = scannedFiles()
  expect(files).toContain("plugins/debate/common/skills/debate/SKILL.pi.md")
  expect(files).toContain("plugins/autopilot/pi/README.md")
})

test("no pi-subagents text outside the allow list", () => {
  const stray = scannedFiles()
    .filter((rel) => !allowedFile(rel))
    .flatMap(hits)
    .filter((hit) => !ALLOWED_LINES.some(({ pattern }) => pattern.test(hit)))
  expect(stray).toEqual([])
})

test("every file entry in the allow list still has a hit", () => {
  const files = scannedFiles()
  const stale = Object.keys(ALLOWED_FILES).filter(
    (key) => !files.some((rel) => (key.endsWith("/") ? rel.includes(key) : rel === key) && hits(rel).length > 0),
  )
  expect(stale).toEqual([])
})
