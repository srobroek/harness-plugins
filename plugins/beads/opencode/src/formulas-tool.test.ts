import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import { FORMULAS_TOOL } from "./formulas.ts"
import { setupBeads } from "./index.ts"

type Execute = (input: unknown, context: unknown) => Promise<{ content: string; metadata: Record<string, unknown> }>

const dir = realpathSync(mkdtempSync(join(tmpdir(), "beads-formulas-tool-")))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const context = { sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1", signal: new AbortController().signal }
const quietEnv = { PATH: process.env.PATH, HOME: process.env.HOME } as NodeJS.ProcessEnv

test("beads_formulas installs into the pinned store's workspace after the host's permission, and goes on cleanup", async () => {
  const repo = join(dir, "repo")
  const ledger = join(dir, "ledger")
  mkdirSync(repo)
  mkdirSync(join(ledger, ".beads"), { recursive: true })
  const fake = createFakeContext({ directory: repo, sessions: [{ id: "ses_1", location: { directory: repo } }] })
  const cleanup = await setupBeads(fake.context, { env: quietEnv, pinFor: () => join(ledger, ".beads") })
  const install = fake.tools.get(FORMULAS_TOOL)?.execute as Execute
  const result = await install({}, context)
  expect(result.metadata).toMatchObject({ ok: true, copied: ["beads-feature"] })
  expect(fake.asserts.at(-1)).toMatchObject({ action: FORMULAS_TOOL, resources: [ledger] })
  expect(existsSync(join(ledger, ".beads", "formulas", "beads-feature.formula.toml"))).toBe(true)
  await cleanup()
  expect(fake.tools.has(FORMULAS_TOOL)).toBe(false)
})

test("beads_formulas refuses a session it cannot place", async () => {
  const fake = createFakeContext({ directory: dir, sessions: [] })
  const cleanup = await setupBeads(fake.context, { env: quietEnv, pinFor: () => join(dir, ".beads") })
  const install = fake.tools.get(FORMULAS_TOOL)?.execute as Execute
  await expect(install({}, context)).rejects.toThrow(`${FORMULAS_TOOL}: cannot read session ses_1`)
  await cleanup()
})
