/**
 * `/ratchet finalize` (spec: Finish outputs). Groups kept commits into sets that share no file, creates
 * one branch per set from the merge base and runs the gates on each branch alone, because changes in
 * different files can still depend on each other.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runGit } from "./workspace.ts"

export type KeptCommit = { sha: string; summary: string; files: string[] }
export type Group = { commits: KeptCommit[]; files: string[] }

/** Git through the workspace module's runner: no inherited GIT_DIR, GIT_INDEX_FILE or the like can redirect it. */
const git = (cwd: string, args: string[]): string => runGit(cwd, args)

/**
 * The temporary checkout is the directory that was just created, a clean linked worktree of `repo`,
 * detached at `base`. Anything else (a redirected git, a reused path) stops the replay before it can
 * touch a repository.
 */
export function assertTempCheckout(repo: string, wt: string, base: string): void {
  const top = realpathSync(git(wt, ["rev-parse", "--show-toplevel"]))
  if (top !== realpathSync(wt)) throw new Error(`the temporary checkout resolves to ${top}, not ${wt}`)
  const common = (d: string) => realpathSync(resolve(d, git(d, ["rev-parse", "--git-common-dir"])))
  if (common(wt) !== common(repo)) throw new Error("the temporary checkout does not belong to the run repository")
  if (git(wt, ["rev-parse", "HEAD"]) !== git(repo, ["rev-parse", "--verify", `${base}^{commit}`])) throw new Error("the temporary checkout is not at the base commit")
  if (git(wt, ["status", "--porcelain"]) !== "") throw new Error("the temporary checkout is not clean")
}

export function keptCommitInfo(repo: string, sha: string): KeptCommit {
  const files = git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]).split("\n").filter(Boolean)
  return { sha, summary: git(repo, ["log", "-1", "--format=%s", sha]), files }
}

/** Sets of commits linked by shared files, in the order of each set's first commit. */
export function groupByFiles(commits: readonly KeptCommit[]): Group[] {
  const parent = commits.map((_, i) => i)
  const find = (i: number): number => {
    let r = i
    while (parent[r] !== r) r = parent[r] as number
    return r
  }
  const owner = new Map<string, number>()
  commits.forEach((c, i) => {
    for (const f of c.files) {
      const o = owner.get(f)
      if (o === undefined) owner.set(f, i)
      else parent[find(i)] = find(o)
    }
  })
  const groups = new Map<number, Group>()
  commits.forEach((c, i) => {
    const root = find(i)
    const g = groups.get(root) ?? { commits: [], files: [] }
    g.commits.push(c)
    for (const f of c.files) if (!g.files.includes(f)) g.files.push(f)
    groups.set(root, g)
  })
  return [...groups.values()].map((g) => ({ ...g, files: [...g.files].sort() })).sort((a, b) => commits.indexOf(a.commits[0] as KeptCommit) - commits.indexOf(b.commits[0] as KeptCommit))
}

export const branchName = (run: string, n: number): string => `ratchet/${run}-f${n}`

export function proposalText(run: string, groups: readonly Group[]): string {
  const lines = [`Split ${groups.reduce((n, g) => n + g.commits.length, 0)} kept change(s) into ${groups.length} branch(es) that share no file:`, ""]
  groups.forEach((g, i) => {
    lines.push(`${branchName(run, i + 1)}: ${g.commits.map((c) => c.summary).join("; ")} (${g.files.join(", ")})`)
  })
  return lines.join("\n")
}

export type GateCheck = (cwd: string, branch: string) => Promise<{ ok: boolean; detail: string }>
export type BranchResult = { branch: string; commits: string[]; ok: boolean; detail: string }

/** One branch per set from `base`, each checked alone in a temporary worktree. */
export async function createBranches(o: { repo: string; base: string; run: string; groups: readonly Group[]; check: GateCheck }): Promise<BranchResult[]> {
  const results: BranchResult[] = []
  for (const [i, g] of o.groups.entries()) {
    const branch = branchName(o.run, i + 1)
    const commits = g.commits.map((c) => c.sha)
    const exists = (() => {
      try {
        git(o.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
        return true
      } catch {
        return false
      }
    })()
    if (exists) {
      results.push({ branch, commits, ok: false, detail: `branch ${branch} exists; it was left as it is` })
      continue
    }
    const dir = mkdtempSync(join(tmpdir(), "ratchet-final-"))
    const wt = join(dir, "wt")
    try {
      git(o.repo, ["worktree", "add", "--detach", wt, o.base])
      try {
        assertTempCheckout(o.repo, wt, o.base)
      } catch (e) {
        results.push({ branch, commits, ok: false, detail: `temporary checkout refused: ${(e as Error).message.split("\n")[0]}` })
        continue
      }
      try {
        for (const sha of commits) git(wt, ["cherry-pick", "--allow-empty", sha])
      } catch (e) {
        try {
          git(wt, ["cherry-pick", "--abort"])
        } catch {
          // Nothing to abort.
        }
        results.push({ branch, commits, ok: false, detail: `cherry-pick failed: ${(e as Error).message.split("\n")[0]}` })
        continue
      }
      git(o.repo, ["branch", branch, git(wt, ["rev-parse", "HEAD"])])
      const gate = await o.check(wt, branch).catch((e: unknown) => ({ ok: false, detail: `gate check crashed: ${(e as Error).message}` }))
      results.push({ branch, commits, ok: gate.ok, detail: gate.detail })
    } finally {
      try {
        git(o.repo, ["worktree", "remove", "--force", wt])
      } catch {
        // Already gone.
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return results
}
