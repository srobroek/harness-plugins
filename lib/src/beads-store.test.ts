import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ambientStore,
  bdWhere,
  configuredStore,
  StoreUnresolvedError,
  sessionPinFor,
  setStoreResolverForTests,
  strictSessionPinFor,
} from "./beads-store.ts"

// Real `git init` and `git rev-parse` per store lookup: the whole file took 8.8 s at load average 64,
// past bun's 5 s per-test default for one lookup; 30 s leaves headroom (AGENTS.md, Testing).
setDefaultTimeout(30_000)

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  // realpath: macOS hands out /var/folders/..., a symlink to /private/var/folders/...
  const root = mkdtempSync(join(realpathSync(tmpdir()), "beads-store-"))
  roots.push(root)
  mkdirSync(join(root, "ledger"))
  return root
}

test.each(["metadata.json", "embeddeddolt"])("resolves and canonicalizes a store with %s", (marker) => {
  const root = fixture()
  if (marker === "metadata.json") writeFileSync(join(root, "ledger", marker), "{}")
  else mkdirSync(join(root, "ledger", marker))
  symlinkSync(join(root, "ledger"), join(root, "alias"))
  expect(configuredStore({ store: "alias" }, root)).toBe(join(root, "ledger"))
})

test.each(["missing", "ledger", "", 42, null])("refuses an invalid configured store %j", (store) => {
  expect(() => configuredStore({ store }, fixture())).toThrow(/Invalid beads store option.*metadata.json.*embeddeddolt/)
})

test("an absent option leaves existing store discovery unchanged", () => {
  expect(configuredStore({}, fixture())).toBeUndefined()
})

// bd 1.3.1 store commands, measured with `bd create` against real stores: `BEADS_DIR` first, then the
// `.beads` found from the working directory, and `BEADS_DB` only when none is found
// (cmd/bd/main.go:1351 `FindBeadsDir`, then internal/beads/beads.go `FindDatabasePath`).
describe("the store a bd store command opens without --db or -C", () => {
  // A git checkout with its own `.beads`, a second store, and a directory with no `.beads` above it,
  // built once: `git init` under load takes seconds.
  let base = ""
  let checkout = ""
  let own = ""
  let other = ""
  let bare = ""
  beforeAll(() => {
    base = mkdtempSync(join(realpathSync(tmpdir()), "beads-store-order-"))
    checkout = join(base, "checkout")
    own = join(checkout, ".beads")
    other = join(base, "other", ".beads")
    bare = join(base, "bare")
    for (const dir of [own, other, bare]) mkdirSync(dir, { recursive: true })
    Bun.spawnSync(["git", "init", "-q", checkout])
  })
  afterAll(() => {
    setStoreResolverForTests()
    rmSync(base, { recursive: true, force: true })
  })
  // bd's answer, stubbed: the `.beads` of the checkout, and none for the bare directory.
  beforeEach(() => setStoreResolverForTests((cwd) => (cwd === checkout ? own : undefined)))

  test("an inherited BEADS_DB is ignored inside a checkout with a .beads", () => {
    expect(ambientStore(checkout, { BEADS_DB: join(other, "beads.db") })).toBe(own)
  })

  test.each([
    ["a .beads directory", (store: string) => store],
    ["a database file inside it", (store: string) => join(store, "beads.db")],
    ["its embeddeddolt directory", (store: string) => join(store, "embeddeddolt")],
  ])("with no .beads found, a BEADS_DB naming %s selects the store that holds it", (_name, value) => {
    expect(ambientStore(bare, { BEADS_DB: value(other) })).toBe(other)
  })

  test("with no .beads found, a relative BEADS_DB resolves against the working directory", () => {
    expect(ambientStore(bare, { BEADS_DB: "db/.beads/beads.db" })).toBe(join(bare, "db", ".beads"))
  })

  test("BEADS_DIR beats both the .beads found and BEADS_DB", () => {
    const named = join(checkout, "named", ".beads")
    expect(ambientStore(checkout, { BEADS_DIR: named, BEADS_DB: join(other, "beads.db") })).toBe(named)
  })

  test("with no .beads found and no BEADS_DB there is no store", () => {
    expect(ambientStore(bare, {})).toBeUndefined()
  })
})


