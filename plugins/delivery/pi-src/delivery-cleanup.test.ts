import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { devNull, hostname, tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent"
import { withLease } from "@srobroek/opencode-lib/lease-lock"
import { readReports, runningDirectory, runningLeaseFile, writeReport } from "@srobroek/opencode-lib/running-reports"
import { writeClaim } from "@srobroek/opencode-lib/worktree-claims"
import { setHold } from "@srobroek/opencode-lib/worktree-locks"
import { TOOL_FIRST_LINE } from "../../../scripts/check-descriptions.ts"
import { CLEANUP_INPUT, CLEANUP_OUTPUT } from "../opencode/src/cleanup-tool.ts"
import { type CliResult, type CliRunner, runCli, SAFE_GIT_ARGS } from "../opencode/src/forge-adapter.ts"
import { buildReceipt, type LandingReceipt, receiptDirectory, repoKey, repositoryContext, writeReceipt } from "../opencode/src/landing-receipt.ts"
import pkg from "../package.json" with { type: "json" }
import delivery, { type CleanupTool, cleanupTool, commonDriftReason, DESCRIPTION, type PiCleanupDeps, sessionCoordination } from "./delivery-cleanup.ts"
import { deliverySettings } from "./host.ts"

// Each test builds real Git repositories (a bare remote, a checkout, a linked worktree, a merge)
// and runs real git for everything but the forge reads: 2.3-5.8 s per test, 46 s for the file, on
// a developer machine whose endpoint scanner slows every spawn. 30 s leaves five times that.
setDefaultTimeout(30_000)

const ROOTS: string[] = []
afterAll(() => {
  for (const root of ROOTS) rmSync(root, { recursive: true, force: true })
})

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" }

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: GIT_ENV }).trim()
}

function scratch(name: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `delivery-pi-${name}-`)))
  ROOTS.push(root)
  return root
}

/** A checkout with an `origin` bare remote and one commit on main. */
function checkout(root: string, name: string): { main: string; bare: string } {
  const bare = join(root, `${name}.git`)
  const main = join(root, name)
  mkdirSync(bare)
  git(bare, ["init", "--bare", "-q", "--template="])
  mkdirSync(main)
  git(main, ["init", "-q", "-b", "main", "--template="])
  git(main, ["config", "user.email", "delivery@example.test"])
  git(main, ["config", "user.name", "Delivery Test"])
  writeFileSync(join(main, "base.txt"), "base\n")
  git(main, ["add", "base.txt"])
  git(main, ["commit", "-q", "-m", "base"])
  git(main, ["remote", "add", "origin", bare])
  git(main, ["push", "-q", "-u", "origin", "main"])
  return { main, bare }
}

type Landed = { root: string; main: string; linked: string; branch: string; head: string; merge: string; receipt: LandingReceipt; receiptPath: string; env: NodeJS.ProcessEnv }

/**
 * A PR that landed: its worktree's branch was pushed, merged into main and deleted on the remote, and
 * the landing receipt `delivery_land` writes is on disk. The repository has no Beads ledger.
 */
