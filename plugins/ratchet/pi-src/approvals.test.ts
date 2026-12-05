import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type ApprovalChannel, approvalKey, buildPilotPacket, canonicalJson, dialogKind, isApprovalCurrent, packetMarkdown, piDialogChannel, requestApproval, rpcPrompt } from "./approvals.ts"

const BASE = { sha: "b".repeat(40), worktree: { path: "/w/r1", identity: { root: "/w/r1", gitDir: "/g/r1", gitDirId: "1:2" } } }
const packet = { run: "r1", metrics: [{ name: "score", role: "target" }], stop: { plateau: 3 } }
const frozen = { files: { "bench.sh": "aaa" }, combined: "c1" }

describe("approval key", () => {
  test("identical packets hash equal whatever the key order", () => {
    const reordered = { stop: { plateau: 3 }, metrics: [{ role: "target", name: "score" }], run: "r1" }
    expect(canonicalJson(packet)).toBe(canonicalJson(reordered))
    expect(approvalKey(packet, frozen)).toBe(approvalKey(reordered, frozen))
  })
  test("any packet field change makes the approval stale", () => {
    const key = approvalKey(packet, frozen)
    expect(isApprovalCurrent(key, packet, frozen)).toBe(true)
    expect(isApprovalCurrent(key, { ...packet, stop: { plateau: 4 } }, frozen)).toBe(false)
    expect(isApprovalCurrent(null, packet, frozen)).toBe(false)
  })
  test("a frozen file change makes the approval stale", () => {
    const key = approvalKey(packet, frozen)
    expect(isApprovalCurrent(key, packet, { files: { "bench.sh": "bbb" }, combined: "c2" })).toBe(false)
  })
})

describe("dialog mode", () => {
  test("tui picks custom, rpc picks select, no UI picks none", () => {
    expect(dialogKind({ mode: "tui", hasUI: true })).toBe("custom")
    expect(dialogKind({ mode: "rpc", hasUI: true })).toBe("select")
    expect(dialogKind({ mode: "print", hasUI: false })).toBe("none")
    expect(dialogKind({ mode: "json", hasUI: false })).toBe("none")
  })
})

describe("requestApproval", () => {
  const channel = (answer: "approve" | "abort"): ApprovalChannel => ({
    name: "fake",
    ask: async () => (answer === "approve" ? { kind: "approve" } : { kind: "abort" }),
  })
  test("refuses without a UI when the approval is not current", async () => {
    const r = await requestApproval({ ctx: { mode: "print", hasUI: false }, packet, frozen, held: null, channels: [channel("approve")] })
    expect(r.status).toBe("no_ui")
  })
  test("continues without a UI when the approval is current", async () => {
    const stored = approvalKey(packet, frozen)
    const r = await requestApproval({ ctx: { mode: "print", hasUI: false }, packet, frozen, held: stored, channels: [] })
    expect(r.status).toBe("current")
  })
  test("asks the channel and returns its answer with the key", async () => {
    const r = await requestApproval({ ctx: { mode: "rpc", hasUI: true }, packet, frozen, held: null, channels: [channel("approve")] })
    expect(r).toEqual({ status: "approved", key: approvalKey(packet, frozen), channel: "fake" })
    const a = await requestApproval({ ctx: { mode: "rpc", hasUI: true }, packet, frozen, held: null, channels: [channel("abort")] })
    expect(a.status).toBe("abort")
  })
})

