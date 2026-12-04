import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import { createPlugin, SKILL_PATH } from "./index.ts"

const HOME = homedir()
const ZSHRC = join(HOME, ".zshrc")

describe("plugin", () => {
  test("registers the skill and no hook, and refuses no write to a managed file", async () => {
    const fake = createFakeContext({ directory: HOME })
    const cleanup = await createPlugin().setup(fake.context)
    expect(fake.hooks("tool")).toEqual([])
    expect(fake.skills.get("chezmoi-editor")).toMatchObject({ path: SKILL_PATH })
    expect(String(fake.skills.get("chezmoi-editor")?.content)).not.toMatch(/skill:\/\/|ast_edit|\bbash\b/)
    for (const [tool, input] of [
      ["write", { path: ZSHRC, content: "x" }],
      ["edit", { path: ZSHRC }],
      ["shell", { command: "tee .zshrc" }],
      ["bash", { command: `printf x > ${ZSHRC}` }],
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
