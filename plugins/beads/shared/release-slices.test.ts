import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  analyze,
  configValue,
  cutReadiness,
  FEATURE_ROOT_TYPES,
  type LedgerSnapshot,
  moveTarget,
  planMove,
  type SliceIssue,
  scope,
  snapshotFrom,
} from "./release-slices.ts"

type Fixture = { config: Record<string, string>; list: unknown[]; expected: Array<[string, string]> }

/** The fixture preflight.py's tests read too, so the two analyses stay in parity. */
const FIXTURE: Fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "release-slices.json"), "utf8"))

function fixtureSnapshot(): LedgerSnapshot {
  const snapshot = snapshotFrom(FIXTURE.list, FIXTURE.config["release.current"])
  if (typeof snapshot === "string") throw new Error(snapshot)
  return snapshot
}

const issue = (id: string, type: string, labels: string[], extra: Partial<SliceIssue> = {}): SliceIssue => ({
  id,
  type,
  status: "open",
  labels,
  metadata: {},
  ...extra,
})

const cut = (id: string, slice: string, extra: Partial<SliceIssue> = {}): SliceIssue =>
  issue(id, "task", ["release:1.0.0"], { metadata: { release_cut: slice }, ...extra })

/** A clean ledger: epic rc.2 with a rc.1 task, a rc.2 bug, a backlog task, cuts rc.1, rc.2 and final. */
function clean(): LedgerSnapshot {
  return {
    current: "1.0.0",
    issues: [
      issue("e", "epic", ["rc.2", "release:1.0.0"]),
      issue("a", "task", ["rc.1", "release:1.0.0"], { parent: "e", status: "closed" }),
      issue("b", "bug", ["rc.2", "release:1.0.0"], { parent: "e" }),
      issue("k", "task", ["release:backlog"], { parent: "e" }),
      cut("c1", "rc.1", { status: "closed" }),
      cut("c2", "rc.2"),
      cut("cf", "final"),
    ],
    edges: [
      { from: "c1", to: "a", type: "blocks" },
      { from: "c2", to: "c1", type: "blocks" },
      { from: "c2", to: "e", type: "blocks" },
      { from: "c2", to: "b", type: "blocks" },
      { from: "cf", to: "c2", type: "blocks" },
    ],
  }
}

describe("release-slice analysis", () => {
  test("returns the fixture's findings in order (parity with preflight.py)", () => {
    expect(analyze(fixtureSnapshot()).map((finding) => [finding.beadId, finding.rule])).toEqual(FIXTURE.expected)
  })

  test("a clean ledger has no findings", () => {
    expect(analyze(clean())).toEqual([])
  })

  test("feature and molecule both root a feature", () => {
    expect([...FEATURE_ROOT_TYPES].sort()).toEqual(["feature", "molecule"])
    for (const type of ["feature", "molecule"]) {
      const snapshot: LedgerSnapshot = {
        current: "1.0.0",
        issues: [issue("f", type, []), issue("s", "task", ["rc.1", "release:1.0.0"], { parent: "f" }), issue("s.1", "task", [], { parent: "s" })],
        edges: [],
      }
      const rules = analyze(snapshot).map((finding) => [finding.beadId, finding.rule])
      expect(rules).toContainEqual(["f", "slice"])
      expect(rules).toContainEqual(["s", "feature-step"])
      expect(rules.filter(([id]) => id === "s.1")).toEqual([])
    }
  })

  test("an unset release.current is a finding and skips the cut rules", () => {
    const snapshot = clean()
    delete snapshot.current
    expect(analyze(snapshot).map((finding) => finding.rule)).toEqual(["release-current"])
  })

  test("a duplicate cut bead is a finding", () => {
    const snapshot = clean()
    snapshot.issues.push(cut("c2b", "rc.2"))
    expect(analyze(snapshot)).toContainEqual(expect.objectContaining({ beadId: "c2", rule: "cut", message: expect.stringContaining("c2b") }))
  })

  test("a backlog child of a sliced epic is fine; a sliced child of a backlog epic is not", () => {
    const snapshot = clean()
    expect(analyze(snapshot).some((finding) => finding.beadId === "k")).toBe(false)
    snapshot.issues[0] = issue("e", "epic", ["release:backlog"])
    expect(analyze(snapshot)).toContainEqual(expect.objectContaining({ beadId: "b", rule: "epic-order" }))
  })

  test("reads enveloped list and config output", () => {
    const enveloped = snapshotFrom({ schema_version: 1, data: FIXTURE.list }, "1.0.0")
    expect(typeof enveloped === "string" ? enveloped : enveloped.issues.length).toBe(FIXTURE.list.length)
    expect(snapshotFrom({ nope: true })).toContain("array")
    expect(configValue({ key: "release.model", value: "rc" })).toBe("rc")
    expect(configValue({ schema_version: 1, data: { key: "release.model", value: "rc" } })).toBe("rc")
    expect(configValue({ key: "release.current", value: "" })).toBeUndefined()
    expect(configValue(undefined)).toBeUndefined()
  })

  test("reads a parent from the parent-child edge and string metadata", () => {
    const snapshot = snapshotFrom([
      { id: "p", issue_type: "epic" },
      { id: "c", issue_type: "task", metadata: '{"release_cut":"rc.1"}', dependencies: [{ issue_id: "c", depends_on_id: "p", type: "parent-child" }] },
    ])
    if (typeof snapshot === "string") throw new Error(snapshot)
    expect(snapshot.issues[1]).toEqual(expect.objectContaining({ parent: "p", metadata: { release_cut: "rc.1" } }))
  })
})

