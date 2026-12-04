/**
 * Where a run keeps its durable data (spec: Workspace and git). Everything the runner and the plugin must
 * not lose lives under `<git-common-dir>/ratchet/<run-id>/`: results, errors, trace indexes, journals,
 * in-flight records, stages, the attempt counter, the run config and state, and the output directories
 * that `RATCHET_OUT` hands to the harness. That directory is outside every worktree's tree, so a harness
 * that runs `git clean -xfd` or `git add -A` cannot delete or stage it. It has no pi imports.
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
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

/** The durable directory of run `run`. Not created; see `reserveRunDir`. */
export function runDir(repo: string, run: string): string {
  if (!isSafeRunId(run)) throw new Error(`run id ${JSON.stringify(run)} is not a safe branch name`)
  return join(ratchetRoot(repo), run)
}

/**
 * Reserve the directory of a NEW run. The parent is ensured separately and the leaf is made without
 * `recursive`, so an existing directory (the data of an earlier run that used this id) is refused, never adopted.
 */
export function reserveRunDir(repo: string, run: string): string {
  const dir = runDir(repo, run)
  mkdirSync(dirname(dir), { recursive: true })
  try {
    mkdirSync(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(`run directory ${dir} already exists: run id ${run} was used before. Resume that run with openRunWorkspace, or choose another run id`)
    throw e
  }
  return dir
}

/** The directory of an existing run; throws when it is missing. Never creates anything. */
export function existingRunDir(repo: string, run: string): string {
  const dir = runDir(repo, run)
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`run directory ${dir} does not exist: run ${run} was never created here`)
  return dir
}

/** The directory of a variant's output below a run directory: `<run dir>/<variant>/out`, parent of every `RATCHET_OUT`. */
export const outDir = (dir: string, variant: string): string => join(dir, variant, "out")

/**
 * The real path of `p`: the nearest existing ancestor is resolved with `realpath` (so a symlinked parent of a
 * path that does not exist yet is followed), and the missing components are appended.
 */
function realish(p: string): string {
  let cur = resolve(p)
  const tail: string[] = []
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse())
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return cur
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/** Whether `path` is `dir` or below it, by real path; a child named `..x` is inside, `..` is not. */
export function isInside(dir: string, path: string): boolean {
  const rel = relative(realish(dir), realish(path))
  return rel === "" || (rel.split(sep)[0] !== ".." && !isAbsolute(rel))
}
