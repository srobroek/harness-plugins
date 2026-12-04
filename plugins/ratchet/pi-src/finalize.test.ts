import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBranches, groupByFiles, keptCommitInfo, proposalText } from "./finalize.ts"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-finalize-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

function repoWithCommits(name: string, edits: Record<string, string>[]): { dir: string; base: string; shas: string[] } {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "t@t")
  git(dir, "config", "user.name", "t")
  for (const f of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(dir, f), "0\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "base")
  const base = git(dir, "rev-parse", "HEAD")
  const shas: string[] = []
  edits.forEach((files, i) => {
    for (const [f, v] of Object.entries(files)) writeFileSync(join(dir, f), `${v}\n`)
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "-m", `change ${i + 1}`)
    shas.push(git(dir, "rev-parse", "HEAD"))
  })
  return { dir, base, shas }
}

describe("groupByFiles", () => {
  test("commits that share a file land in one set, others stay apart", () => {
    const groups = groupByFiles([
      { sha: "1", summary: "s1", files: ["a.txt"] },
      { sha: "2", summary: "s2", files: ["b.txt"] },
      { sha: "3", summary: "s3", files: ["a.txt", "c.txt"] },
      { sha: "4", summary: "s4", files: ["c.txt"] },
    ])
    expect(groups.map((g) => g.commits.map((c) => c.sha))).toEqual([["1", "3", "4"], ["2"]])
    expect(groups[0]?.files).toEqual(["a.txt", "c.txt"])
  })

  test("no commits give no group", () => expect(groupByFiles([])).toEqual([]))
})

describe("createBranches on a temporary repo", () => {
  test("each branch is built from the merge base and holds only its set", async () => {
    const { dir, base, shas } = repoWithCommits("r1", [{ "a.txt": "1" }, { "b.txt": "1" }, { "a.txt": "2" }])
    const commits = shas.map((s) => keptCommitInfo(dir, s))
    expect(commits[2]?.files).toEqual(["a.txt"])
    const groups = groupByFiles(commits)
    expect(groups).toHaveLength(2)
    expect(proposalText("r1", groups)).toContain("ratchet/r1-f1")
    const seen: string[] = []
    const results = await createBranches({
      repo: dir,
      base,
      run: "r1",
      groups,
      check: async (cwd) => {
        seen.push(readFileSync(join(cwd, "b.txt"), "utf8").trim())
        return { ok: true, detail: "ok" }
      },
    })
    expect(results.map((r) => r.branch)).toEqual(["ratchet/r1-f1", "ratchet/r1-f2"])
    expect(results.every((r) => r.ok)).toBe(true)
    // Branch 1 holds the two changes to a.txt and not b.txt; branch 2 holds b.txt only.
    expect(git(dir, "show", "ratchet/r1-f1:a.txt")).toBe("2")
    expect(git(dir, "show", "ratchet/r1-f1:b.txt")).toBe("0")
    expect(git(dir, "show", "ratchet/r1-f2:a.txt")).toBe("0")
    expect(git(dir, "show", "ratchet/r1-f2:b.txt")).toBe("1")
    expect(git(dir, "rev-parse", "ratchet/r1-f1~2")).toBe(base)
    expect(git(dir, "rev-list", "--count", `${base}..ratchet/r1-f1`)).toBe("2")
    expect(seen).toEqual(["0", "1"])
  })

  test("inherited git variables cannot redirect the replay to another repository", async () => {
    const { dir, base, shas } = repoWithCommits("r3", [{ "a.txt": "1" }])
    const other = repoWithCommits("r3-other", [{ "z.txt": "1" }])
    const before = git(other.dir, "for-each-ref", "--format=%(refname)")
    const groups = groupByFiles(shas.map((s) => keptCommitInfo(dir, s)))
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE }
    process.env.GIT_DIR = join(other.dir, ".git")
    process.env.GIT_WORK_TREE = other.dir
    process.env.GIT_INDEX_FILE = join(other.dir, ".git", "index")
    try {
      const results = await createBranches({ repo: dir, base, run: "r3", groups, check: async () => ({ ok: true, detail: "ok" }) })
      expect(results.map((r) => r.ok)).toEqual([true])
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k)
        else process.env[k] = v
      }
    }
    expect(git(other.dir, "for-each-ref", "--format=%(refname)")).toBe(before)
    expect(git(other.dir, "status", "--porcelain")).toBe("")
    expect(git(dir, "rev-parse", "--verify", "ratchet/r3-f1")).toMatch(/^[0-9a-f]{40}$/)
  })

  test("a branch whose gate fails is reported and the others still run", async () => {
    const { dir, base, shas } = repoWithCommits("r2", [{ "a.txt": "1" }, { "b.txt": "1" }])
    const groups = groupByFiles(shas.map((s) => keptCommitInfo(dir, s)))
    const results = await createBranches({
      repo: dir,
      base,
      run: "r2",
      groups,
      check: async (cwd) => (existsSync(join(cwd, "a.txt")) && readFileSync(join(cwd, "a.txt"), "utf8") === "1\n" ? { ok: false, detail: "gate tests_pass false" } : { ok: true, detail: "ok" }),
    })
    expect(results.map((r) => r.ok)).toEqual([false, true])
    expect(results[0]?.detail).toContain("tests_pass")
  })

  test("leaves no temporary worktree behind", async () => {
    const { dir, base, shas } = repoWithCommits("r3", [{ "a.txt": "1" }])
    await createBranches({ repo: dir, base, run: "r3", groups: groupByFiles(shas.map((s) => keptCommitInfo(dir, s))), check: async () => ({ ok: true, detail: "" }) })
    expect(git(dir, "worktree", "list").split("\n")).toHaveLength(1)
  })

  test("refuses to overwrite an existing branch", async () => {
    const { dir, base, shas } = repoWithCommits("r4", [{ "a.txt": "1" }])
    git(dir, "branch", "ratchet/r4-f1", base)
    const results = await createBranches({ repo: dir, base, run: "r4", groups: groupByFiles(shas.map((s) => keptCommitInfo(dir, s))), check: async () => ({ ok: true, detail: "" }) })
    expect(results[0]?.ok).toBe(false)
    expect(results[0]?.detail).toContain("exists")
    expect(git(dir, "rev-parse", "ratchet/r4-f1")).toBe(base)
  })
})
