import { describe, expect, test } from "bun:test"
import { ApprovalAuthority, sameConfig } from "./authority.ts"

const snap = (over: Record<string, unknown> = {}) =>
  ({
    scope: "run" as const,
    config: { run: "r1", command: "sh bench.sh", cases: ["a"] } as never,
    frozen: { files: { "bench.sh": "h1" }, combined: "c" },
    split: null,
    budgets: { wall_s: 0.5 },
    baselineSha: "b1",
    worktree: { path: "/w", identity: { root: "/w", gitDir: "/w/.git", gitDirId: "1:1" } },
    packetKey: "k1",
    ...over,
  }) as Parameters<ApprovalAuthority["record"]>[1]

describe("ApprovalAuthority", () => {
  test("verifies what it recorded, per run and scope", () => {
    const a = new ApprovalAuthority()
    expect(a.verify("r1", "run")).toBeUndefined()
    a.record("r1", snap())
    expect(a.verify("r1", "run")?.packetKey).toBe("k1")
    expect(a.verify("r1", "pilot")).toBeUndefined()
    expect(a.verify("r2", "run")).toBeUndefined()
  })
  test("a second instance, as after a reload, holds nothing: the key is per process", () => {
    const a = new ApprovalAuthority()
    a.record("r1", snap())
    expect(new ApprovalAuthority().verify("r1", "run")).toBeUndefined()
  })
  test("the held snapshot is a frozen copy: the caller cannot change what was approved", () => {
    const a = new ApprovalAuthority()
    const s = snap()
    a.record("r1", s)
    ;(s.config as { command: string }).command = "evil"
    const held = a.verify("r1", "run")
    expect((held?.config as unknown as { command: string } | undefined)?.command).toBe("sh bench.sh")
    expect(() => {
      ;(held?.config as { command: string }).command = "evil"
    }).toThrow()
  })
  test("revoke removes the approval", () => {
    const a = new ApprovalAuthority()
    a.record("r1", snap())
    a.revoke("r1")
    expect(a.verify("r1", "run")).toBeUndefined()
  })
  test("sameConfig ignores key order and nothing else", () => {
    expect(sameConfig({ b: 1, a: 2 } as never, { a: 2, b: 1 })).toBe(true)
    expect(sameConfig({ a: 2 } as never, { a: 3 })).toBe(false)
  })
})
