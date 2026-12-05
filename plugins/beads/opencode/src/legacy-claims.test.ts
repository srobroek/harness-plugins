/**
 * The resumed-session claim migration: which claims move (pure), how bd is driven (a fake run),
 * and, against the real bd CLI in temp stores, that a session resumed across the upgrade can close
 * its claim afterwards, that a claim another node granted or no record vouches for stays, that a
 * node id set only in bd's config counts, and that nothing takes a moved claim before its lease
 * is renewed. CI images without bd skip the real-bd cases.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scrubbedBeadsEnv } from "@srobroek/opencode-lib/testing"
import { actorCovers } from "../../shared/pi-session.ts"
import { type BdRun, holdStoreWrites, runBdResult } from "./gate-admission.ts"
import {
  effectiveNodeId,
  type LegacyEvidence,
  legacyMigrationNotice,
  migrateLegacyClaims,
  migrationSettled,
  planLegacyClaims,
  type StoreHold,
  withMovedClaims,
} from "./legacy-claims.ts"

// Each real-bd case inits a fresh embedded store and runs 10-20 bd calls: measured 23 s and 39 s on a loaded laptop.
setDefaultTimeout(180_000)

const actor = "pi/pace/root"
const tree: LegacyEvidence = { recorded: [], descendants: true }
const row = (id: string, assignee: string, extra: Record<string, unknown> = {}) => ({
  id,
  assignee,
  status: "in_progress",
  lease_expires_at: "2026-12-05T12:00:00Z",
  ...extra,
})
const ids = (claims: ReadonlyArray<{ id: string }>) => claims.map((claim) => claim.id)

describe("planLegacyClaims", () => {
  test("moves the session's own and its descendants' claims that bd says this node granted, keeping the descendant path", () => {
    const granted = { lease_granted_node: "pace" }
    const plan = planLegacyClaims([row("p-1", "pi/root", granted), row("p-2", "pi/root/child", granted)], actor, "pace", "pace", tree)
    expect(plan.moves).toEqual([
      { id: "p-1", from: "pi/root", to: "pi/pace/root" },
      { id: "p-2", from: "pi/root/child", to: "pi/pace/root/child" },
    ])
    expect(plan.refused).toEqual([])
    // Parent/child prefix matching holds for the moved actors.
    for (const move of plan.moves) expect(actorCovers(actor, move.to)).toBe(true)
  })

  test("a host label equal to the root session id moves nothing: the old form reads as this machine's actors", () => {
    // Root session `pace` on host `pace`: its old actor `pi/pace` prefixes every host-qualified actor of this machine.
    const granted = { lease_granted_node: "pace" }
    const plan = planLegacyClaims([row("p-1", "pi/pace/other", granted), row("p-2", "pi/pace", granted)], "pi/pace/pace", "pace", "pace", tree)
    expect(plan.moves).toEqual([])
    expect(ids(plan.refused)).toEqual(["p-1", "p-2"])
    expect(plan.refused.every((claim) => !claim.retry && claim.reason.includes("also reads as an actor of this machine"))).toBe(true)
  })

  test("without grant metadata a claim moves only on this host's own record of the exact old actor", () => {
    const rows = [row("p-1", "pi/root"), row("p-2", "pi/root/child")]
    const unrecorded = planLegacyClaims(rows, actor, "pace", "", tree)
    expect(unrecorded.moves).toEqual([])
    expect(unrecorded.refused.map((claim) => [claim.id, claim.retry])).toEqual([
      ["p-1", false],
      ["p-2", false],
    ])
    // A copied transcript gives another host the same old actor, but not this host's record of it.
    const recorded = planLegacyClaims(rows, actor, "pace", "", { recorded: ["pi/root"], descendants: true })
    expect(ids(recorded.moves)).toEqual(["p-1"])
    expect(ids(recorded.refused)).toEqual(["p-2"])
  })

  test("a lease another node granted stays; an unreadable node id is retried", () => {
    const rows = [row("p-1", "pi/root", { lease_granted_node: "elsewhere" })]
    expect(planLegacyClaims(rows, actor, "pace", "pace", { recorded: ["pi/root"], descendants: false }).refused).toEqual([
      { id: "p-1", from: "pi/root", to: actor, reason: "bd names elsewhere as the granting node, not pace", retry: false },
    ])
    expect(planLegacyClaims(rows, actor, "pace", undefined, tree).refused[0]?.retry).toBe(true)
    // A node id set only in bd's config, not the host label, is what bd stamps and what counts.
    const cfg = [row("p-2", "pi/root", { lease_granted_node: "cfgnode" })]
    expect(ids(planLegacyClaims(cfg, actor, "pace", "cfgnode", tree).moves)).toEqual(["p-2"])
  })

  test("never strips a host: other sessions, other hosts and other harnesses stay; nothing but in-progress counts", () => {
    const granted = { lease_granted_node: "pace" }
    const rows = [
      row("p-1", "pi/rootX", granted),
      row("p-2", "pi/other/root", granted),
      row("p-3", "pi/rootless", granted),
      row("p-4", "opencode/root", granted),
      row("p-5", "sjors", granted),
      row("p-6", "pi/root", { ...granted, status: "blocked" }),
    ]
    expect(planLegacyClaims(rows, actor, "pace", "pace", tree)).toEqual({ moves: [], refused: [], renewals: [] })
    expect(planLegacyClaims([row("p-7", "pi/root", granted)], "pi/other/root", "pace", "pace", tree)).toEqual({ moves: [], refused: [], renewals: [] })
  })

  test("a claim the session already holds without a lease is a renewal the last move missed", () => {
    const rows = [row("p-1", actor, { lease_expires_at: undefined }), row("p-2", `${actor}/child`, { lease_expires_at: "" }), row("p-3", actor)]
    expect(planLegacyClaims(rows, actor, "pace", "", tree).renewals).toEqual([
      { id: "p-1", actor },
      { id: "p-2", actor: `${actor}/child` },
    ])
    expect(planLegacyClaims(rows, actor, "pace", "", { recorded: [], descendants: false }).renewals).toEqual([{ id: "p-1", actor }])
  })
})

describe("withMovedClaims", () => {
  test("re-points only the moved claim in the moved store", () => {
    const entries = {
      a: { id: "p-1", actor: "pi/root", store: "/a/.beads" },
      b: { id: "p-1", actor: "pi/root", store: "/b/.beads" },
      c: { id: "p-2", actor: "pi/root", store: "/a/.beads" },
      d: { id: "p-1", actor: null, store: "/a/.beads" },
    }
    const next = withMovedClaims(entries, "/a/.beads", [{ id: "p-1", from: "pi/root", to: actor }])
    expect(next).toEqual({ ...entries, a: { id: "p-1", actor, store: "/a/.beads" } })
  })
})

describe("migrateLegacyClaims", () => {
  test("reads bd's node id, reassigns with --if-assignee and --if-status under one hold, and retries a failed renewal", async () => {
    const calls: Array<{ args: string[]; actor: string | undefined; held: boolean }> = []
    let heartbeats = 0
    const fake = (held: boolean): BdRun => async (_cwd, args, _deadline, env) => {
      calls.push({ args, actor: env.BD_ACTOR, held })
      if (args[0] === "list") return { output: JSON.stringify([row("p-1", "pi/root", { lease_granted_node: "cfgnode" }), row("p-2", "pi/root/child", { lease_granted_node: "cfgnode" })]) }
      if (args[0] === "config") return { output: JSON.stringify({ data: { key: "node_id", value: "cfgnode" }, schema_version: 1 }) }
      if (args[0] === "update" && args[1] === "p-2") return { failure: "bd exited with code 13: precondition no longer held" }
      if (args[0] === "heartbeat" && heartbeats++ === 0) return { failure: "bd timed out" }
      return { output: "" }
    }
    const hold: StoreHold = async (_cwd, _env, _deadline, task) => void (await task(fake(true)))
    const migration = await migrateLegacyClaims({ actor, host: "pace", store: "/a/.beads", run: fake(false), deadline: Date.now() + 5_000, base: {}, evidence: tree, hold })
    expect(calls).toEqual([
      { args: ["list", "--status", "in_progress", "--limit", "0", "--json"], actor, held: false },
      { args: ["config", "get", "node_id", "--json"], actor, held: false },
      { args: ["update", "p-1", "--assignee", actor, "--if-assignee", "pi/root", "--if-status", "in_progress"], actor, held: true },
      { args: ["heartbeat", "p-1"], actor, held: true },
      { args: ["heartbeat", "p-1"], actor, held: true },
      { args: ["update", "p-2", "--assignee", "pi/pace/root/child", "--if-assignee", "pi/root/child", "--if-status", "in_progress"], actor: "pi/pace/root/child", held: true },
    ])
    expect(ids(migration.moved)).toEqual(["p-1"])
    expect(migration.failures.map(({ id, actor: holder }) => [id, holder])).toEqual([["p-2", "pi/root/child"]])
    expect(migrationSettled(migration)).toBe(false)
    expect(legacyMigrationNotice(migration, actor)).toContain("moved p-1 from the actor without a host to pi/pace/root")
  })

  test("BEADS_NODE_ID is bd's node id without a config read; a refused claim's notice names the manual move", async () => {
    const run: BdRun = async (_cwd, args) => ({ output: args[0] === "list" ? JSON.stringify([row("p-1", "pi/root", { lease_granted_node: "elsewhere" })]) : "" })
    expect(await effectiveNodeId(run, "/a", Date.now() + 1_000, { BEADS_NODE_ID: " envnode " })).toBe("envnode")
    const migration = await migrateLegacyClaims({ actor, host: "pace", store: "/a/.beads", run, deadline: Date.now() + 5_000, base: { BEADS_NODE_ID: "pace" }, evidence: tree })
    expect(ids(migration.refused)).toEqual(["p-1"])
    expect(migrationSettled(migration)).toBe(true)
    expect(legacyMigrationNotice(migration, actor)).toContain(
      "If this machine made that claim, move it with `bd update p-1 --assignee pi/pace/root --if-assignee pi/root --if-status in_progress`",
    )
  })

  test("an actor without a legacy form runs no bd at all", async () => {
    const run: BdRun = async () => {
      throw new Error("bd ran")
    }
    const migration = await migrateLegacyClaims({ actor: "pi/other/root", host: "pace", store: "/a/.beads", run, deadline: 0, base: {}, evidence: tree })
    expect(migration).toEqual({ moved: [], renewed: [], refused: [], failures: [] })
    expect(legacyMigrationNotice(migration, actor)).toBeUndefined()
  })
})

const BD_ON_PATH = Bun.which("bd") !== null

/** A git repo with a fresh embedded store, and bd runners bound to it. `home` gives bd its own per-machine config. */
function realStore(prefix: string) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), `beads-legacy-${prefix}-`)))
  const home = join(repo, "home")
  mkdirSync(home)
  const env = scrubbedBeadsEnv({ BD_NON_INTERACTIVE: "1", BD_NO_PAGER: "1", HOME: home, XDG_CONFIG_HOME: join(home, ".config") })
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key]
  const store = join(repo, ".beads")
  const bd = (args: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync(["bd", ...args], { cwd: repo, env: { ...env, BEADS_DIR: store, ...extra }, stdout: "pipe", stderr: "pipe" })
  const ok = (args: string[], extra: Record<string, string> = {}) => {
    const proc = bd(args, extra)
    if (proc.exitCode !== 0) throw new Error(`bd ${args.join(" ")}: ${proc.stderr.toString()}`)
    return proc.stdout.toString()
  }
  const show = (id: string) => (JSON.parse(ok(["show", id, "--json"])) as Array<Record<string, unknown>>)[0] ?? {}
  const create = (title: string, by: string) => (JSON.parse(ok(["create", title, "-t", "task", "--json"], { BD_ACTOR: by })) as { id: string }).id
  Bun.spawnSync(["git", "init", "-q", repo])
  ok(["init", "--quiet", "--prefix", prefix])
  return { repo, env, store, bd, ok, show, create }
}

