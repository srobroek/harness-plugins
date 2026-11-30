import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import type { LandingReceipt } from "./landing-receipt.ts"
import {
  createPassListing,
  createWarnBatch,
  nudgeText,
  type PendingFacts,
  pendingCleanupAction,
  pendingReceipts,
  selectWindow,
  shellStartDirectory,
  startedShellID,
} from "./pending-cleanup.ts"

const receipt = (over: Record<string, unknown> = {}) =>
  ({
    receiptId: "r1",
    supersedes: null,
    outcome: "landed",
    pr: { number: 17, mergeCommitOid: "m".repeat(40) },
    beads: { ids: ["delivery-17"], ledgerActive: true },
    worktree: { path: "/wt/a", removed: false },
    ...over,
  }) as unknown as LandingReceipt

const facts = (over: Partial<PendingFacts> = {}): PendingFacts => ({
  worktreeGone: false,
  done: false,
  hold: undefined,
  beads: "closed",
  recentlyTried: false,
  landingSession: true,
  idle: true,
  nudged: false,
  denied: false,
  ...over,
})

describe("pendingCleanupAction", () => {
  const rows: Array<[string, Partial<PendingFacts>, string]> = [
    ["beads open, landing session idle", { beads: "open" }, "nudge"],
    ["beads open, nudge already sent", { beads: "open", nudged: true }, "skip"],
    ["beads open, another session", { beads: "open", landingSession: false }, "skip"],
    ["beads open, turn ended but not idle", { beads: "open", idle: false }, "skip"],
    ["beads closed", { beads: "closed" }, "retry"],
    ["ledger state unknown", { beads: "unknown" }, "retry"],
    ["a hold is active", { hold: "lane x still active" }, "hold"],
    ["a hold wins over open beads", { hold: "busy", beads: "open" }, "hold"],
    ["already done", { done: true }, "skip"],
    ["the inline cleanup was denied", { denied: true }, "skip"],
    ["denied, even with the beads closed", { denied: true, beads: "closed" }, "skip"],
    ["denied, even with open beads", { denied: true, beads: "open" }, "skip"],
    ["tried a moment ago", { recentlyTried: true }, "skip"],
    ["the worktree is already gone", { worktreeGone: true }, "done"],
  ]
  for (const [name, over, action] of rows) {
    test(name, () => {
      expect(pendingCleanupAction(receipt(), facts(over)).action).toBe(action as never)
    })
  }

  test("a receipt without a worktree has nothing to retry", () => {
    expect(pendingCleanupAction(receipt({ worktree: { path: null, removed: false } }), facts()).action).toBe("skip")
  })
})

test("pending receipts exclude cleaned, superseded and worktree-less ones", () => {
  const list = [
    receipt({ receiptId: "c2", supersedes: "r1", outcome: "cleaned", worktree: { path: "/wt/a", removed: true } }),
    receipt({ receiptId: "r1" }),
    receipt({ receiptId: "r3", worktree: { path: null, removed: false } }),
    receipt({ receiptId: "r4", worktree: { path: "/wt/b", removed: false } }),
  ]
  expect(pendingReceipts(list).map((entry) => entry.receiptId)).toEqual(["r4"])
})

test("the nudge names the beads and their close-out commands", () => {
  const text = nudgeText(receipt(), "/r/r1.json")
  expect(text).toContain("Landed PR #17: close beads delivery-17 (commands: bd update delivery-17")
  expect(text).toContain("bd close delivery-17")
  expect(text).toContain("so its worktree can be cleaned up.")
})

