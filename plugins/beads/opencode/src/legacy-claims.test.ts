/**
 * The resumed-session claim migration: which claims move (pure), how bd is driven (a fake run),
 * and, against the real bd CLI in a temp store, that a session resumed across the upgrade can
 * close its claim afterwards. CI images without bd skip the real-bd case.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scrubbedBeadsEnv } from "@srobroek/opencode-lib/testing"
import { actorCovers } from "../../shared/pi-session.ts"
import type { BdRun } from "./gate-admission.ts"
import { runBdResult } from "./gate-admission.ts"
import { legacyClaimMoves, legacyMigrationNotice, migrateLegacyClaims, withMovedClaims } from "./legacy-claims.ts"

// The real-bd case runs 13 bd calls against a fresh embedded store: measured 37.7 s on a loaded laptop.
setDefaultTimeout(90_000)

const actor = "pi/pace/root"
const row = (id: string, assignee: string, extra: Record<string, unknown> = {}) => ({ id, assignee, status: "in_progress", ...extra })

describe("legacyClaimMoves", () => {
  test("moves the session's own pre-upgrade claims and its descendants', keeping the descendant path", () => {
    const moves = legacyClaimMoves([row("p-1", "pi/root"), row("p-2", "pi/root/child"), row("p-3", "pi/root/child/grand")], actor, "pace")
    expect(moves).toEqual([
      { id: "p-1", from: "pi/root", to: "pi/pace/root" },
      { id: "p-2", from: "pi/root/child", to: "pi/pace/root/child" },
      { id: "p-3", from: "pi/root/child/grand", to: "pi/pace/root/child/grand" },
    ])
    // Parent/child prefix matching holds for the moved actors.
    for (const move of moves) expect(actorCovers(actor, move.to)).toBe(true)
  })

  test("never strips a host: other sessions, other hosts and already-qualified actors stay", () => {
    const rows = [
      row("p-1", "pi/rootX"),
      row("p-2", "pi/other/root"),
      row("p-3", "pi/pace/root"),
      row("p-4", "pi/rootless"),
      row("p-5", "opencode/root"),
      row("p-6", "sjors"),
    ]
    expect(legacyClaimMoves(rows, actor, "pace")).toEqual([])
  })

  test("skips a lease bd recorded as granted by another node, and anything not in progress", () => {
    const rows = [
      row("p-1", "pi/root", { lease_granted_node: "elsewhere" }),
      row("p-2", "pi/root", { lease_granted_node: "pace" }),
      row("p-3", "pi/root", { status: "open" }),
      row("p-4", "pi/root", { lease_granted_node: "" }),
    ]
    expect(legacyClaimMoves(rows, actor, "pace").map((move) => move.id)).toEqual(["p-2", "p-4"])
  })

  test("an actor of another host has no legacy form, so nothing moves", () => {
    expect(legacyClaimMoves([row("p-1", "pi/root")], "pi/other/root", "pace")).toEqual([])
    expect(legacyClaimMoves("not rows", actor, "pace")).toEqual([])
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
  test("reassigns with --if-assignee, then renews the lease, both as the new holder", async () => {
    const calls: Array<{ args: string[]; actor: string | undefined; dir: string | undefined }> = []
    const run: BdRun = async (_cwd, args, _deadline, env) => {
      calls.push({ args, actor: env.BD_ACTOR, dir: env.BEADS_DIR })
      if (args[0] === "list") return { output: JSON.stringify([row("p-1", "pi/root"), row("p-2", "pi/root/child")]) }
      if (args[0] === "update" && args[1] === "p-2") return { failure: "bd exited with code 13: precondition no longer held" }
      return { output: "" }
    }
    const migration = await migrateLegacyClaims({ actor, host: "pace", store: "/a/.beads", run, deadline: Date.now() + 5_000, base: {} })
    expect(calls).toEqual([
      { args: ["list", "--status", "in_progress", "--limit", "0", "--json"], actor, dir: "/a/.beads" },
      { args: ["update", "p-1", "--assignee", actor, "--if-assignee", "pi/root"], actor, dir: "/a/.beads" },
      { args: ["heartbeat", "p-1"], actor, dir: "/a/.beads" },
      { args: ["update", "p-2", "--assignee", "pi/pace/root/child", "--if-assignee", "pi/root/child"], actor: "pi/pace/root/child", dir: "/a/.beads" },
    ])
    expect(migration.moved.map((move) => move.id)).toEqual(["p-1"])
    expect(migration.failures.map(({ move }) => move.id)).toEqual(["p-2"])
    expect(legacyMigrationNotice(migration, actor)).toContain("moved p-1 from the actor without a host to pi/pace/root")
  })

  test("an actor without a legacy form runs no bd at all", async () => {
    const run: BdRun = async () => {
      throw new Error("bd ran")
    }
    const migration = await migrateLegacyClaims({ actor: "pi/other/root", host: "pace", store: "/a/.beads", run, deadline: 0, base: {} })
    expect(migration).toEqual({ moved: [], failures: [] })
    expect(legacyMigrationNotice(migration, actor)).toBeUndefined()
  })
})

const BD_ON_PATH = Bun.which("bd") !== null

test.skipIf(!BD_ON_PATH)("a session resumed across the upgrade closes its pre-upgrade claim; another node's lease is left alone", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "beads-legacy-claims-")))
  const env = scrubbedBeadsEnv({ BD_NON_INTERACTIVE: "1", BD_NO_PAGER: "1" })
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key]
  const store = join(repo, ".beads")
  const bd = (args: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync(["bd", ...args], { cwd: repo, env: { ...env, BEADS_DIR: store, ...extra }, stdout: "pipe", stderr: "pipe" })
  const ok = (args: string[], extra: Record<string, string> = {}) => {
    const proc = bd(args, extra)
    if (proc.exitCode !== 0) throw new Error(`bd ${args.join(" ")}: ${proc.stderr.toString()}`)
    return proc.stdout.toString()
  }
  const legacy = "pi/root/sess"
  const current = "pi/pace/root/sess"
  try {
    Bun.spawnSync(["git", "init", "-q", repo])
    ok(["init", "--quiet", "--prefix", "lc"], { BEADS_NODE_ID: "pace" })
    const mine = (JSON.parse(ok(["create", "mine", "-t", "task", "--json"], { BD_ACTOR: legacy })) as { id: string }).id
    const theirs = (JSON.parse(ok(["create", "theirs", "-t", "task", "--json"], { BD_ACTOR: legacy })) as { id: string }).id
    // The old plugin claimed both under the actor without a host; another node granted the second lease.
    ok(["update", mine, "--claim"], { BD_ACTOR: legacy, BEADS_NODE_ID: "pace" })
    ok(["update", theirs, "--claim"], { BD_ACTOR: legacy, BEADS_NODE_ID: "elsewhere" })
    // Before the migration bd refuses the resumed session's close.
    expect(bd(["close", mine, "--reason", "done"], { BD_ACTOR: current }).exitCode).not.toBe(0)

    const migration = await migrateLegacyClaims({
      actor: current,
      host: "pace",
      store,
      run: runBdResult,
      deadline: Date.now() + 60_000,
      base: { ...env, BEADS_NODE_ID: "pace" },
    })
    expect(migration.failure).toBeUndefined()
    expect(migration.failures).toEqual([])
    expect(migration.moved).toEqual([{ id: mine, from: legacy, to: current }])

    const shown = (JSON.parse(ok(["show", mine, "--json"])) as Array<Record<string, unknown>>)[0]
    expect(shown?.assignee).toBe(current)
    // The reassign dropped the lease; the heartbeat took it again for this node.
    expect(shown?.lease_granted_node).toBe("pace")
    expect(typeof shown?.lease_expires_at).toBe("string")
    expect((JSON.parse(ok(["show", theirs, "--json"])) as Array<Record<string, unknown>>)[0]?.assignee).toBe(legacy)

    ok(["close", mine, "--reason", "done"], { BD_ACTOR: current })
    expect((JSON.parse(ok(["show", mine, "--json"])) as Array<Record<string, unknown>>)[0]?.status).toBe("closed")
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
