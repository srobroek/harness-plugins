import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildReportMd, buildStatusMd, type ReportInput, type RoundRecord } from "./engine/report.ts"
import { newState, readState, statePath, writeState } from "./state.ts"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-state-"))
  for (const d of ["wt", "wt2"]) execFileSync("git", ["init", "-q", join(root, d)])
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("state.json", () => {
  const sample = () => {
    const s = newState({ run: "r1", repo: "/repo", worktree: join(root, "wt"), identity: { root: "/w", gitDir: "/w/.git", gitDirId: "1:1" }, branch: "ratchet/r1", baselineSha: "abc123", nowMs: 1000 })
    s.split = { train: ["a", "b"], test: ["c"] }
    s.budgets = { latency_s: 0.2 }
    return s
  }
  test("round-trips", () => {
    const file = statePath(join(root, "wt"), "r1")
    const s = sample()
    writeState(file, s)
    expect(readState(file)).toEqual(s)
  })
  test("an interrupted write leaves the last good state", () => {
    const file = statePath(join(root, "wt2"), "r1")
    const s = sample()
    writeState(file, s)
    // A crash between writing the temporary file and the rename leaves a partial sibling.
    writeFileSync(`${file}.tmp-999-dead`, '{"version":1,"run":"r1","pha')
    expect(readState(file)).toEqual(s)
    const next = { ...s, phase: "approved" as const }
    writeState(file, next)
    expect(readState(file)?.phase).toBe("approved")
    expect(readdirSync(join(root, "wt2", ".git", "ratchet", "r1")).includes("state.json")).toBe(true)
  })
  test("a missing file reads as undefined", () => {
    expect(readState(join(root, "none", "state.json"))).toBeUndefined()
  })
})

const round = (over: Partial<RoundRecord> & { n: number }): RoundRecord => ({
  variant: `v${over.n}`,
  sha: `sha${over.n}`,
  ref: `refs/ratchet/r1/attempts/v${over.n}`,
  summary: `change ${over.n}`,
  reason: "because",
  decision: "revert",
  reasons: ["no change outside noise"],
  redacted: ["no change outside noise"],
  targets: [{ name: "work", verdict: "flat", delta: 0, lower: -1, upper: 1 }],
  guards: [],
  spendUsd: 0,
  reruns: 0,
  diffFiles: ["src/a.js"],
  linesAdded: 1,
  linesRemoved: 1,
  finishedAtMs: 0,
  ...over,
})

const input = (over: Partial<ReportInput> = {}): ReportInput => ({
  run: "r1",
  goal: "make it fast",
  branch: "ratchet/r1",
  policy: "ratchet",
  preset: "medium",
  reps: 3,
  intervals: true,
  level: 0.95,
  interleave: false,
  caseCount: 1,
  split: null,
  mde: { work: 120 },
  metrics: [{ name: "work", role: "target", direction: "lower" }],
  baselineSha: "base000000",
  bestVariant: "v1",
  bestSha: "sha1",
  rounds: [
    round({ n: 1, decision: "keep", reasons: ["target improved: work"], redacted: ["target improved: work"], targets: [{ name: "work", verdict: "up", delta: 900, lower: 800, upper: 1000 }], linesAdded: 3, linesRemoved: 2 }),
    round({ n: 2, decision: "revert", reasons: ["target worse beyond noise: work"], targets: [{ name: "work", verdict: "down", delta: -700, lower: -750, upper: -650 }] }),
    round({ n: 3, decision: "keep", reruns: 1, reasons: ["target improved: work"], targets: [{ name: "work", verdict: "up", delta: 50, lower: 10, upper: 90 }] }),
    round({ n: 4, decision: "revert" }),
  ],
  result: { scope: "all", targets: [{ name: "work", verdict: "up", delta: 950, lower: 850, upper: 1050 }] },
  finalResult: null,
  stalls: [{ classification: "variance", atRound: 4 }],
  stopped: [{ rule: "plateau", detail: "3 reverts in a row" }],
  overshootUsd: 0,
  spendUsd: 0,
  paused: false,
  elapsedMs: 5000,
  ...over,
})

describe("report", () => {
  test("lists keeps, reverts with refs, the rerun and the stall class", () => {
    const md = buildReportMd(input())
    expect(md).toContain("## Status table")
    expect(md).toContain("| 1 | v1 | change 1 | keep |")
    expect(md).toContain("keep (after 1 rerun)")
    expect(md).toContain("`refs/ratchet/r1/attempts/v2`")
    expect(md).toContain("target worse beyond noise: work")
    expect(md).toContain("+3 -2")
    expect(md).toContain("After round 4: variance")
    expect(md).toContain("a second look at the same data")
    expect(md).toContain("Error control holds per round")
  })
  test("an unsplit run says so", () => {
    expect(buildReportMd(input())).toContain("none (the run was not split; all cases decide)")
    expect(buildReportMd(input({ split: { train: 6, test: 4 } }))).toContain("6 train, 4 test")
  })
  test("a result within noise is not recommended", () => {
    const md = buildReportMd(input({ result: { scope: "test", targets: [{ name: "work", verdict: "flat", delta: 1, lower: -5, upper: 7 }] } }))
    expect(md).toContain("within noise")
    expect(md).toContain("does not recommend merging")
  })
  test("a measured regression is reported as a regression, not as noise, and the no-merge warning stays when another target improved", () => {
    const down = { name: "work", verdict: "down" as const, delta: -4, lower: -6, upper: -2 }
    const up = { name: "wall", verdict: "up" as const, delta: 3, lower: 1, upper: 5 }
    const alone = buildReportMd(input({ result: { scope: "test", targets: [down] } }))
    expect(alone).toContain("regressed on work")
    expect(alone).not.toContain("within noise")
    const mixed = buildReportMd(input({ finalResult: { scope: "all", targets: [up, down] } }))
    expect(mixed).toContain("`final_cases` regressed on work. The report does not recommend merging it.")
    const better = buildReportMd(input({ result: { scope: "test", targets: [up] } }))
    expect(better).not.toContain("does not recommend merging")
  })
  test("a run with no keep recommends the baseline", () => {
    const md = buildReportMd(input({ rounds: [round({ n: 1 })], result: null }))
    expect(md).toContain("No round was kept")
  })
  test("the status table names the state", () => {
    expect(buildStatusMd(input())).toContain("stopped by plateau")
    expect(buildStatusMd(input({ stopped: [], paused: true }))).toContain("paused")
  })
})
