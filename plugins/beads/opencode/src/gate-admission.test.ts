import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { join } from "node:path"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"
import {
  bdStoreDir,
  envelopeData,
  lifecycleBdEnvironment,
  parseTrailingJson,
  runBdResult,
  staleSkipNotice,
} from "./gate-admission.ts"

// Real child processes; 30 s leaves headroom for a loaded machine (AGENTS.md, Testing).
setDefaultTimeout(30_000)

describe("parseTrailingJson / envelopeData", () => {
  test("finds the envelope after bd's human summary", () => {
    const out = `Checked 1 gates: 0 resolved\n${JSON.stringify({ data: { resolved: 0 }, schema_version: 1 })}`
    expect(envelopeData(parseTrailingJson(out))).toEqual({ resolved: 0 })
  })
  test("plain text alone yields nothing", () => {
    expect(parseTrailingJson("No open gates found.")).toBeUndefined()
    expect(parseTrailingJson("   ")).toBeUndefined()
  })
  test("bare --json output passes through unwrapping", () => {
    expect(envelopeData([{ id: "a" }])).toEqual([{ id: "a" }])
    expect(envelopeData({ data: null, schema_version: 1 })).toBeNull()
  })
})

describe("staleSkipNotice", () => {
  test("ids from the json envelope", () => {
    const output = JSON.stringify({
      data: { source: ".beads/issues.jsonl", created: 4, skipped: 1, stale_skipped_ids: ["bd-probe-2m7"] },
      schema_version: 1,
    })
    const notice = staleSkipNotice(output) ?? ""
    expect(notice).toContain("bd-probe-2m7")
    expect(notice).toContain("BEHIND this database")
    expect(notice).toContain("`bd dolt pull`")
    expect(notice).toContain("`bd dolt push`")
    expect(notice).toContain("Do not stage or commit")
    expect(notice).not.toContain("bd export")
  })
  test("qualifies the Dolt advice: only with a remote, a stale skip alone needs none", () => {
    const notice = staleSkipNotice("Imported 3 issues (2 stale skipped; use --allow-stale)") ?? ""
    expect(notice).toContain("only when a Dolt remote is configured")
    expect(notice).toContain("needs no remote operation")
  })
  test("bd's plain-text form counts too", () => {
    expect(staleSkipNotice("Imported 3 issues from .beads/issues.jsonl (2 stale skipped; use --allow-stale to restore older rows)")).toContain(
      "2 row(s)",
    )
  })
  test("a clean import is silent", () => {
    expect(staleSkipNotice(JSON.stringify({ data: { created: 5, skipped: 0 }, schema_version: 1 }))).toBeUndefined()
    expect(staleSkipNotice("Imported 5 issues from .beads/issues.jsonl")).toBeUndefined()
    expect(staleSkipNotice("Imported 5 issues (0 stale skipped)")).toBeUndefined()
  })
})

describe("lifecycleBdEnvironment", () => {
  test("sets embedded-store safety flags and clears shared-server mode", () => {
    const env = lifecycleBdEnvironment("/nowhere", { BEADS_DOLT_SHARED_SERVER: "1", PATH: "/bin" })
    expect(env).toMatchObject({ BEADS_DOLT_SHARED_SERVER: "", BD_NO_PAGER: "1", BD_NON_INTERACTIVE: "1", BD_DOLT_AUTO_START: "false", NO_COLOR: "1" })
    expect(lifecycleBdEnvironment("/nowhere", { BEADS_DIR: "/explicit" }).BEADS_DIR).toBe("/explicit")
  })
})

describe("startup gate reads with an inherited BEADS_DB", () => {
  // A checkout whose own `.beads` the session pin would pick, and a second store BEADS_DB names.
  const fixture = () => {
    const root = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-startup-db-")))
    Bun.spawnSync(["git", "init", "-q", root])
    mkdirSync(join(root, ".beads"), { recursive: true })
    mkdirSync(join(root, "other", ".beads"), { recursive: true })
    return { root, own: join(root, ".beads"), other: join(root, "other", ".beads") }
  }

  test("a read pins the checkout's own store: bd 1.3.1 ignores BEADS_DB when a .beads is found", () => {
    const { root, own, other } = fixture()
    try {
      expect(lifecycleBdEnvironment(root, { BEADS_DB: join(other, "beads.db") }).BEADS_DIR).toBe(own)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("with no store for the directory, a read pins the store BEADS_DB names", () => {
    const { root, other } = fixture()
    const bare = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-startup-bare-")))
    try {
      expect(lifecycleBdEnvironment(bare, { BEADS_DB: join(other, "beads.db") }).BEADS_DIR).toBe(other)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(bare, { recursive: true, force: true })
    }
  })

  test("the store a read opens follows BEADS_DIR, then the directory's .beads, then BEADS_DB", () => {
    const { root, own, other } = fixture()
    const bare = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-startup-bare-")))
    try {
      expect(bdStoreDir(root, { BEADS_DB: join(other, "beads.db") })).toBe(own)
      expect(bdStoreDir(bare, { BEADS_DB: join(other, "beads.db") })).toBe(other)
      expect(bdStoreDir(bare, { BEADS_DIR: own, BEADS_DB: join(other, "beads.db") })).toBe(own)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(bare, { recursive: true, force: true })
    }
  })
})

describe("runBdResult", () => {
  test("keeps nonzero stderr bounded in the failure result", async () => {
    const root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-run-fail-"))
    const script = join(root, "bd")
    writeExecutable(script, "#!/bin/sh\nprintf '%s' 'permission denied by the embedded ledger' >&2\nexit 7\n")
    try {
      const result = await runBdResult(root, ["list"], Date.now() + 5_000, { ...process.env, PATH: root })
      expect(result).toEqual({ failure: "bd exited with code 7: permission denied by the embedded ledger" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test("distinguishes a timed-out bd process", async () => {
    const root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-run-timeout-"))
    const script = join(root, "bd")
    writeExecutable(script, "#!/bin/sh\nexec /bin/sleep 1\n")
    try {
      expect(await runBdResult(root, ["list"], Date.now() + 30, { ...process.env, PATH: root })).toEqual({ failure: "bd command timed out" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
