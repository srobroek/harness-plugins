import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { physicalRoot, receiptsRoot, reportsBlockRemoval, writeReport } from "@srobroek/opencode-lib/running-reports"
import { reportsRootFor } from "../plugins/delivery/opencode/src/index.ts"

// Delivery moves its receipts with its `receiptsDirectory` option; the lane remover (subagent-worktree) cannot read
// that option. These tests run Delivery's own routing, then the remover's check through the shared library.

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
  const routed = await reportsRootFor(options(join(base, "elsewhere")), env)
  expect(routed).toBe(physicalRoot(join(base, "elsewhere")))
  reportAt(routed as string)
  expect((await removalCheck(receiptsRoot(env))).kind).toBe("blocked")
})

test("the same override with no registration is invisible, which is why Delivery registers before it writes", async () => {
  reportAt(join(base, "elsewhere"))
  expect((await removalCheck(receiptsRoot(env))).kind).toBe("free")
})

test("an override equal to the environment's root needs no registration", async () => {
  expect(await reportsRootFor(options(env.DELIVERY_RECEIPTS_DIR), env)).toBeUndefined()
})

test("an override that cannot be registered keeps its receipts and sends reports to the anchor, where the remover looks", async () => {
  writeFileSync(join(base, "anchor"), "a file where the anchor directory should be")
  const quiet = console.error
  console.error = () => {}
  try {
    const routed = await reportsRootFor(options(join(base, "elsewhere")), env)
    // Not undefined (receipts are not moved) and not the override: reports go to the anchor.
    expect(routed).toBe(physicalRoot(join(base, "anchor")))
  } finally {
    console.error = quiet
  }
})

test("an alias of the anchor is the anchor, not a second root", async () => {
  mkdirSync(env.DELIVERY_RECEIPTS_DIR as string, { recursive: true })
  symlinkSync(env.DELIVERY_RECEIPTS_DIR as string, join(base, "alias"))
  expect(await reportsRootFor(options(join(base, "alias")), env)).toBeUndefined()
})
