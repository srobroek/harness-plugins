import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionPinFor } from "@srobroek/opencode-lib/beads-store"
import { discoverWriteStore, type GitCommonDir, gitCommonDir, type WriteStore } from "./write-store.ts"

// Real Git fixtures: about 2 s in total at a load average of 40, against the 5 s default.
setDefaultTimeout(30_000)

const root = realpathSync(mkdtempSync(join(tmpdir(), "write-store-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
}
const repo = (name: string, ledger: boolean) => {
  const dir = join(root, name)
  mkdirSync(join(dir, "src"), { recursive: true })
  if (ledger) mkdirSync(join(dir, ".beads"))
  git(dir, "init", "-q")
  git(dir, "commit", "-q", "--allow-empty", "-m", "init")
  return dir
}

describe("discoverWriteStore", () => {
  test("finds the store the shell pin finds, and absence only where there is none", () => {
    const ledger = repo("ledger", true)
    const bare = repo("no-ledger", false)
    const linked = join(root, "ledger-wt")
    git(ledger, "worktree", "add", "-q", linked, "-b", "side")
    mkdirSync(join(linked, "deep"))
    const plain = join(root, "plain")
    mkdirSync(plain)
    const plainLedger = join(root, "plain-ledger")
    mkdirSync(join(plainLedger, ".beads"), { recursive: true })
    for (const dir of [ledger, join(ledger, "src"), linked, join(linked, "deep"), bare, join(bare, "src"), plain, plainLedger]) {
      const pin = sessionPinFor(dir)
      const expected: WriteStore = pin === undefined ? { kind: "absent" } : { kind: "found", store: pin }
      expect({ dir, found: discoverWriteStore(dir) }).toEqual({ dir, found: expected })
    }
  })

  test("a .git Git cannot read beside a .beads is unknown", () => {
    const broken = join(root, "broken")
    mkdirSync(join(broken, ".beads"), { recursive: true })
    writeFileSync(join(broken, ".git"), "garbage\n")
    expect(discoverWriteStore(broken)).toEqual({ kind: "unknown" })
  })

  test("an unavailable Git, a timeout, an unexplained failure or a malformed success is unknown, never absent", () => {
    const dir = join(root, "fake")
    mkdirSync(dir)
    const answers: Array<[string, ReturnType<GitCommonDir>]> = [
      ["unavailable", { error: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }), signal: null, status: null, stdout: "", stderr: "" }],
      ["timeout", { error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }), signal: "SIGTERM", status: null, stdout: "", stderr: "" }],
      ["killed", { signal: "SIGKILL", status: null, stdout: "", stderr: "" }],
      ["other failure", { signal: null, status: 128, stdout: "", stderr: "fatal: unsafe repository" }],
      ["empty success", { signal: null, status: 0, stdout: "", stderr: "" }],
      ["blank success", { signal: null, status: 0, stdout: "  \n", stderr: "" }],
      ["two lines", { signal: null, status: 0, stdout: `${dir}\n${dir}\n`, stderr: "" }],
      ["missing directory", { signal: null, status: 0, stdout: join(root, "nowhere", ".git"), stderr: "" }],
      ["a file", { signal: null, status: 0, stdout: join(root, "a-file"), stderr: "" }],
    ]
    writeFileSync(join(root, "a-file"), "x")
    for (const [name, answer] of answers) {
      expect({ name, found: discoverWriteStore(dir, () => answer) }).toEqual({ name, found: { kind: "unknown" } })
    }
  })

  test("\"not a git repository\" is absence only with no .git above", () => {
    const notRepo = { signal: null, status: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git" }
    const plain = join(root, "plain-fake")
    mkdirSync(plain)
    expect(discoverWriteStore(plain, () => notRepo)).toEqual({ kind: "absent" })
    mkdirSync(join(plain, ".beads"))
    expect(discoverWriteStore(plain, () => notRepo)).toEqual({ kind: "found", store: join(plain, ".beads") })
    const shadowed = join(root, "shadowed", "sub")
    mkdirSync(shadowed, { recursive: true })
    writeFileSync(join(root, "shadowed", ".git"), "gitdir: /elsewhere\n")
    expect(discoverWriteStore(shadowed, () => notRepo)).toEqual({ kind: "unknown" })
  })

  test("an exit-zero answer the checkout's own .git does not name is unknown, in direct and linked checkouts", () => {
    const primary = repo("forged", false)
    mkdirSync(join(primary, "src", "deep"), { recursive: true })
    const linked = join(root, "forged-wt")
    git(primary, "worktree", "add", "-q", linked, "-b", "side")
    mkdirSync(join(linked, "src", "deep"), { recursive: true })
    const unrelated = repo("forged-unrelated", true)
    const answer = (stdout: string): GitCommonDir => () => ({ signal: null, status: 0, stdout, stderr: "" })
    for (const dir of [join(primary, "src", "deep"), join(linked, "src", "deep")]) {
      // The real answer still works.
      expect({ dir, found: discoverWriteStore(dir, gitCommonDir) }).toEqual({ dir, found: { kind: "absent" } })
      const forgeries = [".\n", `${dir}\n`, `${root}\n`, `${join(unrelated, ".git")}\n`, `${join(primary, ".git", "worktrees", "forged-wt")}\n`]
      for (const forged of forgeries) {
        expect({ dir, forged, found: discoverWriteStore(dir, answer(forged)) }).toEqual({ dir, forged, found: { kind: "unknown" } })
      }
    }
    // A store beside the primary checkout is found from the linked one; a forged answer still is not trusted.
    mkdirSync(join(primary, ".beads"))
    expect(discoverWriteStore(join(linked, "src", "deep"), gitCommonDir)).toEqual({ kind: "found", store: join(primary, ".beads") })
    expect(discoverWriteStore(join(linked, "src", "deep"), answer(".\n"))).toEqual({ kind: "unknown" })
  })

  test("a .git that is a link, or a gitdir pointer that is malformed, is unknown even when Git answers", () => {
    const target = repo("link-target", false)
    const linkedGit = join(root, "link-git")
    mkdirSync(linkedGit)
    symlinkSync(join(target, ".git"), join(linkedGit, ".git"))
    expect(discoverWriteStore(linkedGit, gitCommonDir)).toEqual({ kind: "unknown" })
    const two = join(root, "two-lines")
    mkdirSync(two)
    writeFileSync(join(two, ".git"), `gitdir: ${join(target, ".git")}\ngitdir: /elsewhere\n`)
    const claims: GitCommonDir = () => ({ signal: null, status: 0, stdout: `${join(target, ".git")}\n`, stderr: "" })
    expect(discoverWriteStore(two, claims)).toEqual({ kind: "unknown" })
  })
})
