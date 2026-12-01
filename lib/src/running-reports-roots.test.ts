import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { holdLease } from "@srobroek/opencode-lib/lease-lock"
import {
  MAX_REGISTERED_ROOTS,
  physicalRoot,
  readRoots,
  registerRoot,
  reportsBlockRemoval,
  rootsDirectory,
  rootsLeaseFile,
  runningDirectory,
  runningLeaseFile,
  writeReport,
} from "./running-reports.ts"

let base = ""
let anchor = ""
let override = ""
const WORKTREE = "/wt/lane"
const ENTRY = () => ({ root: override, pid: process.pid, host: hostname(), instance: "delivery-a" })

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "roots-"))
  anchor = join(base, "anchor")
  mkdirSync(anchor, { recursive: true })
  override = join(base, "override")
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const reportIn = (root: string, cwd = WORKTREE) =>
  writeReport(root, { sessionID: "ses_other", jobs: [{ kind: "shell", sessionID: "ses_other", command: "sleep 9", cwd }], at: 1, pid: process.pid, host: hostname(), instance: "server-b" })

const check = (over: Record<string, unknown> = {}) =>
  reportsBlockRemoval({
    root: anchor,
    forms: [WORKTREE],
    lookup: async () => ({ state: "unknown" }),
    canonical: (path) => path,
    now: () => 1_000,
    lease: { waitMs: 300 },
    ...over,
  })

