import { describe, expect, test } from "bun:test"
import { actorHost, agentActor, legacyActor, legacyReassignHint } from "@srobroek/opencode-lib/beads-host"
import { piActor } from "../../shared/pi-session.ts"
import { claudeActor, claudeDecision } from "./claude-hook.ts"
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
})

describe("the guarded reassign hint for a refused close or heartbeat", () => {
  const actor = "pi/pace/s1"
  const legacy = "pi/s1"
  const move = (id: string, bd = "bd") => `${bd} update ${id} -a ${actor} --if-assignee ${legacy} --if-status in_progress`
  const close = (id: string, holder: string, caller = actor) =>
    `cannot close ${id}: assignee is "${holder}", actor is "${caller}"; reclaim or use --force to override`
  const heartbeat = (id: string, holder: string) => `Error: heartbeat ${id}: issue already claimed by ${holder}`
  const heartbeatJson = (id: string, holder: string) =>
    JSON.stringify({ error: `heartbeat ${id}: issue already claimed by ${holder}`, schema_version: 1 }, null, 2)
  const hint = (command: string, output: string, over: { failed?: boolean; actor?: string } = {}) =>
    legacyReassignHint({ command, output, failed: over.failed ?? true, actor: "actor" in over ? over.actor : actor, host: "pace" })

  test("a close refused over this session's own legacy actor shows the guarded move and the instruction", () => {
    expect(hint("bd close proj-1 --reason done", close("proj-1", legacy))).toBe(
      `${move("proj-1")}\nThis claim was made by this session before actors named the host. Run the command above to move it, then retry. Do not work around this with a different BD_ACTOR; ask the user for permission if you are unsure.`,
    )
  })

  test("a heartbeat refused over this session's own legacy actor shows the same move, in text and in JSON", () => {
    expect(hint("bd heartbeat proj-2", heartbeat("proj-2", legacy))).toStartWith(`${move("proj-2")}\n`)
    expect(hint("bd heartbeat proj-2 --json", heartbeatJson("proj-2", legacy))).toStartWith(`${move("proj-2")}\n`)
  })

  test("a refusal naming only part of the holder gets no hint", () => {
    expect(hint("bd heartbeat proj-2", heartbeat("proj-2", `${legacy} backup`))).toBeUndefined()
    expect(hint("bd heartbeat proj-2 --json", heartbeatJson("proj-2", `${legacy} backup`))).toBeUndefined()
    expect(hint("bd close proj-1", close("proj-1", `${legacy} backup`))).toBeUndefined()
  })

  test("each refused bead of one close gets one command", () => {
    const output = [close("proj-1", legacy), close("proj-3", legacy)].join("\n")
    const lines = (hint("bd close proj-1 proj-3", output) ?? "").split("\n")
    expect(lines.slice(0, 2)).toEqual([move("proj-1"), move("proj-3")])
    expect(lines).toHaveLength(3)
  })

  test("another holder, another session's legacy actor, or another caller gets no hint", () => {
    expect(hint("bd close proj-1", close("proj-1", "pi/other"))).toBeUndefined()
    expect(hint("bd close proj-1", close("proj-1", "pi/s2"))).toBeUndefined()
    expect(hint("bd heartbeat proj-1", heartbeat("proj-1", "pi/s2"))).toBeUndefined()
    expect(hint("bd close proj-1", close("proj-1", legacy, "pi/pace/s2"))).toBeUndefined()
  })

  test("an unrelated error, an actor without a legacy form, or no actor gets no hint", () => {
    expect(hint("bd close nope-1", 'Error: resolving ID nope-1: no issue found matching "nope-1"')).toBeUndefined()
    expect(hint("bd close proj-1", close("proj-1", legacy), { actor: "pi/s1" })).toBeUndefined()
    expect(hint("bd close proj-1", close("proj-1", legacy), { actor: "pi/other/s1" })).toBeUndefined()
    expect(hint("bd close proj-1", close("proj-1", legacy), { actor: undefined })).toBeUndefined()
  })

  test("a command that succeeded gets no hint even when it prints a refusal", () => {
    expect(hint("bd close proj-1", close("proj-1", legacy), { failed: false })).toBeUndefined()
  })

  test("a read-only command, another verb or another bead gets no hint", () => {
    const output = close("proj-1", legacy)
    expect(hint("bd show proj-1", output)).toBeUndefined()
    expect(hint("cat notes.txt", output)).toBeUndefined()
    expect(hint("bd heartbeat proj-1", output)).toBeUndefined()
    expect(hint("bd close proj-9", output)).toBeUndefined()
    expect(hint("echo 'bd close proj-1'", output)).toBeUndefined()
  })

  test("the move repeats the ledger the refused command chose", () => {
    const output = close("proj-1", legacy)
    expect(hint("bd --db /a/b/.beads close proj-1", output)).toStartWith(`${move("proj-1", "bd --db /a/b/.beads")}\n`)
    expect(hint("bd --database other close proj-1", output)).toStartWith(`${move("proj-1", "bd --database other")}\n`)
    expect(hint("bd -C /a/b close proj-1", output)).toStartWith(`${move("proj-1", "bd -C /a/b")}\n`)
    expect(hint("bd --directory=/a/b close proj-1", output)).toStartWith(`${move("proj-1", "bd --directory=/a/b")}\n`)
    expect(hint("bd --global close proj-1", output)).toStartWith(`${move("proj-1", "bd --global")}\n`)
    expect(hint("BEADS_DIR=/a/b/.beads bd close proj-1", output)).toStartWith(`${move("proj-1", "BEADS_DIR=/a/b/.beads bd")}\n`)
    expect(hint('BEADS_DIR="/a b/.beads" bd heartbeat proj-1', heartbeat("proj-1", legacy))).toStartWith(
      `${move("proj-1", "BEADS_DIR='/a b/.beads' bd")}\n`,
    )
  })

  test("a command whose ledger or actor cannot be copied gets no hint", () => {
    const output = close("proj-1", legacy)
    expect(hint("bd --db $LEDGER close proj-1", output)).toBeUndefined()
    expect(hint("bd -C ~/work close proj-1", output)).toBeUndefined()
    expect(hint("BEADS_DIR=$(pwd)/.beads bd close proj-1", output)).toBeUndefined()
    expect(hint("BEADS_DB=/x bd close proj-1", output)).toBeUndefined()
    expect(hint("BD_ACTOR=other bd heartbeat proj-1", heartbeat("proj-1", legacy))).toBeUndefined()
    expect(hint("bd --actor other heartbeat proj-1", heartbeat("proj-1", legacy))).toBeUndefined()
  })

  test("a command with anything around the one bd call gets no hint", () => {
    const output = close("proj-1", legacy)
    expect(hint("cd /a/b && bd close proj-1", output)).toBeUndefined()
    expect(hint("export BEADS_DIR=/a/b/.beads; bd close proj-1", output)).toBeUndefined()
    expect(hint("bd close proj-1 | tee log", output)).toBeUndefined()
    expect(hint("env BEADS_DIR=/a bd close proj-1", output)).toBeUndefined()
  })

  test("an id or actor with shell metacharacters is quoted in the command", () => {
    const odd = "pi/pace/s 1"
    const text = legacyReassignHint({ command: "bd close proj-1", output: close("proj-1", "pi/s 1", odd), failed: true, actor: odd, host: "pace" })
    expect(text).toStartWith("bd update proj-1 -a 'pi/pace/s 1' --if-assignee 'pi/s 1' --if-status in_progress\n")
  })

  const claimJson = (id: string, holder: string) =>
    JSON.stringify({ error: "1 of 1 issues failed to update", failed: [{ id, error: `updating issue: issue already claimed by ${holder}` }], schema_version: 1 })
  const claimText = (id: string, holder: string) => `Error updating ${id}: updating issue: issue already claimed by ${holder}`

  test("a refused bd update --claim or bd claim over this session's own legacy actor shows the same move", () => {
    expect(hint("bd update proj-1 --claim", claimText("proj-1", legacy))).toStartWith(`${move("proj-1")}\n`)
    expect(hint("bd update proj-1 --claim --json", claimJson("proj-1", legacy))).toStartWith(`${move("proj-1")}\n`)
    expect(hint("bd --db /a/.beads update proj-1 --claim", claimText("proj-1", legacy))).toStartWith(`${move("proj-1", "bd --db /a/.beads")}\n`)
    expect(hint("bd update proj-1 --claim --db /x/.beads", claimText("proj-1", legacy))).toStartWith(`${move("proj-1", "bd --db /x/.beads")}\n`)
    expect(hint("bd update proj-1 --claim --database=/x/.beads", claimText("proj-1", legacy))).toStartWith(`${move("proj-1", "bd --database=/x/.beads")}\n`)
    expect(hint("bd claim proj-1", "Error: issue already claimed by pi/s1")).toStartWith(`${move("proj-1")}\n`)
    expect(hint("bd claim proj-1 --json", claimJson("proj-1", legacy))).toStartWith(`${move("proj-1")}\n`)
  })

  test("a refused claim held by another actor, another bead, or an update that is no claim gets no hint", () => {
    expect(hint("bd update proj-1 --claim", claimText("proj-1", "pi/s2"))).toBeUndefined()
    expect(hint("bd update proj-1 --claim", claimText("proj-1", `${legacy} backup`))).toBeUndefined()
    expect(hint("bd update proj-1 --claim --json", claimJson("proj-1", "pi/s2"))).toBeUndefined()
    expect(hint("bd update proj-9 --claim", claimText("proj-1", legacy))).toBeUndefined()
    expect(hint("bd update proj-1 --status open", claimText("proj-1", legacy))).toBeUndefined()
    expect(hint("bd update proj-1 --claim", claimText("proj-1", legacy), { failed: false })).toBeUndefined()
    expect(hint("bd --actor x update proj-1 --claim", claimText("proj-1", legacy))).toBeUndefined()
    expect(hint("bd update proj-1 --claim --actor other", claimText("proj-1", legacy))).toBeUndefined()
    expect(hint("bd update proj-1 --claim --actor=other", claimText("proj-1", legacy))).toBeUndefined()
    expect(hint("bd close proj-1 --actor other", close("proj-1", legacy, actor))).toBeUndefined()
  })
})
