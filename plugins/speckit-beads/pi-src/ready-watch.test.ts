import { afterAll, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { createReadyWatch, readyIds, unmetPrerequisite, watchEnv, watchLedger } from "./ready-watch.ts"

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "ready-watch-")))
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))
const checkout = join(sandbox, "checkout")
const foreign = join(sandbox, "foreign", ".beads")
for (const dir of [join(checkout, ".beads"), foreign]) mkdirSync(dir, { recursive: true })
execFileSync("git", ["init", "-q", checkout])

test("the ledger is the checkout's own: an inherited foreign pin or BEADS_DB never wins", async () => {
  const own = join(checkout, ".beads")
  const inherited = { BEADS_DIR: foreign, HARNESS_BEADS_PIN: foreign, BEADS_DB: join(foreign, "x.db") }
  expect(await watchLedger(checkout, inherited)).toBe(own)
  expect(await watchLedger(checkout, { BEADS_DB: join(foreign, "x.db") })).toBe(own)
  // A BEADS_DIR the user set, with no pin marker, is honoured as the Pi Beads gate honours it.
  expect(await watchLedger(checkout, { BEADS_DIR: foreign })).toBe(foreign)
  // A relative BEADS_DIR is read against cwd, as the resolver does.
  expect(await watchLedger(checkout, { BEADS_DIR: relative(checkout, foreign) })).toBe(foreign)
  await expect(watchLedger(join(sandbox, "none"), {})).rejects.toThrow()
})

test("every watch read is pinned to the one ledger and strips ambient store variables", () => {
  const env = watchEnv(join(checkout, ".beads"), { BEADS_DIR: foreign, HARNESS_BEADS_PIN: foreign, BEADS_DB: "/x/.beads/y.db", KEEP: "1" })
  expect(env).toMatchObject({ BEADS_DIR: join(checkout, ".beads"), BD_NON_INTERACTIVE: "1", KEEP: "1" })
  expect(env.BEADS_DB).toBeUndefined()
})

test("an implement step watches only when it is open and every prerequisite and gate is closed", () => {
  const parentLink = { id: "run", status: "open", dependency_type: "parent-child" }
  const step = { id: "run.implement", status: "open", dependencies: [parentLink, { id: "g", status: "closed", issue_type: "gate", dependency_type: "blocks" }] }
  const openGate = { id: "gate-2", status: "open", issue_type: "gate", dependency_type: "blocks" }
  expect(unmetPrerequisite([step], "run.implement")).toBeUndefined()
  expect(unmetPrerequisite([{ ...step, dependencies: [...step.dependencies, openGate] }], "run.implement")).toContain("gate-2")
  expect(unmetPrerequisite([{ ...step, id: "other" }], "run.implement")).toContain("not an implement step")
  expect(unmetPrerequisite([{ ...step, status: "closed" }], "run.implement")).toContain("closed")
  expect(unmetPrerequisite([{ ...step, dependencies: "x" }], "run.implement")).toContain("unreadable")
  expect(unmetPrerequisite([], "run.implement")).toContain("not an implement step")
})

const scope = { cwd: "/repo", ledger: "/ledger/.beads", parent: "run.implement", only: [] }

test("readiness alerts are limited to selected, unclaimed work beads", () => {
  const task = { id: "task", status: "open", issue_type: "task", assignee: null }
  const rows = [
    task,
    { ...task, id: "bug", issue_type: "bug" },
    { ...task, id: "gate", issue_type: "gate" },
    { ...task, id: "story", issue_type: "feature" },
    { ...task, id: "claimed", assignee: "other" },
    { ...task, id: "closed", status: "closed" },
  ]
  expect(readyIds(rows, [])).toEqual(["bug", "task"])
  expect(readyIds(rows, ["task", "claimed"])).toEqual(["task"])
  expect(() => readyIds([{ ...task, id: "unsafe\ntext" }], [])).toThrow()
  expect(() => readyIds({ error: "unavailable" }, [])).toThrow()
})

test("failed scans do not manufacture readiness transitions, but real reopens do", async () => {
  let tick: (() => Promise<void>) | undefined
  let rows: string[] | undefined = ["work"]
  let warnings = 0
  const seen: string[][] = []
  const watch = createReadyWatch(scope, {
    scan: async () => {
      if (rows === undefined) throw new Error("read failed")
      return rows
    },
    defer: (callback) => {
      tick = callback
      return () => { tick = undefined }
    },
    onReady: (ids) => seen.push(ids),
    onUnavailable: () => { warnings += 1 },
  })
  await watch.start()
  expect(watch.snapshot()).toEqual({ available: true, ready: ["work"] })
  rows = undefined
  await tick?.()
  await tick?.()
  expect(watch.snapshot()).toEqual({ available: false, ready: [] })
  expect(warnings).toBe(1)
  rows = ["work"]
  await tick?.()
  expect(seen).toEqual([])
  rows = []
  await tick?.()
  rows = ["work"]
  await tick?.()
  expect(seen).toEqual([["work"]])
  watch.stop()
  expect(tick).toBeUndefined()
})

test("stop aborts an in-flight scan without delivering its result or rearming", async () => {
  let tick: (() => Promise<void>) | undefined
  let seen = 0
  const scanStarted = Promise.withResolvers<AbortSignal>()
  const scanResult = Promise.withResolvers<string[]>()
  const watch = createReadyWatch(scope, {
    scan: async (_scope, signal) => {
      if (tick === undefined) return []
      scanStarted.resolve(signal)
      return scanResult.promise
    },
    defer: (callback) => {
      tick = callback
      return () => { tick = undefined }
    },
    onReady: () => { seen += 1 },
    onUnavailable: () => { seen += 1 },
  })
  await watch.start()
  const poll = tick?.()
  const signal = await scanStarted.promise
  watch.stop()
  expect(signal.aborted).toBe(true)
  scanResult.resolve(["late"])
  await poll
  expect(tick).toBeUndefined()
  expect(seen).toBe(0)
})
