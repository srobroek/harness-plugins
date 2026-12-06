import { describe, expect, test } from "bun:test"
import type { RemovalRecord } from "@srobroek/opencode-lib/worktree-claims"
import type { Absence, RemovalFacts } from "./cleanup.ts"
import { goneLaneMove, laneSessionsIn, moveLaneHome, removalTargets, unprovenRemoval } from "./lane-move.ts"

type Row = { id: string; parentID?: string; directory: string }

// An in-memory session store behind the three client calls the module uses.
function store(rows: Row[], fail: { move?: Set<string>; list?: boolean; get?: Set<string> } = {}) {
  const moves: Array<{ sessionID: string; directory: string }> = []
  const lists: string[] = []
  const client = {
    list: async (query: { parentID: string }) => {
      lists.push(query.parentID)
      if (fail.list) throw new Error("list down")
      return { data: rows.filter((row) => row.parentID === query.parentID).map((row) => ({ id: row.id })) }
    },
    get: async (input: { sessionID: string }) => {
      if (fail.get?.has(input.sessionID)) throw new Error("Location not found")
      const row = rows.find((candidate) => candidate.id === input.sessionID)
      if (row === undefined) throw Object.assign(new Error("Session not found"), { name: "SessionNotFoundError", sessionID: input.sessionID })
      return { id: row.id, location: { directory: row.directory } }
    },
    move: async (input: { sessionID: string; directory: string }) => {
      moves.push(input)
      if (fail.move?.has(input.sessionID)) throw new Error("host refused")
    },
  }
  return { client, moves, lists }
}

describe("laneSessionsIn", () => {
  test("keeps the lane's sessions that sit in the worktree, including nested ones", async () => {
    const s = store([
      { id: "root", directory: "/w/lane" },
      { id: "kid", parentID: "root", directory: "/w/lane/sub" },
      { id: "grandkid", parentID: "kid", directory: "/w/lane" },
    ])
    expect(await laneSessionsIn(s.client, ["root"], ["/w/lane"])).toEqual({ ids: ["root", "kid", "grandkid"], complete: true, problems: [] })
  })

  test("leaves out a lane session that sits elsewhere, and lists only below the given roots", async () => {
    const s = store([
      { id: "lead", directory: "/repo" },
      { id: "mine", parentID: "lead", directory: "/w/lane" },
      { id: "other-lane", parentID: "lead", directory: "/w/other" },
      { id: "sibling-dir", directory: "/w/lane-two" },
    ])
    const lane = await laneSessionsIn(s.client, ["lead"], ["/w/lane"])
    expect(lane.ids).toEqual(["mine"])
    expect(s.lists).toEqual(["lead", "mine", "other-lane"])
  })

  test("a failed listing is reported as incomplete", async () => {
    const s = store([{ id: "root", directory: "/w/lane" }], { list: true })
    expect(await laneSessionsIn(s.client, ["root"], ["/w/lane"])).toEqual({ ids: ["root"], complete: false, problems: [] })
  })
})

describe("laneSessionsIn: a session that cannot be read", () => {
  test("one that does not exist is dropped without a problem", async () => {
    // Listed by its parent, then gone before it is read.
    const s = store([{ id: "root", directory: "/w/lane" }])
    const list = s.client.list
    s.client.list = async (query) => (query.parentID === "root" ? { data: [{ id: "ghost" }] } : list(query))
    expect(await laneSessionsIn(s.client, ["root"], ["/w/lane"])).toEqual({ ids: ["root"], complete: true, problems: [] })
  })

  test("any other read failure keeps the lane incomplete and names the session and the reason", async () => {
    const s = store(
      [
        { id: "root", directory: "/w/lane" },
        { id: "kid", parentID: "root", directory: "/w/lane" },
      ],
      { get: new Set(["kid"]) },
    )
    const lane = await laneSessionsIn(s.client, ["root"], ["/w/lane"])
    expect(lane.ids).toEqual(["root"])
    expect(lane.complete).toBe(false)
    expect(lane.problems).toHaveLength(1)
    expect(lane.problems[0]).toContain("kid")
    expect(lane.problems[0]).toContain("Location not found")
  })

  test("a location named by any of the given forms of the worktree counts as inside", async () => {
    const s = store([{ id: "root", directory: "/private/w/lane/sub" }])
    expect((await laneSessionsIn(s.client, ["root"], ["/w/lane", "/private/w/lane"])).ids).toEqual(["root"])
  })
})

