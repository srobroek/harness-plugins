import { expect, test } from "bun:test"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import { SLICE_TOOL, type SliceDeps } from "../../shared/slice.ts"
import { setupBeads } from "./index.ts"
import { registerSliceTool } from "./slice-tool.ts"

type Execute = (input: unknown, context: unknown) => Promise<{ content: string; metadata: Record<string, unknown> }>

const context = { sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1", signal: new AbortController().signal }
const quietEnv = { PATH: process.env.PATH, HOME: process.env.HOME } as NodeJS.ProcessEnv

const LIST = [
  { id: "e", issue_type: "epic", status: "open", labels: ["rc.1", "release:1.0.0"] },
  { id: "k", issue_type: "task", status: "open", labels: ["release:backlog"], parent: "e" },
  { id: "c1", issue_type: "task", status: "open", labels: ["release:1.0.0"], metadata: { release_cut: "rc.1" }, dependencies: [{ issue_id: "c1", depends_on_id: "e", type: "blocks" }] },
]

test("beads_slice asks the host's permission for a move, then writes in the session's directory", async () => {
  const fake = createFakeContext({ directory: "/repo", sessions: [{ id: "ses_1", location: { directory: "/repo" } }] })
  const calls: string[][] = []
  const seen: Array<[string, string | undefined]> = []
  const depsFor = (cwd: string, env: NodeJS.ProcessEnv, authorize: SliceDeps["authorize"]): SliceDeps => {
    seen.push([cwd, env.BD_ACTOR])
    return {
      bd: async (args) => {
        calls.push(args)
        if (args[0] === "config") return { output: JSON.stringify({ key: args[2], value: args[2] === "release.model" ? "rc" : "1.0.0" }) }
        if (args[0] === "list") return { output: JSON.stringify(LIST) }
        return { output: "" }
      },
      git: async () => ({ output: "" }),
      ...(authorize === undefined ? {} : { authorize }),
    }
  }
  const registration = await registerSliceTool(fake.context, async () => ({ BD_ACTOR: "opencode/test" }), depsFor)
  const execute = fake.tools.get(SLICE_TOOL)?.execute as Execute
  const result = await execute({ action: "move", id: "k", to: "rc.1" }, context)
  expect(result.metadata).toMatchObject({ ok: true, action: "move" })
  expect(seen).toEqual([["/repo", "opencode/test"]])
  expect(fake.asserts.at(-1)).toMatchObject({ action: SLICE_TOOL, resources: ["k", "c1"], metadata: { action: "move" } })
  expect(calls.filter((call) => call[0] === "label" || call[0] === "dep")).toEqual([
    ["label", "remove", "k", "release:backlog"],
    ["label", "add", "k", "rc.1,release:1.0.0"],
    ["dep", "add", "c1", "k"],
  ])
  await registration.dispose()
  expect(fake.tools.has(SLICE_TOOL)).toBe(false)
})

test("beads_slice is registered by the plugin and goes on cleanup", async () => {
  const fake = createFakeContext({ directory: "/repo", sessions: [] })
  const cleanup = await setupBeads(fake.context, { env: quietEnv, pinFor: () => "/ledger/.beads" })
  const execute = fake.tools.get(SLICE_TOOL)?.execute as Execute
  await expect(execute({ action: "check" }, context)).rejects.toThrow(`${SLICE_TOOL}: cannot read session ses_1`)
  await cleanup()
  expect(fake.tools.has(SLICE_TOOL)).toBe(false)
})