describe("piDialogChannel", () => {
  const req = { key: "k", packet: { run: "r1" }, markdown: "# setup" }
  test("rpc writes setup.md and asks with select", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-appr-"))
    try {
      const asked: string[][] = []
      const ctx = { mode: "rpc", hasUI: true, ui: { select: async (_t: string, o: string[]) => {
            asked.push(o)
            return "Approve"
          }, input: async () => "", custom: async () => undefined as never } }
      const answer = await piDialogChannel(ctx, join(dir, "setup.md")).ask(req)
      expect(answer).toEqual({ kind: "approve" })
      expect(readFileSync(join(dir, "setup.md"), "utf8")).toBe("# setup")
      expect(asked[0]).toContain("Abort")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test("the rpc confirm text carries the command, the frozen hashes and the digest, so the file is only an audit copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-appr-"))
    try {
      const hash = "ab".repeat(32)
      const pilot = buildPilotPacket({ run: "r1", command: "sh bench.sh --real", batch: false, timeoutMs: 5000, concurrency: 1, cases: ["a"], changePaths: ["src/**"], frozenPaths: ["bench.sh"] } as never, { "bench.sh": hash }, BASE)
      const key = approvalKey(pilot, { files: { "bench.sh": hash }, combined: "c" })
      const titles: string[] = []
      const ctx = { mode: "rpc", hasUI: true, ui: { select: async (t: string) => (titles.push(t), "Approve"), input: async () => "", custom: async () => undefined as never } }
      const file = join(dir, "pilot-setup.md")
      await piDialogChannel(ctx, file).ask({ key, packet: pilot, markdown: packetMarkdown(pilot, key) })
      const text = titles[0] as string
      expect(text).toContain("sh bench.sh --real")
      expect(text).toContain(key)
      expect(text).toContain(hash)
      // The text is built from the request, not read back from the file, so replacing the file changes nothing.
      expect(rpcPrompt({ key, packet: pilot, markdown: "x" }, file)).toContain(key)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test("the pilot packet shows the baseline and worktree identity and hashes them", () => {
    const config = { run: "r1", command: "sh b.sh", batch: false, timeoutMs: 5000, concurrency: 1, cases: ["a"], changePaths: ["src/**"], frozenPaths: [] } as never
    const frozen = { files: {}, combined: "c" }
    const a = buildPilotPacket(config, {}, BASE)
    const other = buildPilotPacket(config, {}, { ...BASE, sha: "c".repeat(40) })
    const md = packetMarkdown(a, "k")
    expect(md).toContain(BASE.sha)
    expect(md).toContain("/g/r1")
    expect(approvalKey(a, frozen)).not.toBe(approvalKey(other, frozen))
    const moved = buildPilotPacket(config, {}, { ...BASE, worktree: { ...BASE.worktree, identity: { ...BASE.worktree.identity, gitDirId: "9:9" } } })
    expect(approvalKey(a, frozen)).not.toBe(approvalKey(moved, frozen))
  })
  test("a dialog that is still open when the request is cancelled resolves as an abort, and a late answer is ignored", async () => {
    const ctl = new AbortController()
    const ctx = { mode: "rpc", hasUI: true, ui: { select: () => new Promise<string | undefined>(() => {}), input: async () => "", custom: async () => undefined as never } }
    const dir = mkdtempSync(join(tmpdir(), "ratchet-appr-"))
    try {
      const pending = piDialogChannel(ctx, join(dir, "s.md")).ask({ key: "k", packet, markdown: "md" }, ctl.signal)
      ctl.abort()
      expect(await pending).toEqual({ kind: "abort" })
      const late = { ...ctx, ui: { ...ctx.ui, select: async () => "Approve" } }
      expect(await piDialogChannel(late, join(dir, "s.md")).ask({ key: "k", packet, markdown: "md" }, ctl.signal)).toEqual({ kind: "abort" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test("rpc revise asks for feedback", async () => {
    const ctx = { mode: "rpc", hasUI: true, ui: { select: async () => "Revise (with feedback)", input: async () => "use medium", custom: async () => undefined as never } }
    const dir = mkdtempSync(join(tmpdir(), "ratchet-appr-"))
    try {
      expect(await piDialogChannel(ctx, join(dir, "s.md")).ask(req)).toEqual({ kind: "revise", feedback: "use medium" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test("tui uses the custom view and maps its result", async () => {
    let selected = false
    const markSelected = () => {
      selected = true
      return "Approve"
    }
    const ctx = { mode: "tui", hasUI: true, ui: { select: async () => markSelected(), input: async () => "", custom: async () => "abort" as never } }
    expect(await piDialogChannel(ctx, "/unused").ask(req)).toEqual({ kind: "abort" })
    expect(selected).toBe(false)
  })
  test("726b.2#5: an abort closes the tui view through its done callback", async () => {
    const ctl = new AbortController()
    let closed: string | undefined
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        select: async () => "Approve",
        input: async () => "",
        // The fake view stays open until its done callback is called, as pi's custom() does.
        custom: <T,>(factory: (tui: unknown, theme: unknown, keys: unknown, done: (r: T) => void) => unknown) =>
          new Promise<T>((resolve) => {
            factory(undefined, undefined, undefined, (r) => {
              closed = String(r)
              resolve(r)
            })
          }),
      },
    }
    const pending = piDialogChannel(ctx, "/unused").ask(req, ctl.signal)
    ctl.abort()
    expect(await pending).toEqual({ kind: "abort" })
    await Promise.resolve()
    expect(closed).toBe("abort")
  })
  test("726b.2#5: the feedback input after revise gets the abort signal", async () => {
    const ctl = new AbortController()
    let inputSignal: AbortSignal | undefined
    const ctx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        select: async () => "Revise (with feedback)",
        input: (_t: string, _p?: string, opts?: { signal?: AbortSignal }) => {
          inputSignal = opts?.signal
          return new Promise<string | undefined>((resolve) => opts?.signal?.addEventListener("abort", () => resolve(undefined)))
        },
        custom: async () => undefined as never,
      },
    }
    const dir = mkdtempSync(join(tmpdir(), "ratchet-appr-"))
    try {
      const pending = piDialogChannel(ctx, join(dir, "s.md")).ask(req, ctl.signal)
      await new Promise((r) => setTimeout(r, 5))
      expect(inputSignal).toBe(ctl.signal)
      ctl.abort()
      expect(await pending).toEqual({ kind: "abort" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