describe("selectWindow", () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ receiptId: `r${index + 1}` }))

  test("25 receipts, 20 of them denied or owned: the 25th is still attempted", () => {
    const all = ids(25)
    const parked = new Set(all.slice(0, 20).map((entry) => entry.receiptId))
    const picked = selectWindow(all, { skip: (entry) => parked.has(entry.receiptId), lastAttempt: () => undefined, limit: 20 })
    expect(picked.map((entry) => entry.receiptId)).toEqual(["r21", "r22", "r23", "r24", "r25"])
  })

  test("the window rotates: what was looked at last time goes to the back", () => {
    const all = ids(5)
    const seen = new Map<string, number>()
    const first = selectWindow(all, { skip: () => false, lastAttempt: (entry) => seen.get(entry.receiptId), limit: 2 })
    expect(first.map((entry) => entry.receiptId)).toEqual(["r1", "r2"])
    for (const entry of first) seen.set(entry.receiptId, 1)
    const second = selectWindow(all, { skip: () => false, lastAttempt: (entry) => seen.get(entry.receiptId), limit: 2 })
    expect(second.map((entry) => entry.receiptId)).toEqual(["r3", "r4"])
    for (const entry of second) seen.set(entry.receiptId, 2)
    const third = selectWindow(all, { skip: () => false, lastAttempt: (entry) => seen.get(entry.receiptId), limit: 2 })
    expect(third.map((entry) => entry.receiptId)).toEqual(["r5", "r1"])
  })
})

