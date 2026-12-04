import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RoundRecord } from "./engine/report.ts"
import { compactionSummary, LoopDriver, type LoopHost, pauseRun, resumeRun, shouldContinue, type Timers } from "./loop.ts"
import { newState, type RunState, readState, statePath, writeState } from "./state.ts"

const running = (over: Partial<RunState> = {}): RunState => ({
  ...newState({ run: "r1", repo: "/r", worktree: "/w", identity: { root: "/w", gitDir: "/w/.git", gitDirId: "1:1" }, branch: "ratchet/r1", baselineSha: "abc", nowMs: 0 }),
  phase: "running",
  ...over,
})

class FakeTimers implements Timers {
  handles = new Map<number, () => void>()
  next = 1
  set(fn: () => void): number {
    this.handles.set(this.next, fn)
    return this.next++
  }
  clear(handle: unknown): void {
    this.handles.delete(handle as number)
  }
  fire(): void {
    for (const fn of [...this.handles.values()]) fn()
  }
}

function host(over: Partial<LoopHost> & { wakes?: (string | null)[] } = {}) {
  const sent: string[] = []
  const acked: string[] = []
  const wakes = over.wakes ?? []
  const h: LoopHost = {
    takeWake: () => {
      const m = wakes.shift()
      return m === undefined || m === null ? null : { id: `id-${m}`, message: m, at: 0 }
    },
    ackWake: (id) => void acked.push(id),
    send: (m) => void sent.push(m),
    state: () => running(),
    ...over,
  }
  return { h, sent, acked }
}

describe("shouldContinue", () => {
  test("continues while running, idle and not stopped", () => {
    expect(shouldContinue(running())).toBe(true)
  })
  test("does not continue while a measurement runs", () => {
    const pending = { id: "j", kind: "round" as const, variant: "v1", n: 1, jobFile: "", doneFile: "", stopFile: "", startedAtMs: 0, reruns: 0, arms: [], expectedReps: 1 }
    expect(shouldContinue(running({ pending }))).toBe(false)
  })
  test("does not continue after a stop rule, when paused, finished or not approved", () => {
    expect(shouldContinue(running({ stopped: [{ rule: "plateau", detail: "3" }] }))).toBe(false)
    expect(shouldContinue(running({ pausedSinceMs: 5 }))).toBe(false)
    expect(shouldContinue(running({ phase: "finished" }))).toBe(false)
    expect(shouldContinue(running({ phase: "piloted" }))).toBe(false)
    expect(shouldContinue(undefined)).toBe(false)
  })
})

