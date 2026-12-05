import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createFakeContext } from "@srobroek/opencode-lib/testing"
import plugin, { type DocsManifest, OFF_BY_DEFAULT, offByDefault, serversFrom, setupDocs } from "./index.ts"

// The manifest the other harnesses read, parsed from disk here and not through the adapter's own import.
const common: DocsManifest = JSON.parse(readFileSync(new URL("../../common/.mcp.json", import.meta.url), "utf8"))
const CONTEXT7_URL = common.mcpServers.context7?.url
const OPENAI_DOCS_URL = common.mcpServers.openaiDeveloperDocs?.url

test("the endpoints and the off-by-default servers are those of common/.mcp.json", () => {
  expect(CONTEXT7_URL).toStartWith("https://")
  expect(OPENAI_DOCS_URL).toStartWith("https://")
  expect(OFF_BY_DEFAULT).toEqual(["openaiDeveloperDocs"])
})

test("a changed manifest changes the servers: nothing is written a second time", () => {
  const changed: DocsManifest = {
    mcpServers: {
      context7: { url: "https://moved.example/mcp", optionalHeaders: { "X-KEY": "MOVED_KEY" } },
      openaiDeveloperDocs: { url: "https://docs.example/mcp", enabled: false },
      added: { url: "https://added.example/mcp" },
    },
  }
  expect(serversFrom(changed, { MOVED_KEY: "k", CONTEXT7_API_KEY: "ignored" })).toEqual({
    context7: { type: "http", url: "https://moved.example/mcp", headers: { "X-KEY": "k" } },
    openaiDeveloperDocs: { type: "http", url: "https://docs.example/mcp" },
    added: { type: "http", url: "https://added.example/mcp" },
  })
  expect(serversFrom(changed, {}).context7).toEqual({ type: "http", url: "https://moved.example/mcp" })
  expect(offByDefault(changed)).toEqual(["openaiDeveloperDocs"])
})

test("setupDocs registers the servers of the manifest it is given: a changed URL, a changed default and an added server", async () => {
  const changed: DocsManifest = {
    mcpServers: {
      context7: { url: "https://moved.example/mcp", optionalHeaders: { "X-KEY": "MOVED_KEY" } },
      openaiDeveloperDocs: { url: "https://docs.example/mcp" },
      added: { url: "https://added.example/mcp", enabled: false },
    },
  }
  const env = { MOVED_KEY: "k", CONTEXT7_API_KEY: "ignored" }
  const byDefault = createFakeContext()
  await setupDocs(byDefault.context, env, changed)
  expect([...byDefault.mcp.keys()]).toEqual(["context7", "openaiDeveloperDocs"])
  expect(byDefault.mcp.get("context7")).toMatchObject({ type: "remote", url: "https://moved.example/mcp", headers: { "X-KEY": "k" }, oauth: false, pool: true })
  expect(byDefault.mcp.get("openaiDeveloperDocs")).toMatchObject({ type: "remote", url: "https://docs.example/mcp", oauth: false, pool: true })
  const enabled = createFakeContext({ options: { mcpServers: { added: true } } })
  await setupDocs(enabled.context, {}, changed)
  expect([...enabled.mcp.keys()]).toEqual(["context7", "openaiDeveloperDocs", "added"])
  expect(enabled.mcp.get("added")).toMatchObject({ type: "remote", url: "https://added.example/mcp" })
  expect(enabled.mcp.get("context7")?.headers).toBeUndefined()
})

test("adds context7 in every project and disposes it", async () => {
  const fake = createFakeContext()
  const cleanup = await plugin.setup(fake.context)
  expect(fake.mcp.get("context7")).toMatchObject({ type: "remote", url: CONTEXT7_URL, oauth: false, pool: true, codemode: true })
  expect(fake.mcp.has("openaiDeveloperDocs")).toBe(false)
  await cleanup?.()
  expect(fake.mcp.size).toBe(0)
  expect(fake.active()).toBe(0)
})

test("sends the Context7 key only when it is set", async () => {
  const without = createFakeContext()
  await setupDocs(without.context, {})
  expect(without.mcp.get("context7")?.headers).toBeUndefined()
  const withKey = createFakeContext()
  await setupDocs(withKey.context, { CONTEXT7_API_KEY: "ctx7sk" })
  expect(withKey.mcp.get("context7")?.headers).toEqual({ CONTEXT7_API_KEY: "ctx7sk" })
})

test("mcpServers turns the OpenAI docs on and context7 off", async () => {
  const fake = createFakeContext({ options: { mcpServers: { openaiDeveloperDocs: true, context7: false } } })
  await setupDocs(fake.context, {})
  expect([...fake.mcp.keys()]).toEqual(["openaiDeveloperDocs"])
  expect(fake.mcp.get("openaiDeveloperDocs")).toMatchObject({ url: OPENAI_DOCS_URL })
})

test("a configured server wins and mcp off adds nothing", async () => {
  const mine = { type: "remote", url: "https://mine.example/mcp" }
  const configured = createFakeContext({ mcp: { context7: mine } })
  await setupDocs(configured.context, {})
  expect(configured.mcp.get("context7")).toEqual(mine)
  const off = createFakeContext({ options: { mcp: "off" } })
  await setupDocs(off.context, {})
  expect(off.mcp.size).toBe(0)
  expect(off.active()).toBe(0)
})