describe("createWarnBatch", () => {
  const make = (cap = 8) => {
    const seen: string[] = []
    let clock = 0
    const batch = createWarnBatch({ emit: (message: string) => seen.push(message), now: () => clock, cooldownMs: 1000, cap })
    return { seen, batch, advance: (ms: number) => (clock += ms) }
  }
  const keys = (count: number) => Array.from({ length: count }, (_, index) => `k${index}`)
  const pass = (m: ReturnType<typeof make>, names: string[]) => {
    for (const name of names) m.batch.note(name, name, {})
    m.batch.flush()
  }

  test("265 stable keys: each warns within ceil(265/8) passes and none twice within its cooldown", () => {
    const m = make()
    const names = keys(265)
    const passes = Math.ceil(265 / 8)
    for (let index = 0; index < passes; index++) pass(m, names)
    const warned = m.seen.filter((line) => !line.includes("suppressed"))
    expect(new Set(warned).size).toBe(265)
    for (let index = 0; index < 50; index++) pass(m, names)
    expect(m.seen.filter((line) => !line.includes("suppressed"))).toHaveLength(265)
  })

  test("the cap is for the whole pass, however many repositories note into it", () => {
    const m = make(8)
    for (const name of keys(5)) m.batch.note(`a:${name}`, name, {})
    for (const name of keys(5)) m.batch.note(`b:${name}`, name, {})
    m.batch.flush()
    expect(m.seen.filter((line) => !line.includes("suppressed"))).toHaveLength(8)
  })

  test("a summary line counts what the pass suppressed", () => {
    const m = make(8)
    pass(m, keys(11))
    expect(m.seen).toHaveLength(9)
    expect(m.seen[8]).toBe("3 more cleanup warnings suppressed")
  })

  test("a key a pass does not visit keeps its cooldown", () => {
    const m = make()
    pass(m, ["a"])
    pass(m, [])
    pass(m, ["a"])
    expect(m.seen).toEqual(["a"])
  })

  test("rotating windows: every persistent key warns soon, and at most once per cooldown", () => {
    const m = make()
    const names = keys(40)
    // Each pass sees one 20-key window, alternating, as selectWindow does.
    for (let index = 0; index < 200; index++) pass(m, index % 2 === 0 ? names.slice(0, 20) : names.slice(20))
    const warned = m.seen.filter((line) => !line.includes("suppressed"))
    expect(new Set(warned).size).toBe(40)
    expect(warned).toHaveLength(40)
  })

  test("a sink that throws does not stop the rest of the flush or throw out of it", () => {
    const seen: string[] = []
    const batch = createWarnBatch({
      emit: (message: string) => {
        if (message === "a") throw new Error("sink")
        seen.push(message)
      },
      now: () => 0,
      cooldownMs: 1000,
      cap: 8,
    })
    batch.note("a", "a", {})
    batch.note("b", "b", {})
    expect(() => batch.flush()).not.toThrow()
    expect(seen).toEqual(["b"])
  })

  test("nine persistent failures, passes further apart than the cooldown: the ninth is not starved", () => {
    const m = make()
    const names = keys(9)
    pass(m, names)
    m.advance(5000)
    pass(m, names)
    const warned = m.seen.filter((line) => !line.includes("suppressed"))
    expect(new Set(warned).size).toBe(9)
    // The ninth is served first by the second pass, ahead of keys that warned before.
    expect(warned[8]).toBe("k8")
  })

  test("a late key is served every pass, whether the early keys are always fresh or too many for the owed history", () => {
    const cases: Array<{ name: string; early: (pass: number) => string[] }> = [
      { name: "eight fresh early keys each pass", early: (pass) => keys(8).map((key) => `${key}:${pass}`) },
      { name: "262 stable early keys", early: () => keys(262) },
    ]
    for (const { name, early } of cases) {
      const m = make(8)
      for (let pass = 0; pass < 20; pass++) {
        m.advance(5000)
        const before = m.seen.length
        for (const key of early(pass)) m.batch.note(key, key, {})
        m.batch.flush("timed")
        m.batch.note("late", "late", {})
        m.batch.flush()
        const details = m.seen.slice(before).filter((line) => !line.includes("suppressed"))
        expect(details.length, `${name}, pass ${pass}`).toBeLessThanOrEqual(8)
        expect(details, `${name}, pass ${pass}`).toContain("late")
      }
    }
  })

  test("a timed flush and the final one share one cap, count a suppressed key once, and repeat no detail", () => {
    const m = make(8)
    for (const name of keys(6)) m.batch.note(name, name, {})
    m.batch.flush("timed")
    for (const name of keys(12)) m.batch.note(name, name, {})
    m.batch.flush()
    const details = m.seen.filter((line) => !line.includes("suppressed"))
    expect(details).toHaveLength(8)
    expect(new Set(details).size).toBe(8)
    expect(m.seen.filter((line) => line.includes("suppressed"))).toEqual(["4 more cleanup warnings suppressed"])
    // The next pass has a whole budget again.
    m.advance(5000)
    pass(m, keys(12))
    expect(m.seen.filter((line) => !line.includes("suppressed"))).toHaveLength(16)
  })

  test("more than the cap while the pass hangs: the timed flush summarises once, disposal spends the reserve, the end adds nothing", () => {
    const m = make(8)
    for (const name of keys(12)) m.batch.note(name, name, {})
    m.batch.flush("timed")
    expect(m.seen.filter((line) => !line.includes("suppressed"))).toHaveLength(6)
    expect(m.seen.filter((line) => line.includes("suppressed"))).toEqual(["6 more cleanup warnings suppressed"])
    m.batch.flush("dispose")
    expect(m.seen.filter((line) => !line.includes("suppressed"))).toHaveLength(8)
    m.batch.flush()
    expect(m.seen.filter((line) => !line.includes("suppressed"))).toHaveLength(8)
    expect(m.seen.filter((line) => line.includes("suppressed"))).toHaveLength(1)
  })

  test("eight early recurring keys and a ninth noted after the timed flush: the ninth is served within a few passes, past the cooldown", () => {
    const m = make(8)
    const early = keys(8)
    const ninth = "late"
    const run = () => {
      m.advance(5000)
      for (const name of early) m.batch.note(name, name, {})
      m.batch.flush("timed")
      m.batch.note(ninth, ninth, {})
      m.batch.flush()
    }
    for (let index = 0; index < 3; index++) run()
    const details = m.seen.filter((line) => !line.includes("suppressed"))
    expect(details).toContain(ninth)
    // Never more than the cap in one pass, and the first pass served only what it could.
    expect(details.length).toBeLessThanOrEqual(24)
  })

  test("a key warns again once its cooldown is over", () => {
    const m = make()
    pass(m, ["a"])
    m.advance(1001)
    pass(m, ["a"])
    expect(m.seen).toEqual(["a", "a"])
  })
})

