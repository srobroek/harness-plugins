import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import { createPlugin, SKILL_PATH } from "./index.ts"

/** A home directory whose `.zshrc` a fake `chezmoi` on PATH reports as managed, whatever this machine runs. */
function managedHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "chezmoi-plugin-")))
  const bin = join(home, "bin")
  mkdirSync(bin)
  const zshrc = join(home, ".zshrc")
  writeFileSync(zshrc, "old\n")
  writeExecutable(join(bin, "chezmoi"), `#!/bin/sh\ncase "$1" in\n  managed) echo '${zshrc}' ;;\n  source-path) echo '${home}/src/dot_zshrc' ;;\nesac\n`)
  return { home, bin, zshrc }
}

describe("plugin", () => {
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH }
  let fixture: ReturnType<typeof managedHome>
  beforeEach(() => {
    fixture = managedHome()
    process.env.HOME = fixture.home
    process.env.PATH = `${fixture.bin}:${saved.PATH}`
  })
  afterEach(() => {
    process.env.HOME = saved.HOME
    process.env.PATH = saved.PATH
    rmSync(fixture.home, { recursive: true, force: true })
  })

  test("registers the skill and refuses no write to a chezmoi-managed file", async () => {
    const fake = createFakeContext({ directory: fixture.home })
    const cleanup = await createPlugin().setup(fake.context)
    expect(fake.skills.get("chezmoi-editor")).toMatchObject({ path: SKILL_PATH })
    expect(String(fake.skills.get("chezmoi-editor")?.content)).not.toMatch(/skill:\/\/|ast_edit|\bbash\b/)
    for (const [tool, input] of [
      ["write", { path: fixture.zshrc, content: "x" }],
      ["edit", { path: fixture.zshrc }],
      ["shell", { command: "tee .zshrc" }],
      ["bash", { command: `printf x > ${fixture.zshrc}` }],
    ] as const) {
      await fake.fire.tool("execute.before", { tool, sessionID: "ses_1", input })
    }
    await cleanup?.()
    expect(fake.active()).toBe(0)
  })
})

describe("bundle", () => {
  test("the built entry resolves the shipped SKILL.md from the package root", async () => {
    const built = (await import(join(import.meta.dir, "..", "index.js"))) as { SKILL_PATH: string }
    expect(built.SKILL_PATH).toBe(join(import.meta.dir, "..", "skills", "chezmoi-editor", "SKILL.md"))
    expect(existsSync(built.SKILL_PATH)).toBe(true)
  })
})
