import { describe, expect, test } from "bun:test"
import { decideRelease, fences, parseRelease, parseReleasing, RELEASING_FRESH_MS, RELEASING_STALE_MS, type ReleaseFacts } from "./release.ts"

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
    ["a child whose resume ended before its last run did", { ...base, child: idle(IDLE_MS, { resumed: NOW - IDLE_MS - 2 * MIN }) }],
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
    ["a writer whose resume was admitted after its last run", { child: idle(IDLE_MS, { resumed: NOW - MIN }) }, /a resume of the writer was admitted 1 min ago/],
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
})

describe("parseReleasing and fences", () => {
  const marker = { child: "ses_a", token: "t1", at: NOW }

  test("reads a release marker and rejects a malformed one", () => {
    expect(parseReleasing(marker)).toEqual(marker)
    expect(parseReleasing({ ...marker, token: 1 })).toBeUndefined()
    expect(parseReleasing(null)).toBeUndefined()
  })

  test("a marker fences until it is stale, and a release commits only well before that", () => {
    expect(fences(undefined, NOW)).toBe(false)
    expect(fences(marker, NOW + RELEASING_STALE_MS - 1)).toBe(true)
    expect(fences(marker, NOW + RELEASING_STALE_MS)).toBe(false)
    expect(RELEASING_FRESH_MS).toBeLessThan(RELEASING_STALE_MS)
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
