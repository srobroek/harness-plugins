import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { receiptsRoot, reportsBlockRemoval, writeReport } from "@srobroek/opencode-lib/running-reports"
import { publishedOptions } from "../plugins/delivery/opencode/src/index.ts"

// Delivery moves its running reports with its `receiptsDirectory` option; the lane remover (subagent-worktree) cannot read
// that option. These tests run Delivery's own publication, then the remover's check through the shared library.

let base = ""
let env: NodeJS.ProcessEnv = {}
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "discovery-"))
  env = { HOME: base, DELIVERY_RECEIPTS_DIR: join(base, "anchor") }
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const options = (receiptsDirectory: string | undefined) => ({ confirm: false, receiptsDirectory, agents: false, models: {}, fanOut: false, verdicts: false, autoCleanup: false, gitlabHosts: [] }) as never

const removalCheck = (anchor: string) =>
  reportsBlockRemoval({ root: anchor, forms: ["/wt/lane"], lookup: async () => ({ state: "unknown" }), canonical: (path) => path, now: () => 1, lease: { waitMs: 300 } })

const reportAt = (root: string) =>
  writeReport(root, { sessionID: "ses_x", jobs: [{ kind: "shell", sessionID: "ses_x", command: "sleep 9", cwd: "/wt/lane" }], at: 1, pid: process.pid, host: hostname(), instance: "server" })

test("a report written under Delivery's overridden root keeps a worktree the remover checks", async () => {
  const published = await publishedOptions(options(join(base, "elsewhere")), env)
  expect(published.receiptsDirectory).toBe(join(base, "elsewhere"))
  reportAt(receiptsRoot({ ...env, DELIVERY_RECEIPTS_DIR: published.receiptsDirectory }))
  expect((await removalCheck(receiptsRoot(env))).kind).toBe("blocked")
})

test("the same override with no publication is invisible, which is why Delivery publishes before it writes", async () => {
  reportAt(join(base, "elsewhere"))
  expect((await removalCheck(receiptsRoot(env))).kind).toBe("free")
})

test("an override equal to the environment's root needs no registration", async () => {
  const published = await publishedOptions(options(env.DELIVERY_RECEIPTS_DIR), env)
  expect(published.receiptsDirectory).toBe(env.DELIVERY_RECEIPTS_DIR)
})

test("an override that cannot be registered is dropped, so reports go where the remover looks", async () => {
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, "anchor"), "a file where the anchor directory should be")
  const quiet = console.error
  console.error = () => {}
  try {
    const published = await publishedOptions(options(join(base, "elsewhere")), env)
    expect(published.receiptsDirectory).toBeUndefined()
  } finally {
    console.error = quiet
  }
})
