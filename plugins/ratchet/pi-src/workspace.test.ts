import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isInside, runDir } from "./paths.ts"
import {
  assertRunWorktree,
  changedFiles,
  checkChangePaths,
  checkoutCommit,
  commitAttempt,
  createRunWorkspace,
  frozenHashChanges,
  globToRegExp,
  hashFrozenPaths,
  openRunWorkspace,
  resetToBest,
  restoreBranch,
  saveAttemptRef,
  verifyPinned,
  worktreePathFor,
} from "./workspace.ts"

// Each test makes a temporary git repo and runs a dozen git commands, a few tens of ms each.
// 30 s is a ceiling far above that, for a loaded CI machine.
setDefaultTimeout(30_000)

let root: string
beforeAll(() => {
  // realpath: macOS tmpdir() is under /var, a symlink to /private/var, and git reports real paths.
  root = realpathSync(mkdtempSync(join(tmpdir(), "ratchet-ws-")))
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
  test("creates a worktree on ratchet/<run> at the base commit, with its run directory outside every worktree", () => {
    const repo = makeRepo()
    const ws = open(repo)
    expect(ws.branch).toBe("ratchet/r1")
    expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ratchet/r1")
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"))
    expect(ws.runDir).toBe(runDir(repo, "r1"))
    expect(ws.runDir).toBe(join(realpathSync(join(repo, ".git")), "ratchet", "r1"))
    expect(existsSync(ws.runDir)).toBe(true)
    expect(isInside(ws.path, ws.runDir)).toBe(false)
    expect(git(ws.path, "status", "--porcelain")).toBe("")
    expect(runDir(ws.path, "r1")).toBe(ws.runDir) // the same from a linked worktree
    expect(readFileSync(join(git(ws.path, "rev-parse", "--git-common-dir"), "info", "exclude"), "utf8")).not.toContain(".ratchet")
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
  test("reset leaves the run directory alone", () => {
    const ws = open(makeRepo())
    mkdirSync(join(ws.runDir, "x"), { recursive: true })
    writeFileSync(join(ws.runDir, "x", "state.json"), "{}")
    resetToBest(ws, git(ws.path, "rev-parse", "HEAD"))
    expect(existsSync(join(ws.runDir, "x", "state.json"))).toBe(true)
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

const wtAvailable = (() => {
  try {
    execFileSync("wt", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

describe("worktree identity and git environment", () => {
  test("refuses a clone that merely has a branch with the run's name", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const clone = join(root, `clone${n++}`)
    git(root, "clone", "-q", repo, clone)
    git(clone, "checkout", "-q", "-b", ws.branch)
    const head = git(clone, "rev-parse", "HEAD")
    expect(() => resetToBest({ ...ws, path: clone }, head)).toThrow(/different repository/)
  })
  test("refuses a subdirectory of the run worktree and a symlink to the main checkout", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const head = git(ws.path, "rev-parse", "HEAD")
    expect(() => resetToBest({ ...ws, path: join(ws.path, "src") }, head)).toThrow(/top level/)
    const link = join(root, `link${n++}`)
    symlinkSync(repo, link)
    expect(() => resetToBest({ ...ws, path: link }, head)).toThrow(/main checkout/)
  })
  test("refuses a linked worktree of the repository that is not the registered run path", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const other = join(root, `other${n++}`)
    git(repo, "worktree", "add", "-q", "-b", "ratchet/other", other)
    expect(() => assertRunWorktree({ ...ws, path: other }, { requireBranch: true })).toThrow(/branch/)
    expect(() => assertRunWorktree({ ...ws, path: other, branch: "ratchet/other" }, { requireBranch: true })).toThrow(/run id/)
  })
  test("an inherited GIT_INDEX_FILE cannot redirect a reset to the user's index", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const best = git(ws.path, "rev-parse", "HEAD")
    writeFileSync(join(repo, "mine.txt"), "staged by the user\n")
    git(repo, "add", "mine.txt")
    const before = git(repo, "status", "--porcelain")
    expect(before).toContain("mine.txt")
    const saved = process.env.GIT_INDEX_FILE
    process.env.GIT_INDEX_FILE = join(repo, ".git", "index")
    try {
      writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 5\n")
      commitAttempt(ws, "v1")
      resetToBest(ws, best)
      expect(changedFiles(ws, best)).toEqual([])
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "GIT_INDEX_FILE")
      else process.env.GIT_INDEX_FILE = saved
    }
    expect(git(repo, "status", "--porcelain")).toBe(before)
    expect(git(repo, "rev-parse", "HEAD")).toBe(best)
  })
  test("checkoutCommit detaches at a commit and restoreBranch returns to the run branch", () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 2\n")
    const tip = commitAttempt(ws, "v1")
    writeFileSync(join(ws.path, "junk.txt"), "x")
    checkoutCommit(ws, base)
    expect(readFileSync(join(ws.path, "src", "a.ts"), "utf8")).toBe("export const a = 1\n")
    expect(existsSync(join(ws.path, "junk.txt"))).toBe(false)
    expect(() => resetToBest(ws, base)).toThrow(/branch/)
    restoreBranch(ws)
    expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ratchet/r1")
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(tip)
    expect(() => checkoutCommit({ ...ws, path: ws.repo }, base)).toThrow(/run worktree/)
  })
})

describe("registered worktree paths", () => {
  test("a path with a newline and a quote is found through NUL-delimited output", () => {
    const repo = makeRepo()
    const path = join(root, `odd${n++}\nname "q"`)
    const ws = createRunWorkspace({ repo, run: "odd", base: git(repo, "rev-parse", "HEAD"), useWt: false, worktreePath: path })
    expect(worktreePathFor(repo, "ratchet/odd")).toBe(path)
    expect(() => assertRunWorktree(ws, { requireBranch: true })).not.toThrow()
  })
  test.skipIf(!wtAvailable)("Worktrunk creates the run worktree and its path is found", () => {
    const repo = makeRepo()
    const ws = createRunWorkspace({ repo, run: "wt1", base: git(repo, "rev-parse", "HEAD"), useWt: true })
    try {
      expect(existsSync(ws.path)).toBe(true)
      expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ratchet/wt1")
      expect(() => assertRunWorktree(ws, { requireBranch: true })).not.toThrow()
    } finally {
      git(repo, "worktree", "remove", "--force", ws.path)
    }
  })
})

describe("change detection without rename blindness", () => {
  test("a rename from outside the approved paths into them reports both sides", () => {
    const ws = open(makeRepo())
    const best = git(ws.path, "rev-parse", "HEAD")
    git(ws.path, "mv", "bench.sh", "src/bench.sh")
    const files = changedFiles(ws, best).sort()
    expect(files).toEqual(["bench.sh", "src/bench.sh"])
    const res = checkChangePaths(files, ["src/**"])
    expect(res.ok).toBe(false)
    expect(res.outside).toEqual(["bench.sh"])
  })
  test("exact filenames survive: spaces, a newline, a trailing space and non-ASCII", () => {
    const ws = open(makeRepo())
    const best = git(ws.path, "rev-parse", "HEAD")
    const names = ["src/a b.ts", "src/line\nbreak.ts", "src/tail ", "src/café.ts"]
    for (const f of names) writeFileSync(join(ws.path, f), "x\n")
    expect(changedFiles(ws, best).sort()).toEqual([...names].sort())
  })
})

describe("frozen hashes fail closed", () => {
  test("a file named __proto__ is hashed and a change to it is seen", () => {
    const ws = open(makeRepo())
    mkdirSync(join(ws.path, "frozen"))
    writeFileSync(join(ws.path, "frozen", "__proto__"), "one")
    const before = hashFrozenPaths(ws.path, ["frozen"])
    expect(Object.hasOwn(before.files, "frozen/__proto__")).toBe(true)
    writeFileSync(join(ws.path, "frozen", "__proto__"), "two")
    expect(frozenHashChanges(before, hashFrozenPaths(ws.path, ["frozen"]))).toEqual(["frozen/__proto__"])
    writeFileSync(join(ws.path, "__proto__"), "a")
    const top = hashFrozenPaths(ws.path, ["__proto__"])
    expect(Object.hasOwn(top.files, "__proto__")).toBe(true)
    writeFileSync(join(ws.path, "__proto__"), "b")
    expect(frozenHashChanges(top, hashFrozenPaths(ws.path, ["__proto__"]))).toEqual(["__proto__"])
  })
  test.skipIf(process.getuid?.() === 0)("an unreadable frozen directory throws instead of hashing as empty", () => {
    const ws = open(makeRepo())
    mkdirSync(join(ws.path, "locked"))
    writeFileSync(join(ws.path, "locked", "f"), "x")
    chmodSync(join(ws.path, "locked"), 0o000)
    try {
      expect(() => hashFrozenPaths(ws.path, ["locked"])).toThrow()
      expect(() => hashFrozenPaths(ws.path, ["locked/*"])).toThrow()
    } finally {
      chmodSync(join(ws.path, "locked"), 0o755) // check-test-executables: a directory needs its search bit back
    }
  })
  test("a symlink in a frozen path is refused, whatever it points at", () => {
    const ws = open(makeRepo())
    const outside = join(root, `outside${n++}`)
    mkdirSync(outside)
    writeFileSync(join(outside, "secret"), "1")
    symlinkSync(join(outside, "secret"), join(ws.path, "linkfile"))
    expect(() => hashFrozenPaths(ws.path, ["linkfile"])).toThrow(/symlink/)
    expect(() => hashFrozenPaths(ws.path, ["*"])).toThrow(/symlink/)
  })
  test("a symlinked ancestor of a frozen path or glob is refused", () => {
    const ws = open(makeRepo())
    const outside = join(root, `outside${n++}`)
    mkdirSync(outside)
    writeFileSync(join(outside, "secret"), "1")
    symlinkSync(outside, join(ws.path, "linkdir"))
    expect(() => hashFrozenPaths(ws.path, ["linkdir"])).toThrow(/symlink/)
    expect(() => hashFrozenPaths(ws.path, ["linkdir/secret"])).toThrow(/symlink/)
    expect(() => hashFrozenPaths(ws.path, ["linkdir/*"])).toThrow(/symlink/)
  })
  test("a symlink inside a frozen directory is refused", () => {
    const ws = open(makeRepo())
    symlinkSync(join(ws.path, "bench.sh"), join(ws.path, "src", "alias"))
    expect(() => hashFrozenPaths(ws.path, ["src"])).toThrow(/symlink/)
  })
  test("a path under a missing directory is plainly missing", () => {
    const ws = open(makeRepo())
    expect(hashFrozenPaths(ws.path, ["nope/deeper/file"]).files).toEqual({ "nope/deeper/file": "missing" })
  })
})

describe("run worktree identity", () => {
  test("a destructive command cannot target another linked worktree of the repository", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const base = git(ws.path, "rev-parse", "HEAD")
    const other = join(root, `other${n++}`)
    git(repo, "worktree", "add", "-q", "--detach", other)
    writeFileSync(join(other, "precious.txt"), "mine")
    expect(() => checkoutCommit({ ...ws, path: other }, base)).toThrow(/identity/)
    expect(() => restoreBranch({ ...ws, path: other })).toThrow(/identity/)
    expect(() => resetToBest({ ...ws, path: other }, base)).toThrow()
    expect(existsSync(join(other, "precious.txt"))).toBe(true)
  })
  test("a branch that does not match the run id is refused even while detached", () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    expect(() => checkoutCommit({ ...ws, branch: "ratchet/other" }, base)).toThrow(/run id/)
    expect(() => restoreBranch({ ...ws, run: "other", branch: "ratchet/other" })).toThrow(/no longer exists/)
  })
  test("the identity holds while the worktree is detached at a pinned commit", () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    checkoutCommit(ws, base)
    expect(() => assertRunWorktree(ws, { requireBranch: false })).not.toThrow()
  })
})

describe("pinned tree verification", () => {
  test("verifyPinned accepts the clean pinned tree and refuses a dirty or moved one", () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    checkoutCommit(ws, base)
    expect(() => verifyPinned(ws, base)).not.toThrow()
    writeFileSync(join(ws.path, "stray.txt"), "x")
    expect(() => verifyPinned(ws, base)).toThrow(/not clean/)
    rmSync(join(ws.path, "stray.txt"))
    writeFileSync(join(ws.path, "src", "a.ts"), "changed\n")
    expect(() => verifyPinned(ws, base)).toThrow(/not clean/)
    git(ws.path, "checkout", "--", "src/a.ts")
    restoreBranch(ws)
    writeFileSync(join(ws.path, "src", "a.ts"), "export const a = 2\n")
    const tip = commitAttempt(ws, "moved")
    expect(() => verifyPinned(ws, base)).toThrow(/pinned commit/)
    expect(() => verifyPinned(ws, tip)).not.toThrow()
  })
  test("checkoutCommit leaves the pinned tree even after a harness dirtied the previous one", () => {
    const ws = open(makeRepo())
    const base = git(ws.path, "rev-parse", "HEAD")
    checkoutCommit(ws, base)
    writeFileSync(join(ws.path, "src", "a.ts"), "dirty\n")
    writeFileSync(join(ws.path, "left-behind.txt"), "x")
    checkoutCommit(ws, base)
    expect(readFileSync(join(ws.path, "src", "a.ts"), "utf8")).toBe("export const a = 1\n")
    expect(existsSync(join(ws.path, "left-behind.txt"))).toBe(false)
  })
})

