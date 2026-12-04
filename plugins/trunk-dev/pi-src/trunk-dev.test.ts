import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent"
import { piAgentDir, withPiAgentDir } from "@srobroek/opencode-lib/testing"
import type { MergeRequest } from "../shared/flag-cleanup.ts"
import { SKIP_CI_ADVISORY } from "../shared/skip-ci.ts"
import { createExtension, type Overrides } from "./trunk-dev.ts"

let root = ""
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "trunk-dev-pi-")))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

type Handler = (event: unknown, ctx: ExtensionContext) => unknown

/** Load the extension into a fake pi; returns its handlers, run in `cwd`. */
function load(overrides: Overrides = {}, cwd = "/repo") {
  const handlers = new Map<string, Handler>()
  const pi = { on: (name: string, handler: Handler) => handlers.set(name, handler) } as unknown as ExtensionAPI
  createExtension({ settingsPath: join(root, "missing", "settings.json"), ...overrides })(pi)
  expect([...handlers.keys()].sort()).toEqual(["tool_result"])
  const ctx = { cwd } as ExtensionContext
  return {
    result: (event: ToolResultEvent) => handlers.get("tool_result")?.(event, ctx),
  }
}

/** A fresh agent directory under `root` whose `settings.json` holds `settings`. */
const agentDir = (settings: unknown) => piAgentDir(root, settings)

function bashResult(command: string, isError = false, structuredContent?: ToolResultEvent["structuredContent"]): ToolResultEvent {
  return {
    type: "tool_result",
    toolCallId: "c1",
    toolName: "bash",
    input: { command },
    content: [{ type: "text", text: "ok" }],
    details: undefined,
    isError,
    ...(structuredContent === undefined ? {} : { structuredContent }),
  }
}

describe("trunk-dev pi tool_call", () => {
  test("a commit, push or merge is never refused: no tool_call handler would block it", () => {
    const handlers = new Map<string, Handler>()
    const pi = { on: (name: string, handler: Handler) => handlers.set(name, handler) } as unknown as ExtensionAPI
    createExtension({ settingsPath: join(root, "missing", "settings.json") })(pi)
    const ctx = { cwd: "/repo" } as ExtensionContext
    const commands = ["git commit -m 'add feature'", "git push origin main", "git merge topic", "gh pr merge 3 --merge"]
    for (const command of commands) {
      const event = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command } }
      expect(handlers.get("tool_call")?.(event, ctx)).toBeUndefined()
    }
    expect(handlers.has("tool_call")).toBe(false)
  })
})

describe("trunk-dev pi tool_result advisories", () => {
  const advise = (command: string) => (command.includes("gh pr create") ? ["trunk-dev: advice"] : [])

  test("appends skip-CI before MR/PR advice in one text block and keeps structured content", async () => {
    const { result } = load({ advise })
    const command = "gh pr create --title 'feat: x [skip ci]'"
    const structured = { output: "ok", exit_code: 0 }
    expect(await result(bashResult(command, false, structured))).toEqual({
      content: [
        { type: "text", text: "ok" },
        { type: "text", text: `${SKIP_CI_ADVISORY}\ntrunk-dev: advice` },
      ],
      structuredContent: structured,
    })
  })

  test("a failed call, a quiet command and a non-bash tool get nothing", async () => {
    const { result } = load({ advise })
    expect(await result(bashResult("gh pr create --title 'feat: x [skip ci]'", true))).toBeUndefined()
    expect(await result(bashResult("git status"))).toBeUndefined()
    const read: ToolResultEvent = { ...bashResult("git commit -m '[skip ci]'"), toolName: "read", details: undefined }
    expect(await result(read)).toBeUndefined()
  })

  test("a successful shell merge gets the flag-cleanup follow-up; a failing follow-up is silent", async () => {
    const merges: MergeRequest[][] = []
    const { result } = load({
      advise: () => [],
      followUp: async (found) => {
        merges.push([...found])
        return "trunk-dev: created cleanup bead c-1"
      },
    })
    expect(await result(bashResult("gh pr merge 7 --merge"))).toEqual({
      content: [
        { type: "text", text: "ok" },
        { type: "text", text: "trunk-dev: created cleanup bead c-1" },
      ],
    })
    expect(merges).toEqual([[{ forge: "gh", number: "7", cwd: "/repo" }]])
    expect(await result(bashResult("gh pr merge 7", true))).toBeUndefined()
    expect(merges).toHaveLength(1)

    const failing = load({ advise: () => [], followUp: () => Promise.reject(new Error("bd missing")) })
    expect(await failing.result(bashResult("gh pr merge 7"))).toBeUndefined()
  })
})

describe("trunk-dev pi settings", () => {
  const skipCommit = (wrapper: string) => bashResult(`${wrapper} commit -m 'fix: x [skip ci]'`)
  const advised = {
    content: [
      { type: "text", text: "ok" },
      { type: "text", text: SKIP_CI_ADVISORY },
    ],
  }

  test("gitWrappers under the trunk-dev key makes the advisories read a listed wrapper as git", async () => {
    expect(await load({ advise: () => [] }).result(skipCommit("dgit"))).toBeUndefined()
    const settingsPath = join(agentDir({ defaultModel: "m", "trunk-dev": { gitWrappers: ["git", "dgit"] } }), "settings.json")
    expect(await load({ advise: () => [], settingsPath }).result(skipCommit("dgit"))).toEqual(advised)
  })

  test("reads <agentDir>/settings.json alone: a stale trunk-dev.json and a project's .pi/settings.json are ignored", async () => {
    const dir = agentDir({ "trunk-dev": { gitWrappers: ["git", "dgit"] } })
    writeFileSync(join(dir, "trunk-dev.json"), JSON.stringify({ gitWrappers: ["git", "hgit"] }))
    const project = join(root, "project")
    mkdirSync(join(project, ".pi"), { recursive: true })
    writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ "trunk-dev": { gitWrappers: ["git", "xgit"] } }))
    const loaded = withPiAgentDir(dir, () => load({ advise: () => [], settingsPath: undefined }, project))
    expect(await loaded.result(skipCommit("dgit"))).toEqual(advised)
    expect(await loaded.result(skipCommit("hgit"))).toBeUndefined()
    expect(await loaded.result(skipCommit("xgit"))).toBeUndefined()
  })

  test("a trunk-dev key that is not an object warns at session start", () => {
    const settingsPath = join(agentDir({ "trunk-dev": ["git", "dgit"] }), "settings.json")
    const handlers = new Map<string, Handler>()
    const pi = { on: (name: string, handler: Handler) => handlers.set(name, handler) } as unknown as ExtensionAPI
    createExtension({ settingsPath })(pi)
    const notify: string[] = []
    const ctx = { hasUI: true, ui: { notify: (text: string) => notify.push(text) } } as unknown as ExtensionContext
    handlers.get("session_start")?.({}, ctx)
    expect(notify).toEqual([`trunk-dev: the "trunk-dev" key in ${settingsPath} is not an object; only \`git\` is read as git.`])
  })
})