describe("scope", () => {
  test("is the cut's blocks edges minus its predecessor", () => {
    expect(scope(clean(), 2)).toEqual({ slice: 2, cuts: ["c2"], cut: "c2", predecessor: "c1", scope: ["e", "b"], labelled: ["e", "b"], open: ["e", "b"] })
    expect(scope(clean(), "final")).toEqual(expect.objectContaining({ cut: "cf", predecessor: "c2", scope: [], open: [] }))
  })
})

describe("cut readiness", () => {
  test("blocks on open scope beads and an open predecessor", () => {
    const ready = cutReadiness(clean(), 2)
    expect(ready.ok).toBe(false)
    expect(ready.blockers).toEqual(["open scope beads: e, b"])
    expect(cutReadiness(clean(), "final").blockers).toEqual(["the rc.2 cut c2 is not closed"])
  })

  test("passes when every scope bead and the predecessor are closed", () => {
    const snapshot = clean()
    for (const item of snapshot.issues) if (["e", "b"].includes(item.id)) item.status = "closed"
    expect(cutReadiness(snapshot, 2)).toEqual({ ok: true, slice: 2, cut: "c2", predecessor: "c1", blockers: [] })
  })

  test("names a label and edge mismatch, a closed cut and a missing cut", () => {
    const snapshot = clean()
    snapshot.edges = snapshot.edges.filter((edge) => !(edge.from === "c2" && edge.to === "b"))
    expect(cutReadiness(snapshot, 2).blockers).toContain("labelled rc.2 without a cut edge: b")
    expect(cutReadiness(snapshot, 1).blockers).toEqual(["cut c1 is already closed"])
    expect(cutReadiness(snapshot, 3).blockers).toEqual(["no cut bead for rc.3 of 1.0.0"])
  })
})

describe("move planning", () => {
  test("a slice-to-slice move is the reference's four writes", () => {
    const snapshot = clean()
    snapshot.issues.push(issue("t", "task", ["rc.2", "release:1.0.0"], { parent: "e" }))
    snapshot.issues[1] = issue("a", "task", ["rc.1", "release:1.0.0"], { parent: "e" })
    snapshot.edges.push({ from: "c2", to: "t", type: "blocks" })
    expect(planMove(snapshot, "t", 1)).toEqual({
      ok: true,
      note: "t: rc.2 -> rc.1",
      writes: [
        ["label", "remove", "t", "rc.2"],
        ["label", "add", "t", "rc.1"],
        ["dep", "remove", "c2", "t"],
        ["dep", "add", "c1", "t"],
      ],
    })
  })

  test("backlog to a slice and a slice to backlog", () => {
    expect(planMove(clean(), "k", 2)).toEqual(
      expect.objectContaining({
        ok: true,
        writes: [
          ["label", "remove", "k", "release:backlog"],
          ["label", "add", "k", "rc.2,release:1.0.0"],
          ["dep", "add", "c2", "k"],
        ],
      }),
    )
    expect(planMove(clean(), "b", "backlog")).toEqual(
      expect.objectContaining({
        ok: true,
        writes: [
          ["label", "remove", "b", "rc.2,release:1.0.0"],
          ["label", "add", "b", "release:backlog"],
          ["dep", "remove", "c2", "b"],
        ],
      }),
    )
  })

  test("refuses a slice later than the epic unless raiseEpic, which moves the epic first", () => {
    const snapshot = clean()
    snapshot.issues.push(cut("c3", "rc.3"))
    expect(planMove(snapshot, "b", 3)).toEqual({ ok: false, reason: expect.stringContaining("later than the slice of epic e") })
    const raised = planMove(snapshot, "b", 3, true)
    expect(raised.ok && raised.writes.map((write) => write.join(" "))).toEqual([
      "label remove e rc.2",
      "label add e rc.3",
      "dep remove c2 e",
      "dep add c3 e",
      "label remove b rc.2",
      "label add b rc.3",
      "dep remove c2 b",
      "dep add c3 b",
    ])
  })

  test("refuses steps, cut beads, epics earlier than their children, a missing cut and a no-op is empty", () => {
    const snapshot = clean()
    snapshot.issues.push(issue("m", "molecule", ["rc.2", "release:1.0.0"]), issue("m.s", "task", [], { parent: "m" }))
    expect(planMove(snapshot, "m.s", 1)).toEqual({ ok: false, reason: expect.stringContaining("inside feature m") })
    expect(planMove(snapshot, "c2", 1)).toEqual({ ok: false, reason: expect.stringContaining("cut bead") })
    expect(planMove(snapshot, "e", 1)).toEqual({ ok: false, reason: expect.stringContaining("open children would be later than epic e: b") })
    expect(planMove(snapshot, "b", 4, true)).toEqual({ ok: false, reason: expect.stringContaining("no cut bead for rc.4") })
    expect(planMove(snapshot, "b", 2)).toEqual({ ok: true, writes: [], note: "b is already in rc.2" })
    expect(planMove(snapshot, "nope", 2)).toEqual({ ok: false, reason: "no bead nope" })
  })

  test("parses move targets", () => {
    expect(moveTarget("rc.3")).toBe(3)
    expect(moveTarget("backlog")).toBe("backlog")
    expect(moveTarget("release:backlog")).toBe("backlog")
    expect(moveTarget("rc3")).toBeUndefined()
    expect(moveTarget(2)).toBeUndefined()
  })
})