async function landed(name: string): Promise<Landed> {
  const root = scratch(name)
  const { main, bare } = checkout(root, "main")
  const branch = `feat/${name}`
  const linked = join(root, "linked")
  git(main, ["worktree", "add", "-q", "-b", branch, linked])
  writeFileSync(join(linked, "feature.txt"), "feature\n")
  git(linked, ["add", "feature.txt"])
  git(linked, ["commit", "-q", "-m", "feature"])
  git(linked, ["push", "-q", "-u", "origin", branch])
  const head = git(linked, ["rev-parse", "HEAD"])
  git(main, ["merge", "-q", "--no-ff", branch, "-m", "merge feature"])
  const merge = git(main, ["rev-parse", "HEAD"])
  git(main, ["push", "-q", "origin", "main"])
  git(bare, ["update-ref", "-d", `refs/heads/${branch}`])
  const env = { ...process.env, DELIVERY_RECEIPTS_DIR: join(root, "receipts") }
  const key = await repoKey(main)
  if (key === null) throw new Error("fixture repository has no key")
  const receipt = buildReceipt({
    emitter: { plugin: pkg.name, version: pkg.version, tool: "delivery_land" },
    repo: { key, canonicalRoot: main, remote: "origin", forge: "github", nameWithOwner: "owner/repo" },
    pr: {
      number: 17,
      url: "https://github.com/owner/repo/pull/17",
      state: "MERGED",
      baseRefName: "main",
      headRefName: branch,
      headRefOid: head,
      mergeCommitOid: merge,
      mergedAt: "2027-01-15T08:00:00.000Z",
    },
    branch: { name: branch, deletedRemote: true, remoteAbsenceVerifiedAt: "2027-01-15T08:00:01.000Z", autoDeleteSetting: "on" },
    worktree: { path: linked, removed: false, localRefDeleted: false, absenceVerifiedAt: null },
    beads: { ids: [], ledgerActive: false },
    proof: { method: "gh pr view", observedAt: "2027-01-15T08:00:00.000Z", evidence: { state: "MERGED" } },
    outcome: "landed",
  })
  const receiptPath = writeReceipt(receipt, receiptDirectory(env, key))
  return { root, main, linked, branch, head, merge, receipt, receiptPath, env }
}

const ok = (stdout: string, exitCode = 0): CliResult => ({ ok: true, exitCode, stdout, stderr: "" })

/**
 * Real git, except the forge: `gh` answers for the landed PR, and `git remote get-url` names a
 * GitHub repository (the fixture's real remote is a local path, which names none). A checkout under
 * `others` names that repository instead.
 */
function forge(f: Landed, others: Record<string, string> = {}): CliRunner {
  return (argv, options) => {
    const git = argv[0] === "git" ? argv.slice(1 + SAFE_GIT_ARGS.length) : []
    if (argv[0] === "gh" && argv[2] === "graphql") return ok(JSON.stringify({ data: { repository: { nameWithOwner: "owner/repo", ref: null } } }))
    if (argv[0] === "gh") {
      const { pr } = f.receipt
      return ok(JSON.stringify({ ...pr, mergeCommit: { oid: pr.mergeCommitOid } }))
    }
    if (git[0] === "remote" && git[1] === "get-url") {
      const other = Object.entries(others).find(([dir]) => options.cwd?.startsWith(dir))
      return ok(`https://github.com/${other?.[1] ?? "owner/repo"}.git\n`)
    }
    if (git.includes("ls-remote")) return ok("", 2)
    return runCli(argv, options)
  }
}

function deps(f: Landed, others: Record<string, string> = {}): PiCleanupDeps {
  return { cleanup: { run: forge(f, others), env: f.env, processProbe: async () => ({ state: "clear" as const }) }, lock: { waitMs: 5_000 } }
}

/** A tool context whose UI fails the test if anything asks. */
function context(cwd: string, hasUI: boolean): ExtensionToolContext {
  const ask = async () => {
    throw new Error("delivery_cleanup must not ask")
  }
  return { cwd, hasUI, ui: { confirm: ask, select: ask, input: ask } } as unknown as ExtensionToolContext
}

async function call(tool: CleanupTool, params: object, ctx: ExtensionToolContext, signal?: AbortSignal) {
  const result = await tool.execute("call_1", params as never, signal, undefined, ctx)
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("")
  return { ...result, text, output: result.structuredContent as Record<string, unknown> }
}

const branchExists = (f: Landed) => git(f.main, ["branch", "--list", f.branch]) !== ""

