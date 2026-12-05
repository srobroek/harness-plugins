import { describe, expect, test } from "bun:test"
import { decideForceClear, decideRelease, drained, holderLiveness, type InFlight, parseInFlight, parseRelease, parseReleasing, type ReleaseFacts } from "./release.ts"

const NOW = 100 * 60_000
const MIN = 60_000
const IDLE_MS = 30 * MIN

/** A deleted child whose lane names the caller, in a clean, pushed worktree with no holds, released by hand. */
const base: ReleaseFacts = {
  caller: "ses_parent",
  child: { state: "deleted", owner: "ses_parent" },
  now: NOW,
  idleMs: IDLE_MS,
  mode: "manual",
  holds: undefined,
  tree: { dirty: false, unpushed: 0 },
}
const idle = (ago: number, extra: Partial<ReleaseFacts["child"]> = {}): ReleaseFacts["child"] => ({
  state: "idle",
  owner: "ses_parent",
  busy: NOW - ago - MIN,
  idle: NOW - ago,
  ...extra,
})
const running = (quiet: number): ReleaseFacts["child"] => ({ state: "running", owner: "ses_parent", busy: NOW - quiet, idle: NOW - quiet - MIN, updated: NOW - quiet })
const reasonOf = (facts: ReleaseFacts) => {
  const decision = decideRelease(facts)
  return decision.release ? undefined : decision.reason
}

