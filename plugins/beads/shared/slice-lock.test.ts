import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withEmbeddedWriteLock } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import type { BdRunResult } from "../opencode/src/gate-admission.ts"
import { runSlice, type SliceDeps } from "./slice.ts"

// Real lock files in a temp store; the slowest run measured under 1 s, 30 s leaves headroom (AGENTS.md).
setDefaultTimeout(30_000)

type Row = { id: string; issue_type: string; status: string; labels: string[]; metadata?: Record<string, string> }

/** An in-memory ledger that answers bd as the plugin's runner would; each write yields first, so two callers interleave. */
function memoryLedger() {
  const rows: Row[] = [
    { id: "e", issue_type: "epic", status: "open", labels: ["rc.2", "release:1.0.0"] },
    { id: "b", issue_type: "task", status: "open", labels: ["rc.1", "release:1.0.0"] },
    { id: "c1", issue_type: "task", status: "open", labels: ["release:1.0.0"], metadata: { release_cut: "rc.1" } },
    { id: "c2", issue_type: "task", status: "open", labels: ["release:1.0.0"], metadata: { release_cut: "rc.2" } },
    { id: "cf", issue_type: "task", status: "open", labels: ["release:1.0.0"], metadata: { release_cut: "final" } },
  ]
  const edges = [
    ["c1", "b"],
    ["c2", "c1"],
    ["c2", "e"],
    ["cf", "c2"],
  ]
  const parent = new Map([["b", "e"]])
  const row = (id: string | undefined): Row => rows.find((item) => item.id === id) as Row
  const bd = async (args: string[]): Promise<BdRunResult> => {
    const [verb, sub, a, b] = args
    if (verb === "config") return { output: JSON.stringify({ key: sub === "get" ? a : "", value: a === "release.model" ? "rc" : "1.0.0" }) }
    if (verb === "list") {
      const list = rows.map((item) => ({
        ...item,
        labels: [...item.labels],
        ...(parent.has(item.id) ? { parent: parent.get(item.id) } : {}),
        dependencies: edges.filter(([from]) => from === item.id).map(([from, to]) => ({ issue_id: from, depends_on_id: to, type: "blocks" })),
      }))
      return { output: JSON.stringify(list) }
    }
    await Bun.sleep(15)
    const labels = (b ?? "").split(",")
    if (verb === "label" && sub === "add") row(a).labels.push(...labels)
    else if (verb === "label" && sub === "remove") row(a).labels = row(a).labels.filter((label) => !labels.includes(label))
    else if (verb === "dep" && sub === "add") edges.push([a as string, b as string])
    else if (verb === "dep" && sub === "remove") edges.splice(edges.findIndex(([from, to]) => from === a && to === b), 1)
    return { output: "" }
  }
  return { rows, row, bd }
}

describe("beads_slice under the embedded write lock", () => {
  test("of two concurrent moves that conflict, the second revalidates after the first's writes and refuses", async () => {
    const root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-slice-lock-"))
    const store = join(root, ".beads")
    mkdirSync(store)
    writeFileSync(join(store, "metadata.json"), "{}")
    const env = { ...process.env, BEADS_DIR: store }
    const ledger = memoryLedger()
    const deps = (owner: string): SliceDeps => ({
      bd: ledger.bd,
      git: async () => ({ output: "" }),
      authorize: async () => {},
      exclusive: (work) => withEmbeddedWriteLock(root, owner, work, env),
    })
    try {
      // Each move is valid alone: b to rc.2 is not later than epic e (rc.2), e to rc.1 is not earlier than b (rc.1).
      const [child, epic] = await Promise.all([
        runSlice({ action: "move", id: "b", to: "rc.2" }, deps("child")),
        runSlice({ action: "move", id: "e", to: "rc.1" }, deps("epic")),
      ])
      const outcomes = [child.metadata, epic.metadata]
      expect(outcomes.filter((item) => item.ok)).toHaveLength(1)
      expect(outcomes.find((item) => !item.ok)).toEqual(
        expect.objectContaining({ error: expect.stringContaining("the ledger changed after approval; nothing was written") }),
      )
      // Whichever won, the child is never later than its epic.
      const childSlice = ledger.row("b").labels.find((label) => label.startsWith("rc."))
      const epicSlice = ledger.row("e").labels.find((label) => label.startsWith("rc."))
      expect(Number(childSlice?.slice(3)) <= Number(epicSlice?.slice(3))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a lock that cannot be taken writes nothing", async () => {
    const ledger = memoryLedger()
    const before = JSON.stringify(ledger.rows)
    const result = await runSlice(
      { action: "move", id: "b", to: "backlog" },
      {
        bd: ledger.bd,
        git: async () => ({ output: "" }),
        exclusive: async () => ({ kind: "failed", reason: "The Beads ledger is busy" }),
      },
    )
    expect(result.metadata).toEqual(expect.objectContaining({ ok: false, error: "The Beads ledger is busy; nothing was written" }))
    expect(JSON.stringify(ledger.rows)).toBe(before)
  })
})