describe("createPassListing", () => {
  const listed = [receipt({ receiptId: "r1" })]
  test("lists a directory once for the pass and serves later scans from that read", () => {
    const calls: string[] = []
    const pass = createPassListing((directory) => (calls.push(directory), listed))
    expect(pass.read("/d")).toBe(listed)
    expect(pass.read("/d")).toBe(listed)
    pass.read("/e")
    expect(calls).toEqual(["/d", "/e"])
  })

  test("a fresh read replaces the remembered listing, and forget makes the next scan read again", () => {
    let version = 0
    const pass = createPassListing(() => [receipt({ receiptId: `r${++version}` })])
    expect(pass.read("/d")[0]?.receiptId).toBe("r1")
    expect(pass.read("/d", true)[0]?.receiptId).toBe("r2")
    expect(pass.read("/d")[0]?.receiptId).toBe("r2")
    pass.forget("/d")
    expect(pass.read("/d")[0]?.receiptId).toBe("r3")
  })

  test("a failed listing is remembered and thrown again, not retried within the pass", () => {
    let calls = 0
    const pass = createPassListing(() => {
      calls++
      throw new Error("receipt directory scan exceeds cap of 1000 valid receipts: /d")
    })
    expect(() => pass.read("/d")).toThrow("exceeds cap")
    expect(() => pass.read("/d")).toThrow("exceeds cap")
    expect(calls).toBe(1)
    pass.forget("/d")
    expect(() => pass.read("/d")).toThrow("exceeds cap")
    expect(calls).toBe(2)
  })
})

/**
 * The `shell` tool's `execute.before` payload as OpenCode v2.3.2 sends it (packages/core/src/tool.ts `beforeExecute`),
 * with the tool's input (packages/core/src/tool/plugin/shell.ts `Input`: `command`, `workdir?`, `timeout?`, `background?`).
 */
const before = (input: unknown, tool = "shell") => ({ tool, sessionID: "ses_a", agent: "build", messageID: "msg_1", id: "call_1", input })

describe("shellStartDirectory", () => {
  const location = { directory: "/repo/main" }
  test.each([
    ["an absolute workdir", { command: "make", workdir: "/repo/lane", background: true }, "/repo/lane"],
    ["a relative workdir, resolved against the Location's directory", { command: "make", workdir: "../lane/sub" }, "/repo/lane/sub"],
    ["no workdir: the Location's directory", { command: "make", timeout: 1_000 }, "/repo/main"],
    ["an empty workdir: the Location's directory", { command: "make", workdir: "" }, "/repo/main"],
  ] as const)("%s", (_name, input, expected) => {
    expect(shellStartDirectory(before(input), location)).toBe(resolve(expected))
  })

  test("a call by a shell alias the host routes to `shell` is read the same way", () => {
    expect(shellStartDirectory(before({ command: "make", workdir: "/repo/lane" }, "bash"), location)).toBe("/repo/lane")
  })

  test.each([
    ["a workdir under the home directory (the host expands `~`)", before({ command: "make", workdir: "~/lane" })],
    ["the home directory itself", before({ command: "make", workdir: "~" })],
    ["another tool", before({ path: "/repo/lane/a.txt" }, "read")],
    ["an input that is not an object", before("make")],
    ["a workdir that is not text", before({ command: "make", workdir: 7 })],
  ])("%s: unknown", (_name, call) => {
    expect(shellStartDirectory(call, location)).toBeUndefined()
  })

  test("a remote workspace: the host does not resolve the directory locally, so it is unknown", () => {
    expect(shellStartDirectory(before({ command: "make", workdir: "/repo/lane" }), { ...location, workspaceID: "wrk_1" })).toBeUndefined()
  })
})

describe("startedShellID", () => {
  /** The shell tool's result (packages/core/src/tool/plugin/shell.ts `toolResult`), as `execute.after` carries it. */
  const result = (status: "running" | "completed", shellID?: string) => ({
    output: { output: "notice", wallTimeSeconds: 0, exitCode: status === "running" ? null : 0, ...(shellID === undefined ? {} : { shellID }) },
    content: [{ type: "text", text: "notice" }],
    metadata: { status, ...(shellID === undefined ? {} : { shellID }) },
  })

  test("a command in the background names its shell", () => {
    expect(startedShellID(result("running", "shl_1"))).toBe("shl_1")
  })

  test("a command that finished names none", () => {
    expect(startedShellID(result("completed"))).toBeUndefined()
  })

  test("a result that is not one names none", () => {
    expect(startedShellID(undefined)).toBeUndefined()
    expect(startedShellID({ output: "text", content: [] })).toBeUndefined()
  })
})
