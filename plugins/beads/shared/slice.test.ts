import { describe, expect, test } from "bun:test"
import type { BdRunResult } from "../opencode/src/gate-admission.ts"
import { runSlice, type SliceDeps, validTagRef } from "./slice.ts"

const CLEAN = [
  { id: "e", issue_type: "epic", status: "open", labels: ["rc.2", "release:1.0.0"] },
  { id: "a", issue_type: "task", status: "closed", labels: ["rc.1", "release:1.0.0"], parent: "e" },
  { id: "b", issue_type: "bug", status: "open", labels: ["rc.2", "release:1.0.0"], parent: "e" },
  {
    id: "c1",
    issue_type: "task",
    status: "closed",
    labels: ["release:1.0.0"],
    metadata: { release_cut: "rc.1" },
    dependencies: [{ issue_id: "c1", depends_on_id: "a", type: "blocks" }],
  },
  {
    id: "c2",
    issue_type: "task",
    status: "open",
    labels: ["release:1.0.0"],
    metadata: { release_cut: "rc.2" },
    dependencies: [
      { issue_id: "c2", depends_on_id: "c1", type: "blocks" },
      { issue_id: "c2", depends_on_id: "e", type: "blocks" },
      { issue_id: "c2", depends_on_id: "b", type: "blocks" },
    ],
  },
  {
    id: "cf",
    issue_type: "task",
    status: "open",
    labels: ["release:1.0.0"],
    metadata: { release_cut: "final" },
    dependencies: [{ issue_id: "cf", depends_on_id: "c2", type: "blocks" }],
  },
]

type Fake = SliceDeps & { calls: string[][]; authorized: string[][]; locked: number[] }

/**
 * A ledger answering from `list`, enveloped as the plugin's bd runner asks; writes succeed unless `fail` names one.
 * `afterApproval` is the list bd answers once the host has approved, as if the ledger changed meanwhile.
 */
function fake(options: { model?: string; list?: unknown[]; afterApproval?: unknown[]; fail?: string; tags?: string; tagPrefix?: string; afterApprovalPrefix?: string; exclusive?: boolean } = {}): Fake {
  const calls: string[][] = []
  const authorized: string[][] = []
  const locked: number[] = []
  const envelope = (data: unknown): BdRunResult => ({ output: JSON.stringify({ schema_version: 1, data }) })
  return {
    calls,
    authorized,
    locked,
    bd: async (args) => {
      calls.push(args)
      if (args[0] === "config" && args[1] === "list") {
        const map: Record<string, string> = { "release.model": options.model ?? "rc", "release.current": "1.0.0" }
        const prefix = authorized.length > 0 && options.afterApprovalPrefix !== undefined ? options.afterApprovalPrefix : options.tagPrefix
        if (prefix !== undefined) map["release.tag_prefix"] = prefix
        return envelope(map)
      }
      if (args[0] === "config") {
        const key = args[2]
        return envelope({ key, value: key === "release.model" ? (options.model ?? "rc") : "1.0.0" })
      }
      if (args[0] === "list")
        return envelope(authorized.length > 0 && options.afterApproval !== undefined ? options.afterApproval : (options.list ?? CLEAN))
      if (options.fail !== undefined && args.join(" ").startsWith(options.fail)) return { failure: "bd exited with code 1: boom" }
      return { output: "" }
    },
    git: async (args) => {
      calls.push(["git", ...args])
      return { output: options.tags ?? "" }
    },
    authorize: async (_action, beads, commands) => {
      authorized.push([...beads, ...commands])
    },
    ...(options.exclusive === true
      ? {
          exclusive: async (work) => {
            locked.push(calls.length)
            const value = await work()
            locked.push(calls.length)
            return { kind: "done", value }
          },
        }
      : {}),
  }
}

const writes = (deps: Fake) => deps.calls.filter((call) => !["config", "list", "git"].includes(call[0] ?? ""))

