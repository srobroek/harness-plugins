import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkBumps } from "./bumps.ts"
import { checkConsistency } from "./consistency.ts"
import type { PluginSnapshot } from "./model.ts"
import { checkPractices } from "./practices.ts"
import { discoverPlugins, loadRepo } from "./repo.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "plugin-audit-repo-"))
}

function write(root: string, file: string, text: string): void {
  mkdirSync(join(root, file, ".."), { recursive: true })
  writeFileSync(join(root, file), text)
}

describe("loadRepo", () => {
  test("reads each plugin directory with its sources, skills, agents and test presence", () => {
    const root = tmp()
    try {
      write(root, "package.json", JSON.stringify({ name: "root", devDependencies: { "@biomejs/biome": "2.6.8" } }))
      write(root, ".release-please-manifest.json", JSON.stringify({ "plugins/demo": "0.1.0" }))
      write(root, "release-please-config.json", JSON.stringify({ packages: { "plugins/demo": {} } }))
      write(root, "plugins/demo/package.json", JSON.stringify({ version: "0.1.0" }))
      write(root, "plugins/demo/src/index.ts", "export {}")
      write(root, "plugins/demo/src/index.test.ts", "test")
      write(root, "plugins/demo/skills/s/SKILL.md", "# s")
      write(root, "plugins/demo/agents/a.md", "agent")
      write(root, "plugins/demo/README.md", "# demo")
      mkdirSync(join(root, "plugins/empty"))

      const repo = loadRepo(root)

      expect(repo.root).toMatchObject({ name: "root" })
      expect(repo.releaseManifest).toEqual({ "plugins/demo": "0.1.0" })
      expect(repo.plugins.map((p) => p.name)).toEqual(["demo"])
      const [demo] = repo.plugins
      expect(demo?.src.map((f) => f.path)).toEqual(["plugins/demo/src/index.ts"])
      expect(demo?.tests).toEqual(["index.test.ts"])
      expect(demo?.skills.map((f) => f.path)).toEqual(["plugins/demo/skills/s/SKILL.md"])
      expect(demo?.agents.map((f) => f.path)).toEqual(["plugins/demo/agents/a.md"])
      expect(demo).toMatchObject({ hasSkillsDir: true, hasAgentsDir: true, hasReadme: true, hasChangelog: false })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("loads only the named plugins, so a malformed manifest elsewhere does not abort the audit", () => {
    const root = tmp()
    try {
      write(root, "package.json", "{}")
      write(root, "plugins/good/package.json", JSON.stringify({ version: "0.1.0" }))
      write(root, "plugins/broken/package.json", "{ not json")

      expect(discoverPlugins(root)).toEqual(["broken", "good"])
      expect(loadRepo(root, ["good"]).plugins.map((p) => p.name)).toEqual(["good"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a flat plugin that also keeps common/ is still read as a flat OpenCode plugin", () => {
    const root = tmp()
    try {
      write(root, "package.json", "{}")
      write(root, "plugins/legacy/package.json", JSON.stringify({ version: "0.1.0", "opencode-plugins": { scope: "project" } }))
      write(root, "plugins/legacy/src/index.ts", 'id: "srobroek.legacy"')
      write(root, "plugins/legacy/common/skills/s/SKILL.md", "# s")

      expect(discoverPlugins(root)).toEqual(["legacy"])
      const [legacy] = loadRepo(root, ["legacy"]).plugins
      expect(legacy?.layout).toBe("flat")
      expect(legacy?.src.map((file) => file.path)).toEqual(["plugins/legacy/src/index.ts"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("reads the harness layout: the opencode bundle, plugin scope, and no other-harness plugins", () => {
    const root = tmp()
    try {
      write(root, "package.json", "{}")
      write(root, "release.config.mjs", "export default {}")
      write(root, "plugins/demo/package.json", JSON.stringify({ version: "1.2.0", "agent-plugins": { scope: "project" } }))
      write(root, "plugins/demo/README.md", "# demo")
      write(root, "plugins/demo/CHANGELOG.md", "# changes")
      write(root, "plugins/demo/opencode/package.json", "{}")
      write(root, "plugins/demo/opencode/src/index.ts", 'id: "srobroek.demo"')
      write(root, "plugins/demo/opencode/src/index.test.ts", "test")
      write(root, "plugins/demo/opencode/skills/s/SKILL.md", "# s")
      write(root, "plugins/demo/opencode/agents/a.md", "agent")
      write(root, "plugins/pi-only/package.json", "{}")
      write(root, "plugins/pi-only/pi-src/index.ts", "export {}")

      expect(discoverPlugins(root)).toEqual(["demo"])
      const repo = loadRepo(root)

      expect(repo.releaseTool).toBe("semantic-release")
      const [demo] = repo.plugins
      expect(demo).toMatchObject({ name: "demo", layout: "harness", tests: ["index.test.ts"], hasSkillsDir: true, hasAgentsDir: true })
      expect(demo?.src.map((f) => f.path)).toEqual(["plugins/demo/opencode/src/index.ts"])
      expect(demo?.skills.map((f) => f.path)).toEqual(["plugins/demo/opencode/skills/s/SKILL.md"])
      expect(demo?.agents.map((f) => f.path)).toEqual(["plugins/demo/opencode/agents/a.md"])
      expect(checkConsistency(repo)).toEqual([])
      expect(checkPractices(demo as PluginSnapshot)).toEqual([])
      expect(checkBumps(repo, new Map())).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("this repository's plugin-audit loads with its sources, tests and scope", () => {
    const root = join(import.meta.dir, "../../../..")
    const repo = loadRepo(root, ["plugin-audit"])
    const [audit] = repo.plugins
    expect(audit?.layout).toBe("harness")
    expect(audit?.src.length).toBeGreaterThan(0)
    expect(audit?.tests.length).toBeGreaterThan(0)
    expect(checkConsistency(repo)).toEqual([])
    expect(checkBumps(repo, new Map())).toEqual([])
  })
})