describe("registration", () => {
  test("the extension registers one tool, delivery_cleanup, with the OpenCode schemas and OMP's exec tier", () => {
    const tools: CleanupTool[] = []
    delivery({ registerTool: (tool: CleanupTool) => void tools.push(tool) } as unknown as ExtensionAPI)
    expect(tools.map((tool) => tool.name)).toEqual(["delivery_cleanup"])
    const [tool] = tools as [CleanupTool]
    expect(tool.parameters).toBe(CLEANUP_INPUT as never)
    expect(tool.outputSchema).toBe(CLEANUP_OUTPUT as never)
    expect(tool.approval).toBe("exec")
    expect(tool.description).toBe(DESCRIPTION)
  })

  test("the first description line fits the limit every tool listing keeps", () => {
    expect(DESCRIPTION.split("\n", 1)[0]?.length ?? 0).toBeLessThanOrEqual(TOOL_FIRST_LINE)
  })
})

describe("an explicit cleanup in the session's repository", () => {
  test("without a UI, it removes the worktree and local branch, writes the continuation receipt and asks nothing", async () => {
    const f = await landed("removes")
    const result = await call(cleanupTool(deps(f)), { pr: 17 }, context(f.main, false))
    expect(result.output).toMatchObject({ ok: true, alreadyCleaned: false, branch: f.branch, worktree: f.linked, remoteBranchAbsence: "absent" })
    expect(result.text).toStartWith(`delivery_cleanup removed worktree ${f.linked}, local branch ${f.branch}; remote branch absent.`)
    expect(result.text).toContain(`\nreceipt: ${result.output.receiptPath}`)
    expect(result.output.receiptPath).not.toBe(f.receiptPath)
    expect((result.output.receipt as LandingReceipt).worktree).toMatchObject({ path: f.linked, removed: true, localRefDeleted: true })
    // details is the output without the receipt, which lives on disk.
    expect(result.details).toEqual(Object.fromEntries(Object.entries(result.output).filter(([key]) => key !== "receipt")))
    expect(existsSync(f.linked)).toBe(false)
    expect(branchExists(f)).toBe(false)
  })

  test("a removal that stops part-way is reported as attempted and unverified, with no receipt written and the tree to inspect", async () => {
    const f = await landed("partly")
    const real = forge(f)
    // `git worktree remove` deletes one file, then fails: the tree is partly gone and still registered.
    const run: CliRunner = (argv, options) => {
      const git = argv[0] === "git" ? argv.slice(1 + SAFE_GIT_ARGS.length) : []
      if (git.includes("worktree") && git.includes("remove")) {
        rmSync(join(f.linked, "feature.txt"))
        return { ok: true, exitCode: 1, stdout: "", stderr: "error: failed to delete 'build': Permission denied\n" }
      }
      return real(argv, options)
    }
    const result = await call(cleanupTool({ ...deps(f), cleanup: { run, env: f.env } }), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.output).toMatchObject({ ok: true, alreadyCleaned: false, partlyRemoved: true, removed: [], receiptPath: f.receiptPath })
    expect(result.text).toStartWith(`delivery_cleanup: removal attempted, partly removed, unverified: ${f.linked}`)
    expect(result.text).toContain("no continuation receipt")
    expect(result.text).toContain(`inspect ${f.linked}`)
    expect(result.text).toEndWith(`\nreceipt: ${f.receiptPath}`)
    expect(branchExists(f)).toBe(true)
  })

  test("the tool input reaches cleanupDelivery unchanged: a pr that is not the receipt's is refused", async () => {
    const f = await landed("mismatch")
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath, pr: 18 }, context(f.main, true))
    expect(result.output.ok).toBe(false)
    expect(result.text).toStartWith("delivery_cleanup refused: pr")
    expect(result.text).toContain("18")
    expect(existsSync(f.linked)).toBe(true)
  })

  test("the session directory is the tool context's cwd: a call from inside the target is refused", async () => {
    const f = await landed("inside")
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.linked, false))
    expect(result.text).toStartWith("delivery_cleanup refused: worktree.invocationCwd")
    expect(existsSync(f.linked)).toBe(true)
  })

  test("the call's abort signal stops it before the removal", async () => {
    const f = await landed("aborted")
    const controller = new AbortController()
    controller.abort()
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.main, false), controller.signal)
    expect(result.output.ok).toBe(false)
    expect(existsSync(f.linked)).toBe(true)
    expect(branchExists(f)).toBe(true)
  })

  test("without a UI, a dirty worktree is refused with the reason and nothing is removed", async () => {
    const f = await landed("dirty")
    writeFileSync(join(f.linked, "scratch.txt"), "not committed\n")
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.output).toEqual({ ok: false, reason: expect.stringMatching(/^worktree\.status:/) })
    expect(result.text).toStartWith("delivery_cleanup refused: worktree.status:")
    expect(existsSync(join(f.linked, "scratch.txt"))).toBe(true)
    expect(branchExists(f)).toBe(true)
  })

  test("a worktree a lane claims is deferred to its owner, untouched", async () => {
    const f = await landed("claimed")
    const common = (await repositoryContext(f.main))?.commonDir as string
    writeClaim(common, { directory: f.linked, branch: f.branch, sessionID: "lane", parentID: "lead", createdAt: 1 })
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.output).toEqual({ ok: true, deferred: "owned by subagent-worktree lane; removed by its owner once finished" })
    expect(result.text).toBe("delivery_cleanup deferred: owned by subagent-worktree lane; removed by its owner once finished")
    expect(existsSync(f.linked)).toBe(true)
  })

  test("background work recorded for the worktree holds the removal, read under the lock", async () => {
    const f = await landed("held")
    const common = (await repositoryContext(f.main))?.commonDir as string
    setHold(common, f.linked, "s1", [{ kind: "bash", id: "b1" }], Date.now())
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.text).toStartWith("delivery_cleanup refused: worktree.held: observed session s1 has 1 background job(s) running (bash b1)")
    expect(existsSync(f.linked)).toBe(true)
    expect(branchExists(f)).toBe(true)
  })

  // An OpenCode server's idle hook wrote the report; Pi has no session lookup, so a job it cannot place holds.
  test.each([
    ["a shell whose command names the worktree", (f: Landed) => ({ kind: "shell", sessionID: "ses_a", shellID: "sh1", command: `tail -f ${f.linked}/log` })],
    ["a job whose session location cannot be resolved", () => ({ kind: "subagent", sessionID: "ses_a", childSessionID: "ses_child" })],
  ])("a running report of an OpenCode server holds the removal: %s", async (_name, job) => {
    const f = await landed("opencode-report")
    writeReport(receiptDirectory(f.env), { sessionID: "ses_a", jobs: [job(f)], at: Date.now(), pid: process.pid, host: hostname(), instance: "opencode-server" })
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.text).toStartWith("delivery_cleanup refused: worktree.held")
    expect(existsSync(f.linked)).toBe(true)
    expect(branchExists(f)).toBe(true)
  })

  const reportOf = (command: string, sessionID = "ses_a") => ({
    sessionID,
    jobs: [{ kind: "shell", sessionID, shellID: "sh1", command }],
    at: Date.now(),
    pid: process.pid,
    host: hostname(),
    instance: "opencode-server",
  })

  /** What an OpenCode server's idle hook does: its report through the real writer API, under the store's lease. */
  const writeUnderLease = (f: Landed, report: ReturnType<typeof reportOf>) =>
    withLease(runningLeaseFile(receiptDirectory(f.env)), { owner: "opencode writer", waitMs: 10_000 }, () => writeReport(receiptDirectory(f.env), report))

  // The reports are read at the final check, after the proofs: a report written while the proofs run is seen.
  test("a report written during the proofs refuses the removal", async () => {
    const f = await landed("opencode-report-during-proofs")
    const real = forge(f)
    let written = false
    let statuses = 0
    const run: CliRunner = async (argv, options) => {
      const git = argv[0] === "git" ? argv.slice(1 + SAFE_GIT_ARGS.length) : []
      // The first status is the proofs outside the removal section; the second is its own, inside it.
      if (git.includes("status") && ++statuses === 2) {
        await writeUnderLease(f, reportOf(`tail -f ${f.linked}/log`, "ses_late"))
        written = true
      }
      return real(argv, options)
    }
    const result = await call(cleanupTool({ ...deps(f), cleanup: { run, env: f.env } }), { receipt: f.receiptPath }, context(f.main, false))
    expect(written).toBe(true)
    expect(result.text).toContain("session ses_late has a shell running that names the worktree")
    expect(existsSync(f.linked)).toBe(true)
  })

  // The lease is Pi's from the final check to the end of the removal: a writer that starts meanwhile waits for it.
  test("a writer that starts while the worktree is being removed waits for the lease until the removal ends", async () => {
    const f = await landed("opencode-report-during-removal")
    const real = forge(f)
    let writer: Promise<unknown> | undefined
    let settled = false
    let settledDuringRemoval: boolean | undefined
    const run: CliRunner = async (argv, options) => {
      const git = argv[0] === "git" ? argv.slice(1 + SAFE_GIT_ARGS.length) : []
      if (git.includes("worktree") && git.includes("remove")) {
        writer = writeUnderLease(f, reportOf("sleep 60", "ses_late")).then(() => {
          settled = true
        })
        await Bun.sleep(500)
        settledDuringRemoval = settled
      }
      return real(argv, options)
    }
    const result = await call(cleanupTool({ ...deps(f), cleanup: { run, env: f.env } }), { receipt: f.receiptPath }, context(f.main, false))
    await writer
    expect(result.output).toMatchObject({ ok: true })
    expect(existsSync(f.linked)).toBe(false)
    expect(settledDuringRemoval).toBe(false)
    expect(readReports(receiptDirectory(f.env)).reports.map((report) => report.sessionID)).toEqual(["ses_late"])
  })

  // Git registers the worktree by one spelling (here a path through a symlinked parent), the receipt by another.
  test("a report that names only the spelling git registered refuses the removal", async () => {
    const f = await landed("opencode-report-git-spelling")
    const home = join(scratch("opencode-report-git-spelling-home"), "home")
    symlinkSync(f.root, home, "dir")
    const registered = join(home, "linked")
    const real = forge(f)
    // `git worktree list` names the worktree through the symlinked parent; the receipt keeps the canonical path.
    const run: CliRunner = async (argv, options) => {
      const result = await real(argv, options)
      const git = argv[0] === "git" ? argv.slice(1 + SAFE_GIT_ARGS.length) : []
      return git[0] === "worktree" && git[1] === "list" ? { ...result, stdout: result.stdout.replaceAll(f.linked, registered) } : result
    }
    writeReport(receiptDirectory(f.env), reportOf(`tail -f ${registered}/log`))
    const result = await call(cleanupTool({ ...deps(f), cleanup: { run, env: f.env } }), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.text).toContain("names the worktree")
    expect(existsSync(f.linked)).toBe(true)
  })

  test("a malformed report file holds the removal", async () => {
    const f = await landed("opencode-report-malformed")
    mkdirSync(runningDirectory(receiptDirectory(f.env)), { recursive: true })
    writeFileSync(join(runningDirectory(receiptDirectory(f.env)), "bad.json"), JSON.stringify({ sessionID: "ses_a", jobs: [], at: 1, pid: "x", host: "h", instance: "i" }))
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.text).toContain("running-work reports cannot be read")
    expect(existsSync(f.linked)).toBe(true)
  })

  test("a running report whose process is gone does not hold the removal", async () => {
    const f = await landed("opencode-report-dead")
    const dead = Number(execFileSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).trim())
    writeReport(receiptDirectory(f.env), {
      sessionID: "ses_a",
      jobs: [{ kind: "shell", sessionID: "ses_a", shellID: "sh1", command: `tail -f ${f.linked}/log` }],
      at: Date.now(),
      pid: dead,
      host: hostname(),
      instance: "opencode-server",
    })
    const result = await call(cleanupTool(deps(f)), { receipt: f.receiptPath }, context(f.main, false))
    expect(result.output).toMatchObject({ ok: true })
    expect(existsSync(f.linked)).toBe(false)
  })

  test("a second call reports the worktree already cleaned and writes nothing", async () => {
    const f = await landed("twice")
    const tool = cleanupTool(deps(f))
    const first = await call(tool, { receipt: f.receiptPath }, context(f.main, false))
    const second = await call(tool, { receipt: first.output.receiptPath as string }, context(f.main, false))
    expect(second.output).toMatchObject({ ok: true, alreadyCleaned: true, removed: [] })
    expect(second.text).toStartWith("delivery_cleanup: nothing to remove.")
  })

  test("two concurrent calls on one receipt: one removes, the other finds it already cleaned, neither refuses", async () => {
    const f = await landed("concurrent")
    const ctx = context(f.main, false)
    // A stub probe: the real one (lsof on macOS) would make the 5 s fixture wait depend on probe latency.
    const clear = async () => ({ state: "clear" as const })
    const stubbed = () => ({ ...deps(f), cleanup: { ...deps(f).cleanup, processProbe: clear } })
    const results = await Promise.all([1, 2].map(() => call(cleanupTool(stubbed()), { receipt: f.receiptPath }, ctx)))
    const outputs = results.map((result) => result.output)
    expect(outputs.every((output) => output.ok === true)).toBe(true)
    expect(outputs.map((output) => output.alreadyCleaned).sort()).toEqual([false, true])
    expect(existsSync(f.linked)).toBe(false)
  })
})