describe("decideRelease", () => {
  test.each([
    ["a deleted (or, after a restart, not found) child", base],
    ["an idle child past the age, on spawn", { ...base, mode: "spawn" as const, child: idle(IDLE_MS) }],
    ["an idle child past the age, by hand", { ...base, child: idle(IDLE_MS + MIN) }],
    ["an archived, idle child past the age, on spawn", { ...base, mode: "spawn" as const, child: { ...idle(IDLE_MS), state: "archived" as const } }],
    ["an archived child, by hand, at once", { ...base, child: { ...idle(MIN), state: "archived" as const } }],
    ["a child whose last run was interrupted at the age, by hand", { ...base, child: idle(IDLE_MS, { outcome: "interrupted" }) }],
    ["a child whose last run was interrupted at the age, on spawn", { ...base, mode: "spawn" as const, child: idle(IDLE_MS, { outcome: "interrupted" }) }],
    ["a child whose earlier resume drained", { ...base, child: idle(IDLE_MS), inFlight: [] }],
    ["a child the release interrupted, now idle", { ...base, interrupted: true, child: idle(0) }],
  ] as const)("releases %s", (_name, facts) => {
    expect(decideRelease(facts as ReleaseFacts)).toEqual({ release: true, why: expect.any(String) })
  })

  test("a caller above the writer's parent may release it", () => {
    expect(decideRelease({ ...base, caller: "ses_root", ancestors: ["ses_mid", "ses_root"] }).release).toBe(true)
  })

  test.each([
    ["a live writer, on spawn", { mode: "spawn" as const, child: running(IDLE_MS * 2) }, /the writer is running/],
    ["a live writer with recent activity, by hand", { child: running(MIN) }, /the writer is running.*only after 30 min without activity/],
    ["an archived writer whose run has not ended", { child: { ...running(MIN), state: "archived" as const } }, /the writer is running/],
    ["a writer still running after the interrupt", { interrupted: true, child: running(IDLE_MS * 2) }, /still reports the writer running after it was interrupted/],
    ["a writer idle for less than the age", { child: idle(5 * MIN) }, /idle for only 5 min of 30 min/],
    ["an interrupted writer on spawn, before the age", { mode: "spawn" as const, child: idle(MIN, { outcome: "interrupted" }) }, /idle for only/],
    ["an interrupted writer by hand, just below the age", { child: idle(IDLE_MS - 1, { outcome: "interrupted" }) }, /interrupted and idle for only 29 min of 30 min/],
    ["an interrupted writer by hand, a minute ago", { child: idle(MIN, { outcome: "interrupted" }) }, /interrupted and idle for only 1 min/],
    ["a writer with a resume the host has not confirmed, at any age", { child: idle(IDLE_MS * 10), inFlight: [{ kind: "resume", call: "c1" }] }, /a resume of the writer \(call c1\) was admitted and the host has not confirmed its start/],
    ["a pending resume of a quiet running writer, before any interrupt", { child: running(IDLE_MS), inFlight: [{ kind: "resume", call: "c1" }] }, /a resume of the writer/],
    ["a writer with a tool call in flight", { child: idle(IDLE_MS * 10), inFlight: [{ kind: "tool", call: "t1" }] }, /a tool call of the writer \(t1\) was admitted and has not ended/],
    ["a deleted writer with a tool call in flight", { inFlight: [{ kind: "tool", call: "t1" }] }, /a tool call of the writer/],
    ["a writer that never finished a run (a spawn not started yet)", { mode: "spawn" as const, child: { state: "idle" as const, owner: "ses_parent" } }, /has not finished a run yet/],
    ["an unreadable session", { child: { state: "unknown" as const } }, /cannot read session/],
    ["another session's child", { child: { state: "deleted" as const, owner: "ses_other" } }, /only the session that spawned the writer, or one of its parent sessions/],
    ["a caller below the writer, not above it", { caller: "ses_grandchild", ancestors: ["ses_root"] }, /only the session that spawned/],
    ["a child with no known owner", { child: { state: "deleted" as const } }, /only the session that spawned/],
    ["work held on the worktree", { holds: "a delivery merge holds it" }, /work is still running on the worktree: a delivery merge holds it/],
    ["uncommitted changes", { tree: { dirty: true, unpushed: 0 } }, /uncommitted changes/],
    ["commits missing from the upstream", { tree: { dirty: false, unpushed: 2 } }, /2 commits not pushed/],
    ["no upstream", { tree: { dirty: false, unpushed: undefined } }, /no upstream/],
    ["an unreadable worktree", { tree: undefined }, /cannot read the worktree/],
    ["unpushed work of an idle writer past the age", { child: idle(IDLE_MS * 2), tree: { dirty: false, unpushed: 1 } }, /1 commit not pushed/],
  ] as const)("refuses %s, with the reason", (_name, override, reason) => {
    const decision = decideRelease({ ...base, ...override } as ReleaseFacts)
    expect(decision).toEqual({ release: false, reason: expect.stringMatching(reason) })
  })

  test("asks to interrupt a writer quiet past the age, only by hand and only when everything else holds", () => {
    expect(decideRelease({ ...base, child: running(IDLE_MS) })).toEqual({ release: false, reason: expect.stringMatching(/no activity for 30 min; interrupting/), interrupt: true })
    expect(reasonOf({ ...base, child: running(IDLE_MS), tree: { dirty: true, unpushed: 0 } })).toMatch(/uncommitted changes/)
    expect(decideRelease({ ...base, child: running(IDLE_MS), caller: "ses_other" })).not.toHaveProperty("interrupt")
  })

  test("a tool call in flight does not stop the interrupt of a hung writer, only its release", () => {
    const hung = { ...base, child: running(IDLE_MS), inFlight: [{ kind: "tool" as const, call: "t1" }] }
    expect(decideRelease(hung)).toMatchObject({ release: false, interrupt: true })
    expect(reasonOf({ ...hung, interrupted: true, child: idle(0) })).toMatch(/a tool call of the writer \(t1\)/)
  })
})

const holder = { host: "m1", pid: 10, instance: "i1" }

