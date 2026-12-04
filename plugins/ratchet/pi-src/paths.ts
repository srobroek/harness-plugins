/**
 * Where a run keeps its durable data (spec: Workspace and git). Everything the runner and the plugin must
 * not lose lives under `<git-common-dir>/ratchet/<run-id>/`: results, errors, trace indexes, journals,
 * in-flight records, stages, the attempt counter, the run config and state, and the output directories
 * that `RATCHET_OUT` hands to the harness. That directory is outside every worktree's tree, so a harness
 * that runs `git clean -xfd` or `git add -A` cannot delete or stage it. It has no pi imports.
 */

import { execFileSync } from "node:child_process"
import { mkdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { stripGitLocalVars } from "./workspace.ts"

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Whether `run` is a safe branch name and directory name. */
export const isSafeRunId = (run: string): boolean => RUN_ID.test(run) && !run.includes("..")

/** The real path of the repository's common git directory (the main `.git`, whichever worktree `repo` is). */
export function commonGitDir(repo: string): string {
  const out = execFileSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: stripGitLocalVars(process.env),
  }).trim()
  return realpathSync(resolve(repo, out))
}

/** `<git-common-dir>/ratchet`, the parent of every run directory of the repository. */
export const ratchetRoot = (repo: string): string => join(commonGitDir(repo), "ratchet")

/** The durable directory of run `run`. Not created; see `ensureRunDir`. */
export function runDir(repo: string, run: string): string {
  if (!isSafeRunId(run)) throw new Error(`run id ${JSON.stringify(run)} is not a safe branch name`)
  return join(ratchetRoot(repo), run)
}

/** `runDir`, created when missing. */
export function ensureRunDir(repo: string, run: string): string {
  const dir = runDir(repo, run)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** The directory of a variant's output below a run directory: `<run dir>/<variant>/out`, parent of every `RATCHET_OUT`. */
export const outDir = (dir: string, variant: string): string => join(dir, variant, "out")

/** Whether `path` is `dir` or below it, by real path where the path exists. */
export function isInside(dir: string, path: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  const rel = relative(real(dir), real(path))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}
