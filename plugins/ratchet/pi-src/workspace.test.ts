import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  changedFiles,
  checkChangePaths,
  commitAttempt,
  createRunWorkspace,
  frozenHashChanges,
  globToRegExp,
  hashFrozenPaths,
  resetToBest,
  saveAttemptRef,
} from "./workspace.ts"

// Each test makes a temporary git repo and runs a dozen git commands, a few tens of ms each.
// 30 s is a ceiling far above that, for a loaded CI machine.
setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-ws-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

let n = 0
function makeRepo(): string {
  const repo = join(root, `repo${n++}`)
  mkdirSync(join(repo, "src"), { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.name", "T")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "commit.gpgsign", "false")
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1\n")
  writeFileSync(join(repo, "bench.sh"), "echo METRIC x=1\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  return repo
}

const open = (repo: string, run = "r1") =>
  createRunWorkspace({ repo, run, base: git(repo, "rev-parse", "HEAD"), useWt: false })

describe("createRunWorkspace", () => {
  test("creates a worktree on ratchet/<run> at the base commit and excludes .ratchet/", () => {
    const repo = makeRepo()
    const ws = open(repo)
    expect(ws.branch).toBe("ratchet/r1")
    expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ratchet/r1")
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"))
    mkdirSync(join(ws.path, ".ratchet", "r1"), { recursive: true })
    writeFileSync(join(ws.path, ".ratchet", "r1", "state.json"), "{}")
    expect(git(ws.path, "status", "--porcelain")).toBe("")
  })
  test("excluding twice does not duplicate the pattern", () => {
    const repo = makeRepo()
    const ws = open(repo)
    createRunWorkspace({ repo, run: "r2", base: git(repo, "rev-parse", "HEAD"), useWt: false })
    const exclude = readFileSync(join(git(ws.path, "rev-parse", "--git-common-dir"), "info", "exclude"), "utf8")
    expect(exclude.split("\n").filter((l) => l === ".ratchet/")).toHaveLength(1)
  })
  test("refuses a run id that is not a safe branch segment", () => {
    const repo = makeRepo()
    expect(() => createRunWorkspace({ repo, run: "../x", base: "HEAD", useWt: false })).toThrow()
  })
})

describe("commit, attempt ref and reset", () => {
  test("commits an attempt and saves refs/ratchet/<run>/attempts/vN", () => {
    const ws = open(makeRepo())
    writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 2\n")
    const sha = commitAttempt(ws, "v1: bump a")
    saveAttemptRef(ws, 1, sha)
    expect(git(ws.path, "rev-parse", "refs/ratchet/r1/attempts/v1")).toBe(sha)
    expect(git(ws.path, "log", "-1", "--format=%s")).toBe("v1: bump a")
  })
  test("reset to best discards the reverted commit but keeps its attempt ref", () => {
    const ws = open(makeRepo())
    const best = git(ws.path, "rev-parse", "HEAD")
    writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 3\n")
    const sha = commitAttempt(ws, "v1")
    saveAttemptRef(ws, 1, sha)
    writeFileSync(join(ws.path, "stray.txt"), "left over")
    resetToBest(ws, best)
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(best)
    expect(readFileSync(join(ws.path, "src", "a.ts"), "utf8")).toBe("export const a = 1\n")
    expect(existsSync(join(ws.path, "stray.txt"))).toBe(false)
    expect(git(ws.path, "rev-parse", "refs/ratchet/r1/attempts/v1")).toBe(sha)
  })
  test("reset keeps the excluded .ratchet/ state", () => {
    const ws = open(makeRepo())
    mkdirSync(join(ws.path, ".ratchet", "r1"), { recursive: true })
    writeFileSync(join(ws.path, ".ratchet", "r1", "state.json"), "{}")
    resetToBest(ws, git(ws.path, "rev-parse", "HEAD"))
    expect(existsSync(join(ws.path, ".ratchet", "r1", "state.json"))).toBe(true)
  })
  test("reset refuses to run outside the run worktree", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const head = git(repo, "rev-parse", "HEAD")
    expect(() => resetToBest({ ...ws, path: repo }, head)).toThrow(/run worktree/)
    expect(() => resetToBest({ ...ws, branch: "ratchet/other" }, head)).toThrow(/branch/)
  })
})

describe("change path check", () => {
  test("lists tracked and untracked changes against the best commit", () => {
    const ws = open(makeRepo())
    const best = git(ws.path, "rev-parse", "HEAD")
    writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 9\n")
    writeFileSync(join(ws.path, "src", "new.ts"), "x\n")
    expect(changedFiles(ws, best).sort()).toEqual(["src/a.ts", "src/new.ts"])
  })
  test("a file outside the change paths fails the attempt", () => {
    const ws = open(makeRepo())
    const best = git(ws.path, "rev-parse", "HEAD")
    writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 9\n")
    writeFileSync(join(ws.path, "bench.sh"), "echo METRIC x=0\n")
    const res = checkChangePaths(changedFiles(ws, best), ["src/**"])
    expect(res.ok).toBe(false)
    expect(res.outside).toEqual(["bench.sh"])
  })
  test("files inside the change paths pass", () => {
    expect(checkChangePaths(["src/a.ts", "src/deep/b.ts"], ["src/**"])).toEqual({ ok: true, outside: [] })
  })
  test("glob semantics: * stays in a segment, ** crosses, ? is one character", () => {
    expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true)
    expect(globToRegExp("src/*.ts").test("src/d/a.ts")).toBe(false)
    expect(globToRegExp("src/**/*.ts").test("src/d/e/a.ts")).toBe(true)
    expect(globToRegExp("src/**/*.ts").test("src/a.ts")).toBe(true)
    expect(globToRegExp("a?.ts").test("ab.ts")).toBe(true)
    expect(globToRegExp("a.ts").test("axts")).toBe(false)
  })
})

describe("frozen path hashes", () => {
  test("a frozen-path edit changes the hash and names the path", () => {
    const ws = open(makeRepo())
    const before = hashFrozenPaths(ws.path, ["bench.sh", "src/**"])
    expect(Object.keys(before.files).sort()).toEqual(["bench.sh", "src/a.ts"])
    expect(hashFrozenPaths(ws.path, ["bench.sh", "src/**"]).combined).toBe(before.combined)
    writeFileSync(join(ws.path, "bench.sh"), "echo METRIC x=2\n")
    const after = hashFrozenPaths(ws.path, ["bench.sh", "src/**"])
    expect(after.combined).not.toBe(before.combined)
    expect(frozenHashChanges(before, after)).toEqual(["bench.sh"])
  })
  test("a deleted frozen file counts as a change", () => {
    const ws = open(makeRepo())
    const before = hashFrozenPaths(ws.path, ["bench.sh"])
    rmSync(join(ws.path, "bench.sh"))
    expect(frozenHashChanges(before, hashFrozenPaths(ws.path, ["bench.sh"]))).toEqual(["bench.sh"])
  })
  test("a directory path hashes every file under it", () => {
    const ws = open(makeRepo())
    expect(Object.keys(hashFrozenPaths(ws.path, ["src"]).files)).toEqual(["src/a.ts"])
  })
})