const legacy = "pi/root/sess"
const current = "pi/pace/root/sess"

test.skipIf(!BD_ON_PATH)(
  "a node id set only in bd's config moves this node's claim, leaves another node's, and a moved claim nobody can take is renewed later",
  async () => {
    const s = realStore("lc")
    try {
      // bd's node id lives only in the per-machine config; the actor's host label is `pace`.
      s.ok(["config", "set", "node_id", "cfgnode"])
      const mine = s.create("mine", legacy)
      const theirs = s.create("theirs", legacy)
      const gap = s.create("gap", "pi/root/other")
      s.ok(["update", mine, "--claim"], { BD_ACTOR: legacy })
      s.ok(["update", theirs, "--claim"], { BD_ACTOR: legacy, BEADS_NODE_ID: "elsewhere" })
      s.ok(["update", gap, "--claim"], { BD_ACTOR: "pi/root/other" })
      expect(s.show(mine).lease_granted_node).toBe("cfgnode")
      // Before the migration bd refuses the resumed session's close.
      expect(s.bd(["close", mine, "--reason", "done"], { BD_ACTOR: current }).exitCode).not.toBe(0)

      // A reassign whose renewal never ran: the claim has no lease, and still nobody else can take it.
      const moved = "pi/pace/root/other"
      s.ok(["update", gap, "--assignee", moved, "--if-assignee", "pi/root/other", "--if-status", "in_progress"], { BD_ACTOR: moved })
      expect(s.show(gap).lease_expires_at).toBeUndefined()
      expect(s.bd(["update", gap, "--claim"], { BD_ACTOR: "thief" }).exitCode).not.toBe(0)
      expect(s.bd(["update", gap, "--assignee", "thief"], { BD_ACTOR: "thief" }).exitCode).not.toBe(0)
      s.ok(["reclaim", "--older-than", "0s"], { BD_ACTOR: "thief" })
      expect(s.show(gap).assignee).toBe(moved)

      const migration = await migrateLegacyClaims({
        actor: "pi/pace/root",
        host: "pace",
        store: s.store,
        run: runBdResult,
        deadline: Date.now() + 120_000,
        base: s.env,
        evidence: tree,
        hold: holdStoreWrites,
      })
      expect(migration.failure).toBeUndefined()
      expect(migration.failures).toEqual([])
      expect(migration.moved).toEqual([{ id: mine, from: legacy, to: current }])
      expect(migration.renewed).toEqual([{ id: gap, actor: moved }])
      expect(ids(migration.refused)).toEqual([theirs])

      const shown = s.show(mine)
      expect(shown.assignee).toBe(current)
      // The reassign dropped the lease; the renewal under the same hold took it again for this node.
      expect(shown.lease_granted_node).toBe("cfgnode")
      expect(typeof shown.lease_expires_at).toBe("string")
      expect(typeof s.show(gap).lease_expires_at).toBe("string")
      expect(s.show(theirs).assignee).toBe(legacy)

      s.ok(["close", mine, "--reason", "done"], { BD_ACTOR: current })
      expect(s.show(mine).status).toBe("closed")
    } finally {
      rmSync(s.repo, { recursive: true, force: true })
    }
  },
)

