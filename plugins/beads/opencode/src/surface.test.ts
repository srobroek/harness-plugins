import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { shellPin } from "./store-pin.ts"
import { beadsSurfaceFor, storeRetired } from "./surface.ts"

// The nested-directory case runs `git init` and the real `git rev-parse` lookup; measured at
// 0.2 s locally, well under the default, but a loaded CI host has run such probes past 5 s.
setDefaultTimeout(30_000)

const root = realpathSync(mkdtempSync(join(tmpdir(), "beads-surface-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const on = { tools: true, skill: true }
const off = { tools: false, skill: false }

/** A fresh directory under the test root, optionally a Git repository with a `.beads` store. */
function checkout(name: string, options: { git?: boolean; store?: boolean } = {}): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  if (options.git) expect(spawnSync("git", ["init", "-q", dir]).status).toBe(0)
  if (options.store) mkdirSync(join(dir, ".beads"))
  return dir
}

describe("beadsSurfaceFor", () => {
  test("a directory without a store gets neither tools nor skill", () => {
    expect(beadsSurfaceFor(checkout("bare", { git: true }), {})).toEqual(off)
  })

  test("a checkout with a .beads store gets both", () => {
    expect(beadsSurfaceFor(checkout("store", { git: true, store: true }), {})).toEqual(on)
  })

  test("a retired store counts as no store", () => {
    const dir = checkout("retired", { git: true, store: true })
    writeFileSync(join(dir, ".beads", "RETIRED"), "retired\n")
    expect(beadsSurfaceFor(dir, {})).toEqual(off)
  })

  test("a directory nested in a checkout finds the checkout's store", () => {
    const dir = checkout("nested", { git: true, store: true })
    const deep = join(dir, "a", "b")
    mkdirSync(deep, { recursive: true })
    expect(beadsSurfaceFor(deep, {})).toEqual(on)
  })

  test("a BEADS_DIR pin turns the surface on without a local store", () => {
    expect(beadsSurfaceFor(checkout("pinned"), { BEADS_DIR: "/elsewhere/.beads" }, () => undefined)).toEqual(on)
  })

  test("a pin this plugin set and the process inherited does not count", () => {
    const env = { BEADS_DIR: "/other/.beads", HARNESS_BEADS_PIN: "/other/.beads" }
    expect(beadsSurfaceFor(checkout("inherited"), env, () => undefined)).toEqual(off)
  })

  test("an empty BEADS_DIR is no pin", () => {
    expect(beadsSurfaceFor(checkout("empty-pin"), { BEADS_DIR: "" }, () => undefined)).toEqual(off)
  })

  test("BEADS_DB alone names a store, as it does for the shell pin", () => {
    const dir = checkout("beads-db")
    const env = { BEADS_DB: join(root, "elsewhere", ".beads", "dolt") }
    expect(shellPin(dir, env, () => undefined)).toBe(join(root, "elsewhere", ".beads"))
    expect(beadsSurfaceFor(dir, env, () => undefined)).toEqual(on)
  })

  test("the checkout's store wins over BEADS_DB, so a retired one keeps the surface off", () => {
    const dir = checkout("retired-over-db", { store: true })
    writeFileSync(join(dir, ".beads", "RETIRED"), "retired\n")
    const env = { BEADS_DB: join(root, "other", ".beads") }
    expect(beadsSurfaceFor(dir, env, (cwd) => join(cwd, ".beads"))).toEqual(off)
  })
})

describe("storeRetired", () => {
  test("only a regular-file marker retires a store", () => {
    const store = join(checkout("markers"), ".beads")
    mkdirSync(store)
    expect(storeRetired(store)).toBe(false)
    const target = join(root, "marker-target")
    writeFileSync(target, "retired\n")
    symlinkSync(target, join(store, "RETIRED"))
    expect(storeRetired(store)).toBe(false)
    rmSync(join(store, "RETIRED"))
    writeFileSync(join(store, "RETIRED"), "retired\n")
    expect(storeRetired(store)).toBe(true)
  })
})