describe("parseReleasing and parseInFlight", () => {
  const marker = { child: "ses_a", token: "t1", at: NOW, holder }
  const entry: InFlight = { child: "ses_a", call: "c1", session: "ses_a", kind: "tool", holder, busy: NOW }

  test("reads a release marker and rejects a malformed one, or one without its holder", () => {
    expect(parseReleasing(marker)).toEqual(marker)
    expect(parseReleasing({ ...marker, token: 1 })).toBeUndefined()
    expect(parseReleasing({ ...marker, holder: undefined })).toBeUndefined()
    expect(parseReleasing(null)).toBeUndefined()
  })

  test("reads an in-flight entry and rejects a malformed one", () => {
    expect(parseInFlight(entry)).toEqual(entry)
    expect(parseInFlight({ ...entry, busy: undefined })).toEqual({ ...entry, busy: undefined })
    expect(parseInFlight({ ...entry, kind: "other" })).toBeUndefined()
    expect(parseInFlight({ ...entry, holder: { host: "m1" } })).toBeUndefined()
  })
})

describe("drained", () => {
  const entry: InFlight = { child: "ses_a", call: "c1", session: "ses_a", kind: "tool", holder, busy: 1000 }

  test.each([
    ["the run that admitted it settled after it started", entry, { busy: 1000, idle: 1001 }, true],
    ["a later run settled too", entry, { busy: 2000, idle: 3000 }, true],
    ["the session still runs", entry, { busy: 1000, idle: 900 }, false],
    ["a later run started and has not settled", entry, { busy: 2000, idle: 1500 }, false],
    ["the idle time is the run's own start", entry, { busy: 1000, idle: 1000 }, false],
    ["the session cannot be read", entry, undefined, false],
    ["the call was admitted while the host showed no run", { ...entry, busy: undefined }, { busy: 1000, idle: 5000 }, false],
  ] as const)("%s: %p", (_name, call, session, expected) => {
    expect(drained(call as InFlight, session)).toBe(expected)
  })
})

describe("holderLiveness and decideForceClear", () => {
  const self = holder
  const probe = (local: boolean, alive: boolean) => ({ local: () => local, pidAlive: () => alive })

  test("this instance answers for itself; another instance in this process is alive; another process is probed; another machine is unknown", () => {
    expect(holderLiveness(self, self, probe(true, false))).toBe("alive")
    expect(holderLiveness(self, self, probe(false, true))).toBe("dead")
    expect(holderLiveness({ ...self, instance: "i2" }, self, probe(false, false))).toBe("alive")
    expect(holderLiveness({ ...self, pid: 11 }, self, probe(false, true))).toBe("alive")
    expect(holderLiveness({ ...self, pid: 11 }, self, probe(true, false))).toBe("dead")
    expect(holderLiveness({ ...self, host: "m2" }, self, probe(true, false))).toBe("unknown")
    expect(holderLiveness(undefined, self, probe(true, true))).toBe("dead")
  })

  test("clears every entry only when no holder may act", () => {
    expect(decideForceClear([{ key: "a", what: "A", liveness: "dead" }, { key: "b", what: "B", liveness: "dead" }])).toEqual({ clear: ["a", "b"] })
    expect(decideForceClear([{ key: "a", what: "A", liveness: "dead" }, { key: "b", what: "B", liveness: "alive" }])).toEqual({ refuse: expect.stringMatching(/B \(its holder is alive\)/) })
    expect(decideForceClear([{ key: "a", what: "A", liveness: "unknown" }])).toEqual({ refuse: expect.stringMatching(/another machine/) })
  })
})

describe("parseRelease", () => {
  const record = { child: "ses_a", directory: "/wt/a", by: "ses_parent", at: 1, head: "abc", reason: "dead" }

  test("reads a release record and rejects a malformed one", () => {
    expect(parseRelease(record)).toEqual(record)
    expect(parseRelease({ ...record, to: "ses_b" })).toEqual({ ...record, to: "ses_b" })
    expect(parseRelease({ ...record, directory: "" })).toBeUndefined()
    expect(parseRelease("release")).toBeUndefined()
  })
})
