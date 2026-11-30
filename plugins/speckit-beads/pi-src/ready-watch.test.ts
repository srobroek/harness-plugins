import { expect, test } from "bun:test"
import { createReadyWatch, readyIds } from "./ready-watch.ts"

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