describe("LoopDriver", () => {
  test("the gate message triggers exactly one turn, and a send alone is not an acknowledgement", () => {
    const timers = new FakeTimers()
    const { h, sent, acked } = host({ wakes: ["round 1: keep"] })
    const d = new LoopDriver(timers)
    d.start(h)
    timers.fire()
    timers.fire()
    expect(sent).toEqual(["round 1: keep"])
    // The send may only have queued the message while the agent streams: the host acknowledges when the session holds it.
    expect(acked).toEqual([])
  })
  test("a stale context that throws on send keeps the wake file unacknowledged", () => {
    const timers = new FakeTimers()
    const { h, acked } = host({
      wakes: ["m"],
      send: () => {
        throw new Error("This extension ctx is stale after session replacement or reload")
      },
    })
    const d = new LoopDriver(timers)
    d.start(h)
    expect(() => timers.fire()).not.toThrow()
    expect(acked.length).toBe(0)
  })
  test("the wake id travels with the message", () => {
    const timers = new FakeTimers()
    const ids: string[] = []
    const { h, acked } = host({ wakes: ["m"], send: (_m, id) => void ids.push(id) })
    new LoopDriver(timers).start(h)
    expect(ids).toEqual(["id-m"])
    expect(acked).toEqual([])
  })
  test("a wake is sent only when the session is idle, and stays saved while it is busy", () => {
    const timers = new FakeTimers()
    let idle = false
    const sent: string[] = []
    const { h } = host({ takeWake: () => ({ id: "w1", message: "gate", at: 0 }), isIdle: () => idle, send: (m) => void sent.push(m) })
    const d = new LoopDriver(timers)
    d.start(h)
    timers.fire()
    expect(sent).toEqual([])
    idle = true
    timers.fire()
    expect(sent).toEqual(["gate"])
  })
  test("a wake that was sent but never reached the session is sent again once the agent is idle", () => {
    const timers = new FakeTimers()
    const sent: string[] = []
    const { h } = host({ takeWake: () => ({ id: "w1", message: "gate", at: 0 }), isIdle: () => true, send: (m) => void sent.push(m) })
    new LoopDriver(timers).start(h)
    expect(sent.length).toBe(1)
    // Not seen in the session after several idle ticks: the queue lost it.
    for (let i = 0; i < 6; i++) timers.fire()
    expect(sent.length).toBeGreaterThan(1)
    expect(sent.length).toBeLessThan(5)
  })
  test("beforeSettle does not continue a run that holds no approval", () => {
    const d = new LoopDriver(new FakeTimers())
    d.start(host({ needsApproval: () => true }).h)
    expect(d.beforeSettle()).toBeUndefined()
  })
  test("stop clears the timer", () => {
    const timers = new FakeTimers()
    const d = new LoopDriver(timers)
    d.start(host().h)
    expect(timers.handles.size).toBe(1)
    d.stop()
    expect(timers.handles.size).toBe(0)
    d.stop()
  })
  test("start replays a wake message left by an earlier instance once", () => {
    const timers = new FakeTimers()
    const { h, sent } = host({ wakes: ["left over"] })
    const d = new LoopDriver(timers)
    d.start(h)
    expect(sent).toEqual(["left over"])
  })
  test("beforeSettle continues only while the run may continue, and never loops without a tool call", () => {
    const timers = new FakeTimers()
    let state: RunState | undefined = running()
    const d = new LoopDriver(timers)
    d.start(host({ state: () => state }).h)
    expect(d.beforeSettle()?.continue).toBe(true)
    d.noteToolCall()
    expect(d.beforeSettle()?.continue).toBe(true)
    // Three continuations in a row without a ratchet tool call stop the loop.
    d.beforeSettle()
    d.beforeSettle()
    expect(d.beforeSettle()?.continue ?? false).toBe(false)
    state = running({ stopped: [{ rule: "plateau", detail: "" }] })
    d.noteToolCall()
    expect(d.beforeSettle()?.continue ?? false).toBe(false)
  })
})

describe("pause", () => {
  test("persists across a reload and excludes the paused time", () => {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-loop-"))
    execFileSync("git", ["init", "-q", dir])
    try {
      const file = statePath(dir, "r1")
      const s = running()
      pauseRun(s, 1000)
      writeState(file, s)
      const reloaded = readState(file) as RunState
      expect(reloaded.pausedSinceMs).toBe(1000)
      expect(shouldContinue(reloaded)).toBe(false)
      resumeRun(reloaded, 4000)
      expect(reloaded.pausedSinceMs).toBeNull()
      expect(reloaded.pausedMs).toBe(3000)
      expect(shouldContinue(reloaded)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("compactionSummary", () => {
  const round = (n: number, decision: "keep" | "revert"): RoundRecord => ({
    n,
    variant: `v${n}`,
    sha: `s${n}`,
    ref: `refs/ratchet/r1/attempts/v${n}`,
    summary: `change ${n}`,
    reason: "",
    decision,
    reasons: [],
    redacted: [decision === "keep" ? "target improved: work" : "not kept"],
    targets: [],
    guards: [],
    spendUsd: 0,
    reruns: 0,
    diffFiles: [],
    linesAdded: 0,
    linesRemoved: 0,
    finishedAtMs: 0,
  })
  const input = { config: '{"run":"r1"}', statusMd: "# status", state: running({ rounds: [1, 2, 3, 4, 5, 6, 7].map((n) => round(n, n % 2 ? "keep" : "revert")) }) }
  test("is deterministic for a fixed state and keeps the last rounds", () => {
    const a = compactionSummary(input)
    expect(compactionSummary(input)).toBe(a)
    expect(a).toContain("r1")
    expect(a).toContain("# status")
    expect(a).toContain("change 7")
    expect(a).not.toContain("change 1\n")
  })
})