test.skipIf(!BD_ON_PATH)("without a bd node id a claim moves only on this host's own record of the old actor", async () => {
  const s = realStore("lu")
  try {
    const mine = s.create("mine", legacy)
    s.ok(["update", mine, "--claim"], { BD_ACTOR: legacy })
    expect(s.show(mine).lease_granted_node).toBeUndefined()
    const input = { actor: current, host: "pace", store: s.store, run: runBdResult, deadline: Date.now() + 120_000, base: s.env, hold: holdStoreWrites }
    // A pi or Claude session (or a copied transcript) has no record: the claim stays, and bd still refuses the close.
    const unrecorded = await migrateLegacyClaims({ ...input, evidence: { recorded: [], descendants: true } })
    expect(unrecorded.moved).toEqual([])
    expect(ids(unrecorded.refused)).toEqual([mine])
    expect(s.bd(["close", mine, "--reason", "done"], { BD_ACTOR: current }).exitCode).not.toBe(0)
    // OpenCode's own stored record of the exact old actor is the evidence.
    const recorded = await migrateLegacyClaims({ ...input, evidence: { recorded: [legacy], descendants: false } })
    expect(recorded.moved).toEqual([{ id: mine, from: legacy, to: current }])
    s.ok(["close", mine, "--reason", "done"], { BD_ACTOR: current })
    expect(s.show(mine).status).toBe("closed")
  } finally {
    rmSync(s.repo, { recursive: true, force: true })
  }
})