describe("moveLaneHome", () => {
  test("carries the lane's read problems into the notes", async () => {
    const s = store([])
    const notes = await moveLaneHome(s.client, { ids: [], complete: false, problems: ["session kid could not be read: Location not found"] }, "/repo")
    expect(notes).toContain("session kid could not be read: Location not found")
  })

  test("moves each session to the destination and reports nothing when all move", async () => {
    const s = store([])
    expect(await moveLaneHome(s.client, { ids: ["a", "b"], complete: true, problems: [] }, "/repo")).toEqual([])
    expect(s.moves).toEqual([
      { sessionID: "a", directory: "/repo" },
      { sessionID: "b", directory: "/repo" },
    ])
  })

  test("reports a failed move with its reason and still moves the rest", async () => {
    const s = store([], { move: new Set(["a"]) })
    const notes = await moveLaneHome(s.client, { ids: ["a", "b"], complete: true, problems: [] }, "/repo")
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("session a")
    expect(notes[0]).toContain("host refused")
    expect(s.moves.map((move) => move.sessionID)).toEqual(["a", "b"])
  })

  test("reports an incomplete lane listing", async () => {
    const s = store([])
    const notes = await moveLaneHome(s.client, { ids: [], complete: false, problems: [] }, "/repo")
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("incompletely")
  })
})

describe("unprovenRemoval", () => {
  const facts = (registration: Absence, pathGone: Absence): RemovalFacts => ({
    ok: true,
    worktreeRemoved: true,
    registration,
    pathGone,
    localAbsence: "unknown",
    localRefPlan: "absent",
    localRefDeleted: false,
    executionDir: "/repo",
    physicalTarget: "/real/w/lane",
    unfinished: [],
  })

  test("records the lane roots and spellings of a removal whose absence went unproven, with the physical worktree it verified", () => {
    expect(unprovenRemoval(facts("unknown", "absent"), "/w/lane", ["root"], ["/w/lane", "/real/w/lane"], 7)).toEqual({
      worktree: "/w/lane",
      physicalTarget: "/real/w/lane",
      roots: ["root"],
      worktrees: ["/w/lane", "/real/w/lane"],
      removedAt: 7,
    })
    expect(unprovenRemoval(facts("absent", "present"), "/w/lane", ["root"], [], 7)?.worktrees).toEqual(["/w/lane"])
  })

  test("records nothing for a proven absence, whose move follows the removal, or for a removal that never ran", () => {
    expect(unprovenRemoval(facts("absent", "absent"), "/w/lane", ["root"], ["/w/lane"], 7)).toBeUndefined()
    expect(unprovenRemoval({ ok: false, reason: "held" }, "/w/lane", ["root"], ["/w/lane"], 7)).toBeUndefined()
  })
})

describe("removalTargets", () => {
  test("the receipt's path, the verified physical worktree and every recorded spelling, once each", () => {
    const value: RemovalRecord = { worktree: "/alias/lane", physicalTarget: "/real/lane", roots: ["root"], worktrees: ["/alias/lane", "/real/lane", "/other/lane"], removedAt: 7 }
    expect(removalTargets("/alias/lane", value)).toEqual(["/alias/lane", "/real/lane", "/other/lane"])
  })
})

describe("goneLaneMove", () => {
  const value: RemovalRecord = { worktree: "/w/lane", physicalTarget: "/w/lane", roots: ["root"], worktrees: ["/w/lane"], removedAt: 7 }
  const record = { kind: "present" as const, value }

  test("moves the recorded lane once the worktree is proven gone", () => {
    expect(goneLaneMove("/w/lane", record, "absent")).toEqual({ action: "move", roots: ["root"], worktrees: ["/w/lane"] })
  })

  test("keeps the record while the absence is unproven or the record cannot be read", () => {
    expect(goneLaneMove("/w/lane", record, "present")).toMatchObject({ action: "keep", reason: expect.stringContaining("not proven gone") })
    expect(goneLaneMove("/w/lane", record, "unknown").action).toBe("keep")
    expect(goneLaneMove("/w/lane", { kind: "unreadable", reason: "bad json" }, "absent")).toMatchObject({ action: "keep", reason: expect.stringContaining("bad json") })
  })

  test("without a recorded removal nothing moves, and the reason says so", () => {
    expect(goneLaneMove("/w/lane", { kind: "missing" }, "absent")).toMatchObject({ action: "none", reason: expect.stringContaining("no removal of /w/lane") })
  })
})
