/**
 * The built package, driven through its approval path. A real `pi --mode rpc` process cannot call a tool
 * without a model (see `ratchet-rpc.test.ts`), so this loads the packaged extension bundle and runs the
 * packaged worker (`pi/measure.js`) behind a fake host that offers what pi's RPC mode offers: a `select`
 * dialog and no custom view. It covers the confirm text, the worker and the recovery after a reload.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

setDefaultTimeout(120_000)

const root = resolve(import.meta.dir, "..")
const bundlePath = join(root, "plugins", "ratchet", "pi", "extensions", "ratchet.js")
const worker = join(root, "plugins", "ratchet", "pi", "measure.js")

type Result = { content: { text: string }[]; isError?: boolean; details?: { worktree?: string } }
type Entry = { type: string; customType?: string; data?: unknown; details?: unknown }

let tmp: string
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "ratchet-pkg-"))
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

describe("installed package", () => {
  test("the rpc confirm text holds the command and the digest, the packaged worker measures, and a reload needs a new approval", async () => {
    expect(existsSync(worker)).toBe(true)
    const bundle = (await import(bundlePath)) as { createRatchet: (pi: unknown, deps?: Record<string, unknown>) => void }
    const repo = join(tmp, "repo")
    cpSync(join(root, "examples", "ratchet-toy"), repo, { recursive: true })
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim()
    git("init", "-q", "-b", "main")
    git("config", "user.email", "t@t")
    git("config", "user.name", "t")
    git("add", "-A")
    git("commit", "-q", "-m", "toy")

    const titles: string[] = []
    const entries: Entry[] = []
    const host = () => {
      const tools = new Map<string, { execute: (...a: unknown[]) => Promise<Result> }>()
      const handlers = new Map<string, ((e: unknown, c: unknown) => Promise<unknown>)[]>()
      const sent: string[] = []
      let command: ((args: string, c: unknown) => Promise<void>) | undefined
      const pi = {
        registerTool: (t: { name: string }) => void tools.set(t.name, t as never),
        registerCommand: (_n: string, o: { handler: (args: string, c: unknown) => Promise<void> }) => {
          command = o.handler
        },
        on: (n: string, h: never) => void handlers.set(n, [...(handlers.get(n) ?? []), h]),
        sendMessage: (m: { content: string; customType?: string; details?: unknown }) => {
          sent.push(m.content)
          entries.push({ type: "custom_message", customType: m.customType, details: m.details })
        },
        sendUserMessage: () => {},
        appendEntry: (customType: string, data: unknown) => void entries.push({ type: "custom", customType, data }),
        setActiveTools: () => {},
        getActiveTools: () => [] as string[],
      }
      const ctx = {
        cwd: repo,
        mode: "rpc",
        hasUI: true,
        isIdle: () => true,
        ui: { notify() {}, setWidget() {}, select: async (t: string) => (titles.push(t), "Approve"), input: async () => "", custom: async () => undefined },
        sessionManager: { getEntries: () => entries, getBranch: () => entries },
      }
      // The packaged default launcher starts pi/measure.js with node. The Inbox is switched off: this test must never contact a real one.
      bundle.createRatchet(pi, { useWt: false, worktreeRoot: join(tmp, "wts"), pollMs: 100, inbox: undefined })
      const call = async (name: string, params: Record<string, unknown> = {}): Promise<Result> => {
        const t = tools.get(name)
        if (!t) throw new Error(`${name} is not registered`)
        return t.execute("id", params, undefined, undefined, ctx)
      }
      return { call, sent, handlers, ctx, command: () => command as NonNullable<typeof command> }
    }
    const until = async (f: () => boolean) => {
      const stop = Date.now() + 60_000
      while (!f() && Date.now() < stop) await new Promise((r) => setTimeout(r, 50))
      expect(f()).toBe(true)
    }

    const first = host()
    await first.command()("lower the work", first.ctx)
    const init = await first.call("ratchet_init", {
      run: "pkg",
      goal: "lower work_units",
      command: "node bench.mjs",
      change_paths: ["src/**"],
      frozen_paths: ["bench.mjs"],
      metrics: [
        { name: "work_units", role: "target", direction: "lower" },
        { name: "wall_s", role: "guard", budget: 5 },
      ],
      rigor: "medium",
    })
    expect(init.isError).toBeUndefined()
    expect((await first.call("ratchet_pilot")).isError).toBeUndefined()
    expect((await first.call("ratchet_approve")).isError).toBeUndefined()

    // Both confirms carry the command and a 64-hex digest in the text itself, not only a file path.
    expect(titles).toHaveLength(2)
    for (const t of titles) {
      expect(t).toContain("node bench.mjs")
      expect(t).toMatch(/Approval digest: [0-9a-f]{64}/)
      expect(t).toContain("bench.mjs sha256")
    }
    expect(titles[1]).toContain("work_units")

    await until(() => first.sent.some((m) => m.includes("Baseline measured")))

    // A reload: a new extension instance holds no approval, so the run asks again.
    const second = host()
    for (const h of second.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "reload" }, second.ctx)
    expect(second.sent.some((m) => m.includes("approve again"))).toBe(true)
    const again = await second.call("ratchet_approve")
    expect(again.isError).toBeUndefined()
    expect(again.content[0]?.text).toContain("restored")
  })
})
