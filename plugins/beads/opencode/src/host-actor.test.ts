import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { actorHost, agentActor, legacyActor } from "@srobroek/opencode-lib/beads-host"
import { piActor } from "../../shared/pi-session.ts"
import { claudeActor, claudeDecision, migrateResumedSubagentClaims } from "./claude-hook.ts"
import type { BdRun } from "./gate-admission.ts"
import { type ReconcileScope, reconcileHeld, withStores } from "./reconcile.ts"

describe("host-qualified actors", () => {
  test("the host is BEADS_NODE_ID, else the process's own, else the short hostname, else unknown", () => {
    const own = process.env.BEADS_NODE_ID
    try {
      expect(actorHost({ BEADS_NODE_ID: "pace" }, () => "dev.example.com")).toBe("pace")
      expect(actorHost({}, () => "x")).toBe(own as string)
      delete process.env.BEADS_NODE_ID
      expect(actorHost({}, () => "dev-dsk.us-east-1.amazon.com")).toBe("dev-dsk")
      expect(actorHost({ BEADS_NODE_ID: " " }, () => "")).toBe("unknown")
      expect(actorHost({ BEADS_NODE_ID: "my host/1" }, () => "x")).toBe("my_host_1")
      expect(
        actorHost({}, () => {
          throw new Error("no hostname")
        }),
      ).toBe("unknown")
    } finally {
      process.env.BEADS_NODE_ID = own
    }
  })

  test("every harness puts the host right after its own name", () => {
    expect(piActor(["root", "child"], "pace")).toBe("pi/pace/root/child")
    expect(agentActor({ sessionID: "s2", parentID: "s1", rootID: "s1", agent: "coder" }, "pace")).toBe("opencode/pace/s1/coder/s2")
    expect(claudeActor({ session_id: "s", agent_type: "explore", agent_id: "a" } as never, "pace")).toBe("claude/pace/s/explore/a")
  })

  test("the Claude hook names the host of the environment it was given", async () => {
    const out = await claudeDecision(
      { tool_name: "Bash", tool_input: { command: "bd show p-1" }, session_id: "s", agent_type: "explore", agent_id: "a" } as never,
      { env: { PATH: process.env.PATH, BEADS_NODE_ID: "pace" }, budgetMs: 2_000 },
    )
    expect(JSON.stringify(out)).toContain("BD_ACTOR='claude/pace/s/explore/a'")
  })

  test("only this machine's host segment is removed for the legacy actor", () => {
    expect(legacyActor("pi/pace/root/child", "pace")).toBe("pi/root/child")
    expect(legacyActor("pi/other/root/child", "pace")).toBeUndefined()
    expect(legacyActor("pi/root/child", "pace")).toBeUndefined()
    expect(legacyActor("pi/pace", "pace")).toBeUndefined()
  })
})

describe("a session resumed across the upgrade", () => {
  const actor = "opencode/pace/s1/coder/s2"
  const legacy = "opencode/s1/coder/s2"

  test("a scope stored under the legacy actor keeps its stores and the legacy actor", () => {
    const stored: ReconcileScope = { actor: legacy, stores: ["/a/.beads"] }
    expect(withStores(stored, actor, ["/b/.beads"], "pace")).toEqual({ actor, stores: ["/a/.beads", "/b/.beads"], legacy })
    // Another session's scope, or one from another host, is not inherited.
    expect(withStores({ actor: "opencode/s9/coder/s2", stores: ["/a/.beads"] }, actor, [], "pace")).toEqual({ actor, stores: [] })
    expect(withStores({ actor: "opencode/other/s1/coder/s2", stores: ["/a/.beads"] }, actor, [], "pace")).toEqual({ actor, stores: [] })
  })

  test("reconciliation lists and keeps claims under both actors, each with the holder bd names", async () => {
    const asked: string[] = []
    const run: BdRun = async (_cwd, args) => {
      const who = args[args.indexOf("--assignee") + 1] ?? ""
      asked.push(who)
      const rows = who === legacy ? [{ id: "p-1", assignee: legacy, status: "in_progress" }] : [{ id: "p-2", assignee: actor, status: "in_progress" }]
      return { output: JSON.stringify(rows) }
    }
    const found = await reconcileHeld({ actor, stores: ["/a/.beads"], legacy }, run, Date.now() + 5_000, {})
    expect(asked).toEqual([actor, legacy])
    expect(Object.values(found.claims)).toEqual([
      { id: "p-2", actor, store: "/a/.beads" },
      { id: "p-1", actor: legacy, store: "/a/.beads" },
    ])
  })

  test("a resumed Claude session moves its subagents' pre-upgrade claims this node granted at session start", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "beads-claude-resume-"))
    mkdirSync(join(cwd, ".beads"))
    const calls: string[][] = []
    const run: BdRun = async (_cwd, args) => {
      calls.push(args)
      const lease = { lease_expires_at: "2026-12-05T12:00:00Z" }
      const rows = [
        { id: "p-1", status: "in_progress", assignee: "claude/s/explore/a", lease_granted_node: "pace", ...lease },
        { id: "p-2", status: "in_progress", assignee: "claude/other/explore/a", lease_granted_node: "pace", ...lease },
        // The hook keeps no record of old actors, so a lease without a granting node stays.
        { id: "p-3", status: "in_progress", assignee: "claude/s/explore/b", ...lease },
      ]
      return { output: args[0] === "list" ? JSON.stringify(rows) : "" }
    }
    try {
      const env = { PATH: process.env.PATH, BEADS_NODE_ID: "pace" }
      const notice = await migrateResumedSubagentClaims({ source: "resume", session_id: "s" }, cwd, env, { run })
      expect(calls.slice(1)).toEqual([
        ["update", "p-1", "--assignee", "claude/pace/s/explore/a", "--if-assignee", "claude/s/explore/a", "--if-status", "in_progress"],
        ["heartbeat", "p-1"],
      ])
      expect(notice).toContain("moved p-1")
      expect(notice).toContain("p-3 stays with claude/s/explore/b")
      calls.length = 0
      expect(await migrateResumedSubagentClaims({ source: "startup", session_id: "s" }, cwd, env, { run })).toBeUndefined()
      expect(calls).toEqual([])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