describe("root registration", () => {
  test("a registered root's report keeps a worktree the anchor's reports do not", async () => {
    await registerRoot(anchor, ENTRY())
    reportIn(override)
    const result = await check()
    expect(result.kind).toBe("blocked")
  })

  test("the same report in a root nobody registered is not seen (the contract is registration)", async () => {
    reportIn(override)
    expect((await check()).kind).toBe("free")
  })

  test("a report of the anchor still holds with no registration", async () => {
    reportIn(anchor)
    expect((await check()).kind).toBe("blocked")
  })

  test("a registration whose registrant is dead on this host is ignored; one on another host counts", async () => {
    await registerRoot(anchor, { ...ENTRY(), pid: 2 ** 31 - 2 })
    expect(readRoots(anchor, { host: hostname(), alive: () => false }).roots).toEqual([])
    await registerRoot(anchor, { ...ENTRY(), host: "elsewhere", instance: "delivery-c" })
    expect(readRoots(anchor, { host: hostname(), alive: () => false }).roots).toEqual([physicalRoot(override)])
  })

  test("a malformed, relative or unreadable registration holds every removal", async () => {
    for (const text of ["{", JSON.stringify({ root: "relative", pid: 1, host: "h", instance: "i" }), JSON.stringify({ root: override, pid: "x", host: "h", instance: "i" })]) {
      rmSync(anchor, { recursive: true, force: true })
      mkdirSync(rootsDirectory(anchor), { recursive: true })
      writeFileSync(join(rootsDirectory(anchor), "bad.json"), text)
      const result = await check()
      expect(result).toMatchObject({ kind: "blocked" })
    }
  })

  test("more registrations than the bound hold", async () => {
    mkdirSync(rootsDirectory(anchor), { recursive: true })
    for (let n = 0; n <= MAX_REGISTERED_ROOTS; n++) writeFileSync(join(rootsDirectory(anchor), `${n}.json`), JSON.stringify({ ...ENTRY(), root: join(base, `r${n}`) }))
    expect((await check()).kind).toBe("blocked")
  })

  test("a registered root that cannot be used holds", async () => {
    await registerRoot(anchor, ENTRY())
    writeFileSync(override, "a file, not a directory")
    expect((await check({ holdLease: true })).kind).toBe("blocked")
  })

  test("a registration waits for a removal that holds the leases, and the next removal sees the root", async () => {
    const removal = await check({ holdLease: true, lease: { waitMs: 2_000 } })
    if (removal.kind !== "free" || removal.lease === undefined) throw new Error("expected a held removal")
    let registered = false
    const registering = registerRoot(anchor, ENTRY(), { waitMs: 2_000 }).then(() => {
      registered = true
    })
    await new Promise((done) => setTimeout(done, 150))
    expect(registered).toBe(false)
    await removal.lease.release()
    await registering
    reportIn(override)
    expect((await check()).kind).toBe("blocked")
  })

  test("a root registered after a check's first read but before its lease is judged by the final read", async () => {
    const taken = await holdLease(rootsLeaseFile(anchor), { owner: "test", waitMs: 1_000 }).catch(() => undefined)
    if (taken?.kind !== "held") throw new Error("lease")
    // The registrant that wrote before the remover took the registry's lease: its root is in the final snapshot.
    mkdirSync(rootsDirectory(anchor), { recursive: true })
    writeFileSync(join(rootsDirectory(anchor), "late.json"), JSON.stringify(ENTRY()))
    reportIn(override)
    const pending = check({ holdLease: true, lease: { waitMs: 2_000 } })
    await new Promise((done) => setTimeout(done, 100))
    await taken.release()
    expect((await pending).kind).toBe("blocked")
  })

  test("a registry lease that cannot be taken holds", async () => {
    const taken = await holdLease(rootsLeaseFile(anchor), { owner: "test", waitMs: 1_000 })
    if (taken.kind !== "held") throw new Error("lease")
    expect((await check({ holdLease: true, lease: { waitMs: 100 } })).kind).toBe("blocked")
    await taken.release()
  })
  test("restart churn: dead registrations are reclaimed under the lease, so the cap is not filled by them", async () => {
    mkdirSync(rootsDirectory(anchor), { recursive: true })
    for (let n = 0; n < MAX_REGISTERED_ROOTS; n++) writeFileSync(join(rootsDirectory(anchor), `dead${n}.json`), JSON.stringify({ ...ENTRY(), root: join(base, `r${n}`), pid: 99_000 + n, instance: `i${n}` }))
    await registerRoot(anchor, ENTRY(), {}, (pid) => pid === process.pid)
    expect(readdirSync(rootsDirectory(anchor)).filter((name) => name.endsWith(".json"))).toHaveLength(1)
  })

  test("a registry full of live registrations refuses a new one, and an unreadable entry is not reclaimed", async () => {
    mkdirSync(rootsDirectory(anchor), { recursive: true })
    for (let n = 0; n < MAX_REGISTERED_ROOTS; n++) writeFileSync(join(rootsDirectory(anchor), `live${n}.json`), JSON.stringify({ ...ENTRY(), root: join(base, `r${n}`), instance: `i${n}` }))
    await expect(registerRoot(anchor, ENTRY())).rejects.toThrow("full")
    rmSync(rootsDirectory(anchor), { recursive: true, force: true })
    mkdirSync(rootsDirectory(anchor), { recursive: true })
    writeFileSync(join(rootsDirectory(anchor), "bad.json"), "{")
    await registerRoot(anchor, ENTRY())
    expect(readdirSync(rootsDirectory(anchor))).toContain("bad.json")
  })

  test("an alias of a registered root is one root: one lease, one read", async () => {
    mkdirSync(override, { recursive: true })
    const alias = join(base, "alias")
    symlinkSync(override, alias)
    await registerRoot(anchor, ENTRY())
    await registerRoot(anchor, { ...ENTRY(), root: alias, instance: "delivery-b" })
    expect(readRoots(anchor, { host: hostname(), alive: () => true }).roots).toEqual([realpathSync(override)])
    reportIn(override)
    expect((await check({ holdLease: true })).kind).toBe("blocked")
  })
  test("a path missing directly under / keeps its whole first component", () => {
    expect(physicalRoot("/zz-ayy-missing")).toBe("/zz-ayy-missing")
    expect(physicalRoot("/zz-ayy-missing/sub/dir")).toBe("/zz-ayy-missing/sub/dir")
  })

  test("Delivery's own roots are judged both ways: a report at the anchor, or under an unregistered configured root, holds", async () => {
    mkdirSync(override, { recursive: true })
    reportIn(override)
    expect((await check({ extraRoots: [override], holdLease: true })).kind).toBe("blocked")
    rmSync(runningDirectory(override), { recursive: true, force: true })
    reportIn(anchor)
    expect((await check({ extraRoots: [override], holdLease: true })).kind).toBe("blocked")
    rmSync(runningDirectory(anchor), { recursive: true, force: true })
    const free = await check({ extraRoots: [override], holdLease: true })
    expect(free.kind).toBe("free")
    if (free.kind === "free") await free.lease?.release()
  })

  test("the leases a removal holds keep a report writer on the configured root waiting until it ends", async () => {
    const free = await check({ extraRoots: [override], holdLease: true, lease: { waitMs: 2_000 } })
    if (free.kind !== "free" || free.lease === undefined) throw new Error("expected held")
    const writer = await holdLease(runningLeaseFile(physicalRoot(override)), { owner: "writer", waitMs: 100 })
    expect(writer.kind).toBe("failed")
    await free.lease.release()
  })
})
