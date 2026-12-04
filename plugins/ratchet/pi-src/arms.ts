/**
 * Extra checkouts for interleaved arms (spec: Rigor > Interleaving). The candidate runs in the run
 * worktree; the parent and the baseline each need their own checkout at their commit, so the runner can
 * alternate them in one block. A checkout is a detached worktree under `.ratchet/<run>/arms/`.
 */

import { execFileSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { RunWorkspace } from "./workspace.ts"

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

const armDir = (ws: RunWorkspace, sha: string): string => join(ws.path, ".ratchet", ws.run, "arms", sha.slice(0, 12))

/** A detached checkout of `sha`, created once and reused. */
export function ensureArm(ws: RunWorkspace, sha: string): string {
  const dir = armDir(ws, sha)
  if (existsSync(join(dir, ".git"))) return dir
  git(ws.path, ["worktree", "add", "--detach", "--force", dir, sha])
  return dir
}

/** Remove every arm checkout of the run. */
export function removeArms(ws: RunWorkspace, shas: readonly string[]): void {
  for (const sha of shas) {
    const dir = armDir(ws, sha)
    if (!existsSync(dir)) continue
    try {
      git(ws.path, ["worktree", "remove", "--force", dir])
    } catch {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  try {
    git(ws.path, ["worktree", "prune"])
  } catch {
    // Nothing to prune.
  }
}
