import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type ApprovalChannel, approvalKey, canonicalJson, dialogKind, isApprovalCurrent, piDialogChannel, requestApproval } from "./approvals.ts"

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
    const r = await requestApproval({ ctx: { mode: "print", hasUI: false }, packet, frozen, stored: null, channels: [channel("approve")] })
    expect(r.status).toBe("no_ui")
  })
  test("continues without a UI when the approval is current", async () => {
    const stored = approvalKey(packet, frozen)
    const r = await requestApproval({ ctx: { mode: "print", hasUI: false }, packet, frozen, stored, channels: [] })
    expect(r.status).toBe("current")
  })
  test("asks the channel and returns its answer with the key", async () => {
    const r = await requestApproval({ ctx: { mode: "rpc", hasUI: true }, packet, frozen, stored: null, channels: [channel("approve")] })
    expect(r).toEqual({ status: "approved", key: approvalKey(packet, frozen) })
    const a = await requestApproval({ ctx: { mode: "rpc", hasUI: true }, packet, frozen, stored: null, channels: [channel("abort")] })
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
})