describe("beads_slice", () => {
  test("refuses every action unless release.model is rc", async () => {
    for (const input of [{ action: "check" }, { action: "move", id: "b", to: "rc.1" }, { action: "cut", slice: "rc.2" }]) {
      const deps = fake({ model: "semver" })
      const result = await runSlice(input, deps)
      expect(result.metadata).toEqual(expect.objectContaining({ ok: false, error: expect.stringContaining("does not use release slices") }))
      expect(writes(deps)).toEqual([])
    }
  })

  test("check reads the ledger once and returns findings", async () => {
    const deps = fake()
    const result = await runSlice({ action: "check" }, deps)
    expect(result.metadata).toEqual({ ok: true, action: "check", findings: [], note: "0 finding(s)" })
    expect(deps.calls).toContainEqual(["list", "--all", "--json", "--limit", "0"])
    expect(writes(deps)).toEqual([])
  })

  test("rejects a bad action and bad move input", async () => {
    expect((await runSlice({ action: "nope" }, fake())).metadata.ok).toBe(false)
    expect((await runSlice({ action: "move", id: "b", to: "rc1" }, fake())).metadata.error).toContain("rc.N or backlog")
  })

  test("move asks the host, then runs the writes in order", async () => {
    const deps = fake()
    const result = await runSlice({ action: "move", id: "b", to: "backlog" }, deps)
    expect(result.metadata.ok).toBe(true)
    expect(writes(deps)).toEqual([
      ["label", "remove", "b", "rc.2,release:1.0.0"],
      ["label", "add", "b", "release:backlog"],
      ["dep", "remove", "c2", "b"],
    ])
    expect(deps.authorized).toEqual([["b", "c2", "bd label remove b rc.2,release:1.0.0", "bd label add b release:backlog", "bd dep remove c2 b"]])
  })

  test("move with raiseEpic asks once for every bead it changes and names the bead whose write fails", async () => {
    const list = [...CLEAN, { id: "c3", issue_type: "task", status: "open", labels: ["release:1.0.0"], metadata: { release_cut: "rc.3" } }]
    const deps = fake({ list, fail: "label add b" })
    const result = await runSlice({ action: "move", id: "b", to: "rc.3", raiseEpic: true }, deps)
    expect(deps.authorized.map((entry) => entry.filter((item) => !item.startsWith("bd ")))).toEqual([["e", "c2", "c3", "b"]])
    expect(result.metadata).toEqual(
      expect.objectContaining({
        ok: false,
        failedBead: "b",
        error: "write to b failed: bd label add b rc.3: bd exited with code 1: boom",
        ran: ["bd label remove e rc.2", "bd label add e rc.3", "bd dep remove c2 e", "bd dep add c3 e", "bd label remove b rc.2"],
        repair: ["bd show b --json", "bd dep list b --direction up --json", "bd label add b rc.3", "bd dep remove c2 b", "bd dep add c3 b"],
      }),
    )
  })

  test("move writes nothing when the ledger changed after approval", async () => {
    const moved = CLEAN.map((item) => (item.id === "b" ? { ...item, labels: ["release:backlog"] } : item))
    const deps = fake({ afterApproval: moved })
    const result = await runSlice({ action: "move", id: "b", to: "backlog" }, deps)
    expect(result.metadata.error).toContain("the ledger changed after approval")
    expect(writes(deps)).toEqual([])
  })

  test("move stops at the first failed write and returns the repair commands", async () => {
    const deps = fake({ fail: "label add" })
    const result = await runSlice({ action: "move", id: "b", to: "backlog" }, deps)
    expect(result.metadata).toEqual(
      expect.objectContaining({
        ok: false,
        ran: ["bd label remove b rc.2,release:1.0.0"],
        failed: "bd label add b release:backlog",
        failedBead: "b",
        remaining: ["bd label add b release:backlog", "bd dep remove c2 b"],
        repair: ["bd show b --json", "bd dep list b --direction up --json", "bd label add b release:backlog", "bd dep remove c2 b"],
      }),
    )
    expect(writes(deps)).toHaveLength(2)
  })

  test("move refuses a target later than the epic, with no write", async () => {
    const list = [...CLEAN, { id: "c3", issue_type: "task", status: "open", labels: ["release:1.0.0"], metadata: { release_cut: "rc.3" } }]
    const deps = fake({ list })
    const result = await runSlice({ action: "move", id: "b", to: "rc.3" }, deps)
    expect(result.metadata.error).toContain("later than the slice of epic e")
    expect(writes(deps)).toEqual([])
  })

  test("cut without a tag reports readiness only", async () => {
    const deps = fake()
    const result = await runSlice({ action: "cut", slice: "rc.2" }, deps)
    expect(result.metadata).toEqual(
      expect.objectContaining({ ok: false, readiness: expect.objectContaining({ blockers: ["open scope beads: e, b"] }) }),
    )
    expect(deps.calls.some((call) => call[0] === "git")).toBe(false)
  })

  const closedList = CLEAN.map((item) => (["e", "b"].includes(item.id) ? { ...item, status: "closed" } : item))

  test("cut with a tag refuses when the slice is not ready, before git", async () => {
    const deps = fake()
    const result = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, deps)
    expect(result.metadata.error).toContain("not ready")
    expect(deps.calls.some((call) => call[0] === "git")).toBe(false)
  })

  test("cut refuses a tag missing on origin", async () => {
    const deps = fake({ list: closedList })
    const result = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, deps)
    expect(result.metadata.error).toContain("not on origin")
    expect(deps.calls).toContainEqual(["git", "ls-remote", "--tags", "origin", "refs/tags/v1.0.0-rc.2"])
    expect(writes(deps)).toEqual([])
  })

  test("cut records the tag and url, then closes the cut bead", async () => {
    const deps = fake({ list: closedList, tags: "abc123\trefs/tags/v1.0.0-rc.2\n" })
    const result = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, deps)
    expect(result.metadata.ok).toBe(true)
    expect(writes(deps)).toEqual([
      ["update", "c2", "--set-metadata", "tag=v1.0.0-rc.2", "--set-metadata", "url=https://example.test/r"],
      ["close", "c2", "--reason", "Cut v1.0.0-rc.2, released at https://example.test/r"],
    ])
    expect(deps.authorized[0]?.[0]).toBe("c2")
  })

  test("cut refuses a tag that does not name the slice of release.current", async () => {
    const deps = fake({ list: closedList, tags: "abc123\trefs/tags/v9.9.9\n" })
    const result = await runSlice({ action: "cut", slice: "rc.2", tag: "v9.9.9", url: "https://example.test/r" }, deps)
    expect(result.metadata.error).toBe("tag must be v1.0.0-rc.2 for this cut, not v9.9.9")
    expect(deps.calls.some((call) => call[0] === "git")).toBe(false)
    expect(writes(deps)).toEqual([])
  })

  test("cut with release.tag_prefix accepts the prefixed tag and refuses the default one", async () => {
    const tagPrefix = "rc/v"
    const ok = fake({ list: closedList, tagPrefix, tags: "abc123\trefs/tags/rc/v1.0.0-rc.2\n" })
    const accepted = await runSlice({ action: "cut", slice: "rc.2", tag: "rc/v1.0.0-rc.2", url: "https://example.test/r" }, ok)
    expect(accepted.metadata.ok).toBe(true)
    const bad = fake({ list: closedList, tagPrefix, tags: "abc123\trefs/tags/v1.0.0-rc.2\n" })
    const refused = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, bad)
    expect(refused.metadata.error).toBe("tag must be rc/v1.0.0-rc.2 for this cut, not v1.0.0-rc.2")
    expect(writes(bad)).toEqual([])
  })

  test("cut checks readiness again after the remote lookup and approval, and writes nothing when it no longer holds", async () => {
    const reopened = closedList.map((item) => (item.id === "b" ? { ...item, status: "open" } : item))
    const deps = fake({ list: closedList, afterApproval: reopened, tags: "abc123\trefs/tags/v1.0.0-rc.2\n" })
    const result = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, deps)
    expect(result.metadata).toEqual(
      expect.objectContaining({ ok: false, readiness: expect.objectContaining({ blockers: ["open scope beads: b"] }) }),
    )
    expect(deps.authorized).toHaveLength(1)
    expect(writes(deps)).toEqual([])
  })

  test("cut refuses when release.tag_prefix changes during approval", async () => {
    const deps = fake({ list: closedList, tagPrefix: "rc/v", afterApprovalPrefix: "v", exclusive: true, tags: "abc123\trefs/tags/rc/v1.0.0-rc.2\n" })
    const result = await runSlice({ action: "cut", slice: "rc.2", tag: "rc/v1.0.0-rc.2", url: "https://example.test/r" }, deps)
    expect(result.metadata.ok).toBe(false)
    expect(result.metadata.error).toContain("release.tag_prefix changed after approval")
    const [start, end] = deps.locked
    const prefixReads = deps.calls.map((call, index) => (call[0] === "config" && call[1] === "list" ? index : -1)).filter((index) => index >= 0)
    expect(prefixReads).toHaveLength(2)
    expect(prefixReads[1]).toBeGreaterThanOrEqual(start ?? Infinity)
    expect(prefixReads[1]).toBeLessThan(end ?? -1)
    expect(prefixReads[0]).toBeLessThan(start ?? -1)
    expect(deps.authorized).toHaveLength(1)
    expect(writes(deps)).toEqual([])
  })

  test("cut uses the default v prefix only when release.tag_prefix is absent, and rejects a present empty value", async () => {
    const absent = fake({ list: closedList, tags: "abc123\trefs/tags/v1.0.0-rc.2\n" })
    expect((await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, absent)).metadata.ok).toBe(true)
    const empty = fake({ list: closedList, tagPrefix: "", tags: "abc123\trefs/tags/v1.0.0-rc.2\n" })
    const result = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, empty)
    expect(result.metadata.ok).toBe(false)
    expect(result.metadata.error).toContain("release.tag_prefix")
    expect(empty.calls.some((call) => call[0] === "git")).toBe(false)
    expect(writes(empty)).toEqual([])
    const emptyAfter = fake({ list: closedList, tagPrefix: "v", afterApprovalPrefix: "", exclusive: true, tags: "abc123\trefs/tags/v1.0.0-rc.2\n" })
    const raced = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, emptyAfter)
    expect(raced.metadata.ok).toBe(false)
    expect(raced.metadata.error).toContain("release.tag_prefix")
    expect(writes(emptyAfter)).toEqual([])
  })

  test("cut rejects a blank, whitespace or malformed release.tag_prefix by naming the key, and accepts rc/v", async () => {
    for (const tagPrefix of [" ", "  ", "rc//v", "-v", "a..b", "x y"]) {
      const deps = fake({ list: closedList, tagPrefix, tags: "" })
      const result = await runSlice({ action: "cut", slice: "rc.2", tag: "v1.0.0-rc.2", url: "https://example.test/r" }, deps)
      expect(result.metadata.ok).toBe(false)
      expect(result.metadata.error).toContain("release.tag_prefix")
      expect(deps.calls.some((call) => call[0] === "git")).toBe(false)
      expect(writes(deps)).toEqual([])
    }
    const ok = fake({ list: closedList, tagPrefix: "rc/v", tags: "abc123\trefs/tags/rc/v1.0.0-rc.2\n" })
    expect((await runSlice({ action: "cut", slice: "rc.2", tag: "rc/v1.0.0-rc.2", url: "https://example.test/r" }, ok)).metadata.ok).toBe(true)
  })

  test("validTagRef follows git check-ref-format", () => {
    for (const good of ["v1.0.0-rc.2", "rc/v1.0.0", "a+b/c"]) expect(validTagRef(good)).toBe(true)
    for (const bad of ["", "rc//v1", "a..b", "a/.b", "a.lock/b", "a/", "a.", "a b", "a~b", "a@{b", "a:b"]) expect(validTagRef(bad)).toBe(false)
  })

  test("cut validates its input", async () => {
    expect((await runSlice({ action: "cut", slice: "rc2" }, fake())).metadata.error).toContain("rc.N or final")
    expect((await runSlice({ action: "cut", slice: "rc.2", tag: "v1" }, fake())).metadata.error).toContain("together")
    expect((await runSlice({ action: "cut", slice: "rc.2", tag: "-x", url: "https://a" }, fake())).metadata.error).toContain("tag")
    expect((await runSlice({ action: "cut", slice: "rc.2", tag: "v1", url: "ftp://a" }, fake())).metadata.error).toContain("url")
  })

  test("a host refusal propagates and nothing is written", async () => {
    const deps = fake()
    deps.authorize = async () => {
      throw new Error("denied")
    }
    await expect(runSlice({ action: "move", id: "b", to: "backlog" }, deps)).rejects.toThrow("denied")
    expect(writes(deps)).toEqual([])
  })
})