describe("another repository, named by repoPath or worktree", () => {
  // The session runs in repository A; the PR landed in B (`owner/repo`, the fixture's `main`).
  const session = (f: Landed) => checkout(f.root, "session").main

  test("repo and repoPath naming B's clone: the cleanup runs in that clone and removes the worktree and branch", async () => {
    const f = await landed("other-clone")
    const a = session(f)
    const result = await call(cleanupTool(deps(f, { [a]: "session/repo" })), { repo: "owner/repo", repoPath: f.main, pr: 17 }, context(a, false))
    expect(result.output).toMatchObject({ ok: true, alreadyCleaned: false, branch: f.branch, worktree: f.linked })
    expect(existsSync(f.linked)).toBe(false)
    expect(branchExists(f)).toBe(false)
  })

  test("repo and worktree naming B's worktree: the cleanup runs in B and removes it", async () => {
    const f = await landed("other-worktree-named")
    const a = session(f)
    const result = await call(cleanupTool(deps(f, { [a]: "session/repo" })), { repo: "owner/repo", worktree: f.linked }, context(a, false))
    expect(result.output).toMatchObject({ ok: true, alreadyCleaned: false, branch: f.branch, worktree: f.linked })
    expect(existsSync(f.linked)).toBe(false)
  })

  test("a lane claim in B's common directory defers the cleanup to its owner, untouched", async () => {
    const f = await landed("other-claimed")
    const a = session(f)
    const common = (await repositoryContext(f.main))?.commonDir as string
    writeClaim(common, { directory: f.linked, branch: f.branch, sessionID: "lane", parentID: "lead", createdAt: 1 })
    const result = await call(cleanupTool(deps(f, { [a]: "session/repo" })), { repo: "owner/repo", repoPath: f.main, pr: 17 }, context(a, false))
    expect(result.output).toEqual({ ok: true, deferred: "owned by subagent-worktree lane; removed by its owner once finished" })
    expect(existsSync(f.linked)).toBe(true)
  })

  test("background work held in B's common directory refuses the removal", async () => {
    const f = await landed("other-held")
    const a = session(f)
    const common = (await repositoryContext(f.main))?.commonDir as string
    setHold(common, f.linked, "s1", [{ kind: "bash", id: "b1" }], Date.now())
    const result = await call(cleanupTool(deps(f, { [a]: "session/repo" })), { repo: "owner/repo", repoPath: f.main, pr: 17 }, context(a, false))
    expect(result.text).toStartWith("delivery_cleanup refused: worktree.held: observed session s1 has 1 background job(s) running (bash b1)")
    expect(existsSync(f.linked)).toBe(true)
  })

  test("repoPath whose remotes do not name repo: refused, and nothing is removed", async () => {
    const f = await landed("other-mismatch")
    const a = session(f)
    const result = await call(cleanupTool(deps(f, { [a]: "session/repo" })), { repo: "else/repo", repoPath: f.main, pr: 17 }, context(a, false))
    expect(result.output.ok).toBe(false)
    expect(result.output.reason).toStartWith('repoPath: observed')
    expect(existsSync(f.linked)).toBe(true)
  })

  test("a session directory inside B's landed worktree: refused before any removal, nothing changed", async () => {
    const f = await landed("other-inside")
    // Session repository A is a nested checkout inside the worktree the cleanup would remove.
    const { main: nested } = checkout(f.linked, "nested")
    const result = await call(cleanupTool(deps(f, { [nested]: "session/repo" })), { repo: "owner/repo", repoPath: f.main, pr: 17 }, context(nested, false))
    expect(result.output.ok).toBe(false)
    expect(result.output.reason).toStartWith(`worktree.invocationCwd: observed ${JSON.stringify(nested)}`)
    expect(existsSync(f.linked)).toBe(true)
    expect(branchExists(f)).toBe(true)
    expect(existsSync(join(nested, "base.txt"))).toBe(true)
  })

  test("a coordination bound to a verified common directory fails closed when the clone now resolves to another one", async () => {
    const f = await landed("other-drift")
    const a = session(f)
    const verified = join(f.root, "elsewhere.git")
    const coordination = await sessionCoordination(a).coordinate({ common: verified, root: f.main })
    if ("ok" in coordination) throw new Error(`expected hooks, got ${coordination.reason}`)
    const observed = (await repositoryContext(f.main))?.commonDir as string
    const reason = commonDriftReason(f.main, verified, observed)
    let ran = 0
    const proof = await coordination.proofSection?.(f.linked, async () => ++ran)
    const removal = await coordination.removalSection?.(f.linked, async () => {
      ran++
      return { ok: false, reason: "must not run" }
    })
    expect(proof).toEqual({ ok: false, reason })
    expect(removal).toEqual({ ok: false, reason })
    expect(ran).toBe(0)
    expect(existsSync(f.linked)).toBe(true)
  })

  test("a worktree of another repository without repo: refused, and nothing in it is removed", async () => {
    const f = await landed("other-worktree")
    const { main: other } = checkout(f.root, "other")
    const foreign = join(f.root, "foreign")
    git(other, ["worktree", "add", "-q", "-b", "feat/foreign", foreign])
    const result = await call(cleanupTool(deps(f)), { worktree: foreign }, context(f.main, false))
    expect(result.text).toStartWith("delivery_cleanup refused: worktree.owner")
    expect(existsSync(foreign)).toBe(true)
    expect(existsSync(f.linked)).toBe(true)
  })
})

test("deliverySettings reads the delivery key's gitlabHosts and warns when that key is unusable", () => {
  const path = join(scratch("settings"), "settings.json")
  writeFileSync(path, JSON.stringify({ delivery: { gitlabHosts: ["gitlab.example.org", "not a host"] } }))
  expect(deliverySettings(path)).toEqual({ gitlabHosts: ["gitlab.example.org"], confirm: true, warning: undefined })
  writeFileSync(path, JSON.stringify({ delivery: { confirm: false } }))
  expect(deliverySettings(path).confirm).toBe(false)
  writeFileSync(path, JSON.stringify({ delivery: { confirm: "no" } }))
  expect(deliverySettings(path).confirm).toBe(true)
  writeFileSync(path, JSON.stringify({ delivery: "yes" }))
  const unusable = deliverySettings(path)
  expect(unusable.gitlabHosts).toEqual([])
  expect(unusable.confirm).toBe(true)
  expect(unusable.warning).toContain('the "delivery" key')
  expect(deliverySettings(join(scratch("absent"), "settings.json"))).toEqual({ gitlabHosts: [], confirm: true, warning: undefined })
})
