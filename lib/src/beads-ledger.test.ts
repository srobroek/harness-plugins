import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalPath, isDirectory, isLedgerDirectory, ledgerEnv } from "./beads-ledger.ts"

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "beads-ledger-")))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("isDirectory", () => {
  test("is true for a directory and a symlink to one, false for a file or a missing path", () => {
    mkdirSync(join(root, "dir"))
    writeFileSync(join(root, "file"), "x")
    symlinkSync(join(root, "dir"), join(root, "link"))
    expect(isDirectory(join(root, "dir"))).toBe(true)
    expect(isDirectory(join(root, "link"))).toBe(true)
    expect(isDirectory(join(root, "file"))).toBe(false)
    expect(isDirectory(join(root, "missing"))).toBe(false)
  })
})

describe("canonicalPath", () => {
  test("resolves a symlink and a dot segment, and a missing path lexically", () => {
    mkdirSync(join(root, "real"))
    symlinkSync(join(root, "real"), join(root, "link"))
    expect(canonicalPath(join(root, "link"))).toBe(join(root, "real"))
    expect(canonicalPath(join(root, "real", "..", "real"))).toBe(join(root, "real"))
    expect(canonicalPath(join(root, "missing", "..", "gone"))).toBe(join(root, "gone"))
  })
})

describe("isLedgerDirectory", () => {
  test.each([["metadata.json"], ["config.yaml"], ["redirect"]])("accepts a directory with a readable %s", (file) => {
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, ".beads", file), "x\n")
    expect(isLedgerDirectory(join(root, ".beads"))).toBe(true)
  })

  test("accepts an embeddeddolt directory", () => {
    mkdirSync(join(root, ".beads", "embeddeddolt"), { recursive: true })
    expect(isLedgerDirectory(join(root, ".beads"))).toBe(true)
  })

  test("refuses an empty directory, a file, a missing path and a relative path", () => {
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, "file"), "x")
    expect(isLedgerDirectory(join(root, ".beads"))).toBe(false)
    expect(isLedgerDirectory(join(root, "file"))).toBe(false)
    expect(isLedgerDirectory(join(root, "missing"))).toBe(false)
    expect(isLedgerDirectory(".beads")).toBe(false)
  })

  test("does not count a symlinked carrier file", () => {
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, "target"), "x")
    symlinkSync(join(root, "target"), join(root, ".beads", "metadata.json"))
    expect(isLedgerDirectory(join(root, ".beads"))).toBe(false)
  })
})

describe("ledgerEnv", () => {
  test("names only the ledger", () => {
    expect(ledgerEnv("/l/.beads")).toEqual({ BEADS_DIR: "/l/.beads" })
  })
})