describe("the store bd where reports, through an injected resolver", () => {
  test("a resolver answer outside a repository is the store", () => {
    const root = fixture()
    const store = join(root, "rig", ".beads")
    expect(strictSessionPinFor(join(root, "ledger"), {}, () => store)).toBe(store)
  })

  test("the resolver gets the cwd and env the write runs under", () => {
    const root = fixture()
    const seen: unknown[] = []
    strictSessionPinFor(join(root, "ledger"), { X: "1" }, (cwd, env) => {
      seen.push(cwd, env)
      return undefined
    })
    expect(seen).toEqual([join(root, "ledger"), { X: "1" }])
  })

  test("a destination outside the cwd (redirect, .beads/.env) is returned as bd gives it", () => {
    const root = fixture()
    expect(strictSessionPinFor(join(root, "ledger"), {}, () => "/elsewhere/.beads")).toBe("/elsewhere/.beads")
  })

  test("an unresolved answer throws strictly and reads as no store through sessionPinFor", () => {
    const root = fixture()
    const refuse = () => {
      throw new StoreUnresolvedError("bd where timed out")
    }
    expect(() => strictSessionPinFor(join(root, "ledger"), {}, refuse)).toThrow(StoreUnresolvedError)
    setStoreResolverForTests(refuse)
    try {
      expect(sessionPinFor(join(root, "ledger"), {})).toBeUndefined()
    } finally {
      setStoreResolverForTests()
    }
  })

  test("inside a repository bd's answer is the store, wherever it sits, so the lock serialises what bd resolved", () => {
    const root = fixture()
    const repo = join(root, "rig")
    const nested = join(repo, "sub")
    mkdirSync(nested, { recursive: true })
    Bun.spawnSync(["git", "init", "-q", repo])
    expect(strictSessionPinFor(nested, {}, () => join(root, ".beads"))).toBe(join(root, ".beads"))
    expect(strictSessionPinFor(nested, {}, () => join(repo, ".beads"))).toBe(join(repo, ".beads"))
    expect(strictSessionPinFor(nested, {}, () => join(nested, ".beads"))).toBe(join(nested, ".beads"))
  })

  test("BEADS_DIR still wins over bd's answer", () => {
    const root = fixture()
    setStoreResolverForTests(() => join(root, "rig", ".beads"))
    try {
      expect(ambientStore(join(root, "ledger"), { BEADS_DIR: join(root, "ledger") })).toBe(join(root, "ledger"))
    } finally {
      setStoreResolverForTests()
    }
  })
})

test("a missing bd binary is unresolved, never no store", () => {
  expect(() => bdWhere(tmpdir(), { PATH: "/nonexistent" })).toThrow(StoreUnresolvedError)
})

// bd where against a real ledger: 4.9 s measured (one bd init, three bd where) when idle; the file default of 30 s leaves headroom.
describe.skipIf(Bun.which("bd") === null)("bdWhere against a real bd", () => {
  test("a nested rig with .beads/.env is answered as bd answers it, and no ledger is none", () => {
    const root = fixture()
    const env = { PATH: process.env.PATH ?? "", HOME: root, BEADS_DOLT_SHARED_SERVER: "" }
    const ledger = join(root, "ledger")
    const init = Bun.spawnSync(["bd", "init", "--non-interactive", "--skip-hooks", "-p", "ledger"], {
      cwd: ledger,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(init.exitCode, String(init.stderr)).toBe(0)
    const store = realpathSync(join(ledger, ".beads"))
    // A rig whose own .beads is only an .env naming the ledger, asked from two levels down.
    const rig = join(root, "rig")
    const deep = join(rig, "src", "deep")
    mkdirSync(join(rig, ".beads"), { recursive: true })
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(rig, ".beads", "config.yaml"), "")
    writeFileSync(join(rig, ".beads", ".env"), `BEADS_DIR=${store}\n`)
    expect(realpathSync(bdWhere(deep, env) ?? "")).toBe(store)
    expect(realpathSync(bdWhere(ledger, env) ?? "")).toBe(store)
    const bare = join(root, "bare")
    mkdirSync(bare)
    expect(bdWhere(bare, env)).toBeUndefined()
  })
})

describe.skipIf(Bun.which("bd") === null)("a linked worktree with its own store, against a real bd", () => {
  test("the store bd resolves is the worktree's own, not the primary checkout's", () => {
    const root = fixture()
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      BEADS_DOLT_SHARED_SERVER: "",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }
    const run = (cmd: string[], cwd: string) => {
      const result = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" })
      expect(result.exitCode, `${cmd.join(" ")}: ${String(result.stderr)}`).toBe(0)
    }
    const primary = join(root, "primary")
    const linked = join(root, "linked")
    mkdirSync(primary)
    run(["git", "init", "-q"], primary)
    run(["git", "commit", "-q", "--allow-empty", "-m", "init"], primary)
    run(["git", "worktree", "add", "-q", linked], primary)
    run(["bd", "init", "--non-interactive", "--skip-hooks", "-p", "primary"], primary)
    // A plain `bd init` in the worktree finds the primary's store; BEADS_DIR gives it a database of its own.
    const own = join(linked, ".beads")
    const init = Bun.spawnSync(["bd", "init", "--non-interactive", "--skip-hooks", "-p", "linked"], {
      cwd: linked,
      env: { ...env, BEADS_DIR: own },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(init.exitCode, String(init.stderr)).toBe(0)
    expect(realpathSync(strictSessionPinFor(linked, env) ?? "")).toBe(realpathSync(join(linked, ".beads")))
  })
})