describe("change detection edge cases", () => {
  test("a double star matches a path with a newline in it", () => {
    expect(globToRegExp("src/**").test("src/line\nbreak/x.ts")).toBe(true)
    expect(checkChangePaths(["src/line\nbreak.ts"], ["src/**"]).ok).toBe(true)
  })
  test("a modified submodule is reported even when its ignore setting says all", () => {
    const sub = makeRepo()
    const ws = open(makeRepo())
    git(ws.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor")
    git(ws.path, "config", "-f", ".gitmodules", "submodule.vendor.ignore", "all")
    git(ws.path, "config", "submodule.vendor.ignore", "all")
    git(ws.path, "add", "-A")
    // `commitAttempt` refuses a worktree with an initialized submodule, so commit with git itself.
    git(ws.path, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "add submodule")
    const best = git(ws.path, "rev-parse", "HEAD")
    writeFileSync(join(ws.path, "vendor", "src", "a.ts"), "export const a = 7\n")
    git(join(ws.path, "vendor"), "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qam", "inner")
    expect(changedFiles(ws, best)).toContain("vendor")
  })
})

describe("review fixes: ownership, clean checkout, wildcard symlinks", () => {
  test("commitAttempt and saveAttemptRef refuse a stale path to the main checkout", () => {
    const repo = makeRepo()
    const ws = open(repo)
    writeFileSync(join(repo, "pending.txt"), "the user's edit")
    const head = git(repo, "rev-parse", "HEAD")
    const stale = { ...ws, path: repo }
    expect(() => commitAttempt(stale, "oops")).toThrow(/not the run worktree/)
    expect(git(repo, "rev-parse", "HEAD")).toBe(head)
    expect(git(repo, "status", "--porcelain")).toContain("pending.txt")
    expect(() => saveAttemptRef(stale, 1, head)).toThrow(/not the run worktree/)
    expect(git(repo, "for-each-ref", "refs/ratchet")).toBe("")
  })

  test("a clean checkout removes ignored build outputs but keeps keep_ignored globs", () => {
    const repo = makeRepo()
    writeFileSync(join(repo, ".gitignore"), "dist/\nnode_modules/\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "ignore")
    const ws = createRunWorkspace({ repo, run: "k1", base: git(repo, "rev-parse", "HEAD"), useWt: false, keepIgnored: ["node_modules"] })
    const base = git(ws.path, "rev-parse", "HEAD")
    mkdirSync(join(ws.path, "dist"))
    writeFileSync(join(ws.path, "dist", "out.js"), "stale build")
    mkdirSync(join(ws.path, "node_modules", "dep"), { recursive: true })
    writeFileSync(join(ws.path, "node_modules", "dep", "i.js"), "dep")
    checkoutCommit(ws, base)
    expect(existsSync(join(ws.path, "dist"))).toBe(false)
    expect(existsSync(join(ws.path, "node_modules", "dep", "i.js"))).toBe(true)
  })

  test("verifyPinned refuses an ignored build output that was not kept", () => {
    const repo = makeRepo()
    writeFileSync(join(repo, ".gitignore"), "dist/\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "ignore")
    const ws = open(repo, "k2")
    const base = git(ws.path, "rev-parse", "HEAD")
    checkoutCommit(ws, base)
    mkdirSync(join(ws.path, "dist"))
    writeFileSync(join(ws.path, "dist", "out.js"), "built for another arm")
    expect(() => verifyPinned(ws, base)).toThrow(/ignored files/)
    checkoutCommit(ws, base)
    expect(() => verifyPinned(ws, base)).not.toThrow()
  })

  test("a symlink under a wildcard ancestor of a frozen glob is refused", () => {
    const ws = open(makeRepo())
    mkdirSync(join(ws.path, "fixtures", "real"), { recursive: true })
    writeFileSync(join(ws.path, "fixtures", "real", "cases.jsonl"), "{}\n")
    const outside = join(root, "outside-cases")
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, "cases.jsonl"), "{}\n")
    symlinkSync(outside, join(ws.path, "fixtures", "current"))
    expect(() => hashFrozenPaths(ws.path, ["fixtures/*/cases.jsonl"])).toThrow(/symlink/)
    expect(() => hashFrozenPaths(ws.path, ["fixtures/**"])).toThrow(/symlink/)
  })

  test("a symlink that no frozen glob could match is left alone", () => {
    const ws = open(makeRepo())
    mkdirSync(join(ws.path, "fixtures", "real"), { recursive: true })
    writeFileSync(join(ws.path, "fixtures", "real", "cases.jsonl"), "{}\n")
    symlinkSync(join(ws.path, "bench.sh"), join(ws.path, "fixtures", "real", "alias.txt"))
    expect(() => hashFrozenPaths(ws.path, ["fixtures/*/cases.jsonl"])).not.toThrow()
  })
})

describe("review fixes: nested worktrees, submodules, embedded double star", () => {
  test("a registered worktree nested under the run worktree stops every destructive operation", () => {
    const ws = open(makeRepo())
    const nested = join(ws.path, "inner")
    git(ws.path, "worktree", "add", "-q", "-b", "other", nested)
    writeFileSync(join(nested, "pending.txt"), "uncommitted work")
    expect(() => resetToBest(ws, git(ws.path, "rev-parse", "HEAD"))).toThrow(/nested under it/)
    expect(() => checkoutCommit(ws, git(ws.path, "rev-parse", "HEAD"))).toThrow(/nested under it/)
    expect(readFileSync(join(nested, "pending.txt"), "utf8")).toBe("uncommitted work")
  })

  test("a worktree of another repository, or any nested .git, under the run worktree stops every destructive operation", () => {
    const ws = open(makeRepo())
    const other = makeRepo()
    const foreign = join(ws.path, "foreign")
    git(other, "worktree", "add", "-q", "-b", "elsewhere", foreign)
    writeFileSync(join(foreign, "pending.txt"), "uncommitted work")
    const head = git(ws.path, "rev-parse", "HEAD")
    expect(() => resetToBest(ws, head)).toThrow(/nested Git repository or worktree/)
    expect(() => checkoutCommit(ws, head)).toThrow(/nested Git repository or worktree/)
    expect(readFileSync(join(foreign, "pending.txt"), "utf8")).toBe("uncommitted work")
    const ws2 = open(makeRepo())
    mkdirSync(join(ws2.path, "deep", "clone"), { recursive: true })
    git(join(ws2.path, "deep", "clone"), "init", "-q")
    expect(() => resetToBest(ws2, git(ws2.path, "rev-parse", "HEAD"))).toThrow(/nested Git repository or worktree/)
    expect(existsSync(join(ws2.path, "deep", "clone", ".git"))).toBe(true)
  })

  test("an initialized submodule is refused: repositories with submodules are unsupported in v1", () => {
    const sub = makeRepo()
    const ws = open(makeRepo())
    git(ws.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor")
    git(ws.path, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "add submodule")
    const head = git(ws.path, "rev-parse", "HEAD")
    expect(() => checkoutCommit(ws, head)).toThrow(/initialized submodules/)
    expect(() => resetToBest(ws, head)).toThrow(/initialized submodules/)
    expect(() => commitAttempt(ws, "x")).toThrow(/initialized submodules/)
  })

  test("a double star inside a segment is refused in frozen paths and change paths", () => {
    const ws = open(makeRepo())
    mkdirSync(join(ws.path, "graders"), { recursive: true })
    symlinkSync(join(ws.path, "src"), join(ws.path, "graders", "current"))
    expect(() => hashFrozenPaths(ws.path, ["graders/**.py"])).toThrow(/inside a segment/)
    expect(() => checkChangePaths(["graders/current/grade.py"], ["graders/**.py"])).toThrow(/inside a segment/)
    // The whole-segment form keeps working and still refuses the symlink it could cross.
    expect(() => hashFrozenPaths(ws.path, ["graders/**/*.py"])).toThrow(/symlink/)
  })
})

describe("review round 10: exclusive run directories and path components", () => {
  test("isInside compares path components: '..ratchet' is a child sibling, '..' is outside", () => {
    const base = join(root, "inside-cmp")
    mkdirSync(join(base, "tree"), { recursive: true })
    mkdirSync(join(base, "..ratchet"), { recursive: true })
    expect(isInside(join(base, "tree"), join(base, "tree", "..ratchet"))).toBe(true)
    expect(isInside(join(base, "tree"), join(base, "..ratchet"))).toBe(false)
    expect(isInside(join(base, "tree"), base)).toBe(false)
  })
  test("isInside follows a symlinked parent of a path that does not exist yet", () => {
    const base = join(root, "inside-link")
    mkdirSync(join(base, "tree"), { recursive: true })
    symlinkSync(join(base, "tree"), join(base, "link"))
    expect(isInside(join(base, "tree"), join(base, "link", "new", "deeper"))).toBe(true)
    expect(isInside(join(base, "tree"), join(base, "elsewhere", "new"))).toBe(false)
  })
  test("re-creating a run id after its worktree and branch were deleted is refused; the old data stays", () => {
    const repo = makeRepo()
    const ws = open(repo)
    writeFileSync(join(ws.runDir, "marker"), "old")
    git(repo, "worktree", "remove", "--force", ws.path)
    git(repo, "branch", "-D", ws.branch)
    expect(() => open(repo)).toThrow(/already exists/)
    expect(readFileSync(join(ws.runDir, "marker"), "utf8")).toBe("old")
    expect(() => openRunWorkspace({ repo, run: "r1" })).toThrow()
  })
  test("a failed creation releases the reservation so the id can be used", () => {
    const repo = makeRepo()
    expect(() => createRunWorkspace({ repo, run: "r2", base: "no-such-ref", useWt: false })).toThrow()
    expect(existsSync(runDir(repo, "r2"))).toBe(false)
    expect(open(repo, "r2").run).toBe("r2")
  })
  test("resuming an existing run reopens the same worktree and run directory", () => {
    const repo = makeRepo()
    const ws = open(repo)
    const info = JSON.parse(readFileSync(join(ws.runDir, "run.json"), "utf8"))
    expect(info.run).toBe("r1")
    expect(info.identity).toEqual(ws.identity)
    expect(typeof info.createdAt).toBe("string")
    const again = openRunWorkspace({ repo, run: "r1" })
    expect(again.path).toBe(ws.path)
    expect(again.runDir).toBe(ws.runDir)
    expect(again.identity).toEqual(ws.identity)
  })
  test("resume works while the run worktree is detached", () => {
    const repo = makeRepo()
    const ws = open(repo)
    git(ws.path, "checkout", "--detach")
    const again = openRunWorkspace({ repo, run: "r1" })
    expect(again.path).toBe(ws.identity.root)
    expect(again.identity).toEqual(ws.identity)
  })
  test("resume refuses a missing run directory and a run directory without run.json", () => {
    const repo = makeRepo()
    expect(() => openRunWorkspace({ repo, run: "nope" })).toThrow(/does not exist/)
    mkdirSync(runDir(repo, "bare"), { recursive: true })
    expect(() => openRunWorkspace({ repo, run: "bare" })).toThrow(/run\.json/)
  })
})
