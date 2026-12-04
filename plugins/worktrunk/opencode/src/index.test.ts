import { describe, expect, test } from "bun:test"
import { Worktree } from "@opencode/plugin"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import { createPlugin, operationError, readOptions } from "./index.ts"
import { STRATEGY_ID } from "./worktree.ts"

type Loose = Record<string, unknown>

/** The lib fake plus the worktree and skill domains this plugin uses. */
function fakeContext(options: Loose = {}, sessions: Loose[] = []) {
  const fake = createFakeContext({ options, sessions: sessions as never })
  const strategies: { id: string }[] = []
  const skills = new Map<string, Loose>()
  let live = 0
  const registration = (onDispose: () => void) => {
    live++
    let disposed = false
    return {
      dispose: async () => {
        if (disposed) return
        disposed = true
        live--
        onDispose()
      },
    }
  }
  const context = fake.context as unknown as Loose
  context.worktree = {
    transform: async (callback: (editor: { add: (definition: { id: string }) => void }) => void) => {
      const added: { id: string }[] = []
      callback({ add: (definition) => void added.push(definition) })
      strategies.push(...added)
      return registration(() => {
        for (const definition of added) strategies.splice(strategies.indexOf(definition), 1)
      })
    },
  }
  context.skill = {
    transform: async (callback: (editor: unknown) => void) => {
      const added: string[] = []
      callback({
        get: (id: string) => skills.get(id),
        add: (skill: Loose & { id: string }) => {
          skills.set(skill.id, skill)
          added.push(skill.id)
        },
      })
      return registration(() => {
        for (const id of added) skills.delete(id)
      })
    },
  }
  return { fake, strategies, skills, active: () => live + fake.active() }
}

const shell = (command: string, extra: Loose = {}) => ({
  tool: "shell",
  sessionID: "ses_1",
  input: { command, ...extra },
})

describe("pure helpers", () => {
  test("strategy is on unless explicitly disabled", () => {
    expect(readOptions(undefined).strategy).toBe(true)
    expect(readOptions({ strategy: true }).strategy).toBe(true)
    expect(readOptions({ strategy: false }).strategy).toBe(false)
  })
  test("operationError is a Worktree.OperationError with forceRequired only when set", () => {
    const dirty = operationError("dirty", true)
    expect(dirty).toBeInstanceOf(Worktree.OperationError)
    expect((dirty as Worktree.OperationError).forceRequired).toBe(true)
    expect((operationError("other") as Worktree.OperationError).forceRequired).toBeUndefined()
  })
})

describe("setup", () => {
  test("registers the strategy, the switch-timeout hook and the skills, and disposes all of them", async () => {
    const ctx = fakeContext()
    const cleanup = await createPlugin().setup(ctx.fake.context)
    expect(ctx.strategies.map((strategy) => strategy.id)).toEqual([STRATEGY_ID])
    expect(ctx.fake.hooks("tool")).toEqual(["execute.before"])
    expect([...ctx.skills.keys()]).toEqual(["worktrunk-preflight", "worktrunk-worktrees"])
    const skill = ctx.skills.get("worktrunk-preflight") as Loose
    expect(skill.path).toMatch(/skills\/worktrunk-preflight\/SKILL\.md$/)
    expect(skill.content).toContain("preflight.py")
    await (cleanup as () => Promise<void>)()
    expect(ctx.active()).toBe(0)
    expect(ctx.strategies).toHaveLength(0)
    expect(ctx.skills.size).toBe(0)
  })

  test("strategy: false skips the worktree strategy only", async () => {
    const ctx = fakeContext({ strategy: false })
    const cleanup = await createPlugin().setup(ctx.fake.context)
    expect(ctx.strategies).toHaveLength(0)
    expect(ctx.fake.hooks("tool")).toEqual(["execute.before"])
    await (cleanup as () => Promise<void>)()
    expect(ctx.active()).toBe(0)
  })

  test("gives a wt switch call the long timeout", async () => {
    const ctx = fakeContext({ strategy: false })
    await createPlugin().setup(ctx.fake.context)
    const event = await ctx.fake.fire.tool("execute.before", shell("wt switch -y --create --no-cd feat"))
    expect((event.input as Loose).timeout).toBe(600_000)
  })

  test("keeps a skill the host already has", async () => {
    const ctx = fakeContext()
    ctx.skills.set("worktrunk-worktrees", { id: "worktrunk-worktrees", content: "user override" })
    await createPlugin().setup(ctx.fake.context)
    expect(ctx.skills.get("worktrunk-worktrees")?.content).toBe("user override")
  })

  test("refuses no merge: flagged, unflagged and from any directory", async () => {
    const ctx = fakeContext()
    await createPlugin().setup(ctx.fake.context)
    for (const command of ["wt merge develop", "wt merge develop --no-squash --no-ff", "wt merge main", "git merge feature"]) {
      const event = await ctx.fake.fire.tool("execute.before", shell(command, { workdir: "pkg" }))
      expect((event.input as Loose).command).toBe(command)
    }
  })

  test("a failing registration disposes the earlier ones", async () => {
    const ctx = fakeContext()
    const failing = createPlugin({ skillsDirectory: "/nonexistent" })
    await expect(failing.setup(ctx.fake.context)).rejects.toThrow()
    expect(ctx.active()).toBe(0)
  })
})
