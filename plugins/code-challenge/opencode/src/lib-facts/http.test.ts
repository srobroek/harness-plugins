import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DiskCache } from "./cache.ts"
import { Http, requestKey } from "./http.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(reply: () => Response = () => new Response(JSON.stringify({ n: 1 }), { status: 200 })) {
  const dir = mkdtempSync(join(tmpdir(), "lib-facts-http-"))
  dirs.push(dir)
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const release: Array<() => void> = []
  const fetchFn = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } })
      await new Promise<void>((resolve) => release.push(resolve))
      return reply()
    },
    { preconnect: () => {} },
  ) as typeof fetch
  const http = new Http({ fetch: fetchFn, cache: new DiskCache(dir, () => 0) })
  const settle = async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const go of release.splice(0)) go()
  }
  return { http, calls, settle }
}

describe("Http.get", () => {
  test("identical concurrent GETs make one fetch and every caller gets the reply", async () => {
    const { http, calls, settle } = setup()
    const pending = Array.from({ length: 6 }, () => http.get("https://registry.npmjs.org/demo"))
    await settle()
    const replies = await Promise.all(pending)
    expect(calls).toHaveLength(1)
    expect(replies.map((reply) => reply.body)).toEqual(Array.from({ length: 6 }, () => ({ n: 1 })))
  })

  test("a different URL or different headers is a different request", async () => {
    const { http, calls, settle } = setup()
    const pending = [
      http.get("https://api.github.com/a"),
      http.get("https://api.github.com/b"),
      http.get("https://api.github.com/a", { authorization: "Bearer one" }),
      http.get("https://api.github.com/a", { authorization: "Bearer two" }),
    ]
    await settle()
    await Promise.all(pending)
    expect(calls).toHaveLength(4)
  })

  test("a header that replaces a default and one that appends to it are different requests", async () => {
    const { http, calls, settle } = setup()
    const pending = [
      http.get("https://x.test/p", { accept: "text/plain" }),
      http.get("https://x.test/p", { Accept: "text/plain" }),
    ]
    await settle()
    await Promise.all(pending)
    expect(calls).toHaveLength(2)
  })

  test("each caller applies its own projection to the shared reply", async () => {
    const { http, calls, settle } = setup(() => new Response(JSON.stringify({ a: 1, b: 2 })))
    const only = (key: string) => ({ project: (reply: { body: unknown }) => (reply.body as Record<string, number>)[key], valid: () => true })
    const pending = [http.get("https://x.test/p", {}, only("a")), http.get("https://x.test/p", {}, only("b"))]
    await settle()
    expect((await Promise.all(pending)).map((reply) => reply.body)).toEqual([1, 2])
    expect(calls).toHaveLength(1)
  })

  test("a failure is shared by the concurrent callers and does not stay in flight", async () => {
    let fail = true
    const { http, calls, settle } = setup(() => (fail ? new Response("no", { status: 500 }) : new Response("{}")))
    const first = [http.get("https://x.test/p"), http.get("https://x.test/p")].map((request) => request.catch((error: Error) => error.message))
    await settle()
    expect(await Promise.all(first)).toEqual(["500 x.test", "500 x.test"])
    expect(calls).toHaveLength(1)
    fail = false
    const retry = http.get("https://x.test/p")
    await settle()
    expect((await retry).body).toEqual({})
    expect(calls).toHaveLength(2)
  })

  test("a request after the first has been answered is served from the cache", async () => {
    const { http, calls, settle } = setup()
    const first = http.get("https://x.test/p")
    await settle()
    await first
    expect((await http.get("https://x.test/p")).body).toEqual({ n: 1 })
    expect(calls).toHaveLength(1)
  })
})

describe("requestKey", () => {
  test("ignores header order and case", () => {
    expect(requestKey("u", { Authorization: "t", Accept: "a" })).toBe(requestKey("u", { accept: "a", authorization: "t" }))
    expect(requestKey("u", { authorization: "t" })).not.toBe(requestKey("u", { authorization: "s" }))
  })
  test("a name written in two cases is one combined header, as fetch sends it", () => {
    expect(requestKey("u", { accept: "a", Accept: "b" })).toBe(requestKey("u", { Accept: "a", accept: "b" }))
    expect(requestKey("u", { accept: "a", Accept: "b" })).not.toBe(requestKey("u", { accept: "b" }))
  })
})
