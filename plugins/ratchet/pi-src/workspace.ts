/**
 * Git workspace (spec: Workspace and git). Creates the run worktree and branch, commits attempts,
 * saves attempt refs, resets to the best commit, checks changed files against the change paths and
 * hashes frozen paths. It has no pi imports. Git runs through `execFileSync` with an argument
 * array, so no value passes through a shell.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { existingRunDir, isSafeRunId, reserveRunDir } from "./paths.ts"
import { assertWorktreeIdle } from "./proc.ts"

export type RunWorkspace = {
  /** The repository the worktree belongs to. */
  repo: string
  /** The run worktree. The only place `resetToBest` may run. */
  path: string
  run: string
  /** `ratchet/<run>` */
  branch: string
  /**
   * The worktree's identity, recorded when it was created. Every destructive command checks it, so a
   * path that merely resolves to some other linked worktree of the repository is refused.
   */
  identity: WorktreeIdentity
  /** The run's durable directory, outside every worktree: `<git-common-dir>/ratchet/<run>` (see `paths.ts`). */
  runDir: string
  /**
   * Ignored paths that survive the clean checkout of every execution, as globs relative to the worktree
   * root (for example `node_modules`). Everything else that git ignores is removed, so a build output
   * made by one execution cannot be read by the next.
   */
  keepIgnored?: readonly string[]
}

/** Real path of the worktree, real path of its own git directory, and that directory's device and inode. */
export type WorktreeIdentity = { root: string; gitDir: string; gitDirId: string }

/** Variables that point git at another repository, index or object store. */
const FALLBACK_LOCAL_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
]

let localVarNames: string[] | undefined

/**
 * The caller's environment without the repository-local variables that git itself lists
 * (`git rev-parse --local-env-vars`), so an inherited `GIT_INDEX_FILE` or `GIT_DIR` cannot redirect a
 * git or wt command to another repository.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  return stripGitLocalVars(process.env)
}

/** A copy of `base` without the repository-local git variables. The runner uses it for the harness too. */
export function stripGitLocalVars(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const without = (names: readonly string[]): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...base }
    for (const n of names) Reflect.deleteProperty(env, n)
    return env
  }
  if (!localVarNames) {
    let names = FALLBACK_LOCAL_VARS
    try {
      const listed = execFileSync("git", ["rev-parse", "--local-env-vars"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: without(FALLBACK_LOCAL_VARS),
      })
        .split("\n")
        .map((n) => n.trim())
        .filter((n) => /^GIT_[A-Z_]+$/.test(n))
      names = [...new Set([...listed, ...FALLBACK_LOCAL_VARS])]
    } catch {
      // Keep the fallback list.
    }
    localVarNames = names
  }
  return without(localVarNames)
}

/** The environment for any git or forge command that must act on the repository of its `cwd` only. */
export const sanitizedEnv = cleanEnv

/** Git in `cwd` with the repository-local variables removed from the environment. Throws with git's stderr. */
export function runGit(cwd: string, args: readonly string[], opts: { allowFail?: boolean; raw?: boolean } = {}): string {
  return git(cwd, args, opts)
}

function git(cwd: string, args: readonly string[], opts: { allowFail?: boolean; raw?: boolean } = {}): string {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanEnv(),
      maxBuffer: 256 * 1024 * 1024,
    })
    return opts.raw ? out : out.trim()
  } catch (e) {
    if (opts.allowFail) return ""
    const stderr = (e as { stderr?: string }).stderr?.trim()
    throw new Error(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`)
  }
}

export type WorktreeEntry = { path: string; branch?: string; head?: string; detached: boolean }

/** Registered worktrees of `repo`, main first. Parsed from NUL-delimited output, so odd paths survive. */
export function registeredWorktrees(repo: string): WorktreeEntry[] {
  const out = git(repo, ["worktree", "list", "--porcelain", "-z"], { raw: true })
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | undefined
  for (const field of out.split("\0")) {
    if (field === "") {
      current = undefined
      continue
    }
    if (field.startsWith("worktree ")) {
      current = { path: field.slice("worktree ".length), detached: false }
      entries.push(current)
    } else if (current) {
      if (field.startsWith("branch ")) current.branch = field.slice("branch ".length)
      else if (field.startsWith("HEAD ")) current.head = field.slice("HEAD ".length)
      else if (field === "detached") current.detached = true
    }
  }
  return entries
}

/** The path of the worktree that has `branch` checked out. */
export function worktreePathFor(repo: string, branch: string): string {
  const found = registeredWorktrees(repo).find((e) => e.branch === `refs/heads/${branch}`)
  if (!found) throw new Error(`no worktree found for branch ${branch}`)
  return found.path
}

function wtAvailable(): boolean {
  try {
    execFileSync("wt", ["--version"], { stdio: "ignore", env: cleanEnv() })
    return true
  } catch {
    return false
  }
}

/**
 * Create the run worktree on branch `ratchet/<run>` at `base`, with Worktrunk when it is available
 * (`useWt` overrides the check) and `git worktree add` otherwise.
 */
export function createRunWorkspace(opts: {
  repo: string
  run: string
  base: string
  useWt?: boolean
  /** Where `git worktree add` puts the worktree. Default: a sibling `<repo>.ratchet-<run>`. */
  worktreePath?: string
  /** See `RunWorkspace.keepIgnored`. */
  keepIgnored?: readonly string[]
}): RunWorkspace {
  const { run } = opts
  if (!isSafeRunId(run)) throw new Error(`run id ${JSON.stringify(run)} is not a safe branch name`)
  const repo = resolve(opts.repo)
  const branch = `ratchet/${run}`
  const base = git(repo, ["rev-parse", "--verify", `${opts.base}^{commit}`])
  // The durable directory is reserved first and exclusively: an id that an earlier run used is refused, so
  // its results can never mix with this run's.
  const dir = reserveRunDir(repo, run)
  try {
    let path: string
    if (opts.useWt ?? wtAvailable()) {
      execFileSync("wt", ["switch", "-y", "--create", "--no-cd", "--base", base, branch], {
        cwd: repo,
        stdio: ["ignore", "pipe", "pipe"],
        env: cleanEnv(),
      })
      path = worktreePathFor(repo, branch)
    } else {
      path = resolve(opts.worktreePath ?? join(dirname(repo), `${basename(repo)}.ratchet-${run}`))
      git(repo, ["worktree", "add", "-b", branch, path, base])
    }
    const identity = identityOf(path)
    const info: RunInfo = { run, branch, createdAt: new Date().toISOString(), identity }
    writeFileSync(join(dir, RUN_FILE), `${JSON.stringify(info, null, 2)}\n`, { flag: "wx" })
    return { repo, path, run, branch, identity, runDir: dir, keepIgnored: [...(opts.keepIgnored ?? [])] }
  } catch (e) {
    // Nothing was created that a failed start must keep: release the reservation so the id can be retried.
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
}

/** What `run.json` records when a run is created. */
export type RunInfo = { run: string; branch: string; createdAt: string; identity: WorktreeIdentity }

/** The run identity file in a run's durable directory. */
export const RUN_FILE = "run.json"

/**
 * Resume an existing run. The run directory must exist and its `run.json` must name this run, and the
 * worktree on `ratchet/<run>` must be the one that was created for it (same git directory identity).
 * A worktree and branch that were deleted and re-created under the same id are refused.
 */
export function openRunWorkspace(opts: {
  repo: string
  run: string
  /** The worktree path; default: the worktree root recorded in `run.json` (it survives a detached HEAD). */
  worktreePath?: string
  keepIgnored?: readonly string[]
}): RunWorkspace {
  const { run } = opts
  if (!isSafeRunId(run)) throw new Error(`run id ${JSON.stringify(run)} is not a safe branch name`)
  const repo = resolve(opts.repo)
  const branch = `ratchet/${run}`
  const dir = existingRunDir(repo, run)
  let info: RunInfo
  try {
    info = JSON.parse(readFileSync(join(dir, RUN_FILE), "utf8")) as RunInfo
  } catch {
    throw new Error(`run directory ${dir} has no readable ${RUN_FILE}; it is not a run created by createRunWorkspace`)
  }
  if (info.run !== run || info.branch !== branch || typeof info.identity?.gitDir !== "string")
    throw new Error(`${join(dir, RUN_FILE)} names run ${JSON.stringify(info.run)}, not ${run}`)
  const path = resolve(opts.worktreePath ?? info.identity.root)
  const identity = identityOf(path)
  if (identity.gitDir !== info.identity.gitDir || identity.gitDirId !== info.identity.gitDirId)
    throw new Error(`the worktree ${path} is not the one created for run ${run} (git directory ${identity.gitDir} ${identity.gitDirId}, recorded ${info.identity.gitDir} ${info.identity.gitDirId}); refusing to resume`)
  return { repo, path, run, branch, identity: info.identity, runDir: dir, keepIgnored: [...(opts.keepIgnored ?? [])] }
}

/** The identity of the worktree at `path`, read from the worktree itself. */
function identityOf(path: string): WorktreeIdentity {
  const gitDir = realpathSync(git(path, ["rev-parse", "--absolute-git-dir"]))
  const st = statSync(gitDir)
  return { root: realpathSync(path), gitDir, gitDirId: `${st.dev}:${st.ino}` }
}

/**
 * v1 measures a complete checkout. Git leaves skip-worktree files out of `status`, so a sparse worktree
 * would pass the clean check while the harness reads a different set of files. Refuse both the setting
 * and the entries.
 */
function assertFullCheckout(ws: RunWorkspace): void {
  if (git(ws.path, ["config", "--get", "core.sparseCheckout"], { allowFail: true }).toLowerCase() === "true")
    throw new Error("the run worktree uses sparse-checkout (core.sparseCheckout); v1 measures a complete checkout, so run `git sparse-checkout disable` or use another worktree")
  const skipped = git(ws.path, ["ls-files", "-v", "-z"], { raw: true })
    .split("\0")
    .filter((e) => e.startsWith("S "))
  if (skipped.length > 0) throw new Error(`the run worktree has skip-worktree entries (${skipped.slice(0, 3).map((e) => e.slice(2)).join(", ")}); v1 measures a complete checkout, so clear them with \`git update-index --no-skip-worktree\``)
}

/** Stage everything and commit. An attempt with no change still gets an (empty) commit and a ref. */
export function commitAttempt(ws: RunWorkspace, message: string): string {
  // A stale path to the main checkout or another worktree must never have its pending edits committed.
  assertRunWorktree(ws, { requireBranch: true })
  git(ws.path, ["add", "-A"])
  const identity = git(ws.path, ["config", "user.name"], { allowFail: true })
    ? []
    : ["-c", "user.name=ratchet", "-c", "user.email=ratchet@localhost"]
  git(ws.path, [...identity, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message])
  return git(ws.path, ["rev-parse", "HEAD"])
}

/** Save `refs/ratchet/<run>/attempts/vN`, so a reverted idea stays inspectable. */
export function saveAttemptRef(ws: RunWorkspace, n: number, sha: string): string {
  assertRunWorktree(ws, { requireBranch: false })
  const ref = `refs/ratchet/${ws.run}/attempts/v${n}`
  git(ws.path, ["update-ref", ref, sha])
  return ref
}

const real = (p: string): string => realpathSync(p)

/** The first `.git` (directory or file) below `root`, not counting root's own. Symlinks are not followed. */
export function findNestedGit(root: string): string | undefined {
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.name === ".git") {
        if (dir !== root) return full
        continue
      }
      if (entry.isDirectory()) stack.push(full)
    }
  }
  return undefined
}

/**
 * Prove that `ws.path` is the registered linked worktree of `ws.repo` before a destructive command:
 * it is not the main checkout, it is a worktree top level, it shares the repository's common git
 * directory, and `git worktree list` registers its path (on the run branch, with `requireBranch`).
 */
export function assertRunWorktree(ws: RunWorkspace, opts: { requireBranch: boolean }): void {
  const refuse = (why: string): never => {
    throw new Error(`${ws.path} is not the run worktree (${why}); refusing`)
  }
  if (ws.branch !== `ratchet/${ws.run}`)
    throw new Error(`branch ${ws.branch} does not match run id ${ws.run} (expected ratchet/${ws.run}); refusing`)
  if (!existsSync(ws.path) || !existsSync(ws.repo)) refuse("path missing")
  const path = real(ws.path)
  if (path === real(ws.repo)) refuse("it is the main checkout")
  if (real(git(ws.path, ["rev-parse", "--show-toplevel"])) !== path) refuse("not a worktree top level")
  const common = (cwd: string) => real(resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"])))
  if (common(ws.path) !== common(ws.repo)) refuse("a different repository")
  const entries = registeredWorktrees(ws.repo)
  const main = entries[0]
  if (!main || real(main.path) === path) refuse("it is the main checkout")
  const entry = entries.find((e) => existsSync(e.path) && real(e.path) === path)
  if (!entry) refuse("not registered with the repository")
  if (opts.requireBranch && entry?.branch !== `refs/heads/${ws.branch}`)
    throw new Error(
      `worktree is on branch ${entry?.branch?.replace(/^refs\/heads\//, "") ?? "(detached HEAD)"}, not ${ws.branch}; refusing`,
    )
  // The identity recorded at creation, which holds while detached too.
  const now = identityOf(ws.path)
  if (now.root !== ws.identity.root || now.gitDir !== ws.identity.gitDir || now.gitDirId !== ws.identity.gitDirId)
    refuse("its identity differs from the worktree created for this run")
  // `git clean -ffdx` removes nested repositories, so a registered worktree under this one would lose its edits.
  const nested = entries.filter((e) => e !== entry && existsSync(e.path) && real(e.path).startsWith(`${path}${sep}`))
  if (nested.length > 0) refuse(`the registered worktree ${nested[0]?.path} is nested under it`)
  // A submodule keeps its own ignored files, which the top-level clean and the pin check do not reach.
  const submodules = git(ws.path, ["submodule", "status"], { allowFail: true })
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("-"))
  if (submodules.length > 0)
    refuse(`it has initialized submodules (${submodules.length}); repositories with initialized submodules are not supported in v1`)
  // A nested `.git` (directory or file, of any repository) is a repository or worktree that `git clean -ffdx`
  // would remove with its uncommitted edits. Found on disk, so it does not depend on any registration list.
  const foundNested = findNestedGit(path)
  if (foundNested !== undefined) refuse(`a nested Git repository or worktree exists at ${foundNested}`)
  // The run branch must still exist and must not be checked out in another worktree.
  if (!git(ws.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${ws.branch}`], { allowFail: true }))
    refuse(`branch ${ws.branch} no longer exists`)
  if (entries.some((e) => e !== entry && e.branch === `refs/heads/${ws.branch}`))
    refuse(`branch ${ws.branch} is checked out in another worktree`)
}

const keptPatterns = (ws: RunWorkspace): string[] => [...(ws.keepIgnored ?? [])]

/**
 * Remove every untracked and ignored file except the `keepIgnored` globs, so the next
 * execution starts from a clean checkout. `-ff` also removes nested repositories left behind.
 */
function cleanTree(ws: RunWorkspace): void {
  const excludes = keptPatterns(ws).flatMap((g) => ["-e", `/${g.replace(/^\/+/, "")}`])
  git(ws.path, ["clean", "-ffdxq", ...excludes])
}

/** Ignored files that remain and are not kept: build outputs that an execution could read. */
function leftoverIgnored(ws: RunWorkspace): string[] {
  const kept = keptPatterns(ws).map((g) => globToRegExp(g.replace(/\/+$/, "")))
  const ignored = git(ws.path, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], { raw: true })
    .split("\0")
    .filter((f) => f !== "")
  return ignored.filter((f) => {
    const parts = f.split("/")
    return !parts.some((_, i) => kept.some((re) => re.test(parts.slice(0, i + 1).join("/"))))
  })
}

/**
 * `git reset --hard <best>` and remove untracked files, in the run worktree only (see
 * `assertRunWorktree`).
 */
export function resetToBest(ws: RunWorkspace, best: string): void {
  assertRunWorktree(ws, { requireBranch: true })
  assertFullCheckout(ws)
  assertWorktreeIdle(ws.path)
  git(ws.path, ["reset", "--hard", best])
  cleanTree(ws)
}

/**
 * Detach the run worktree at `commit` so a command reads exactly that tree, and remove untracked
 * files. The run branch keeps its tip. `restoreBranch` undoes it.
 */
export function checkoutCommit(ws: RunWorkspace, commit: string): void {
  assertRunWorktree(ws, { requireBranch: false })
  const sha = git(ws.path, ["rev-parse", "--verify", `${commit}^{commit}`])
  assertFullCheckout(ws)
  assertWorktreeIdle(ws.path)
  git(ws.path, ["checkout", "--detach", "--force", sha])
  cleanTree(ws)
  verifyPinned(ws, sha)
}

/**
 * Prove the run worktree is a clean checkout of `sha`: HEAD is there, nothing tracked differs
 * (submodules included) and no untracked file remains. Ignored files are checked too: any that is
 * not under a `keepIgnored` glob fails the check, because a harness could read it.
 */
export function verifyPinned(ws: RunWorkspace, sha: string): void {
  assertRunWorktree(ws, { requireBranch: false })
  assertFullCheckout(ws)
  const head = git(ws.path, ["rev-parse", "--verify", "HEAD^{commit}"])
  const want = git(ws.path, ["rev-parse", "--verify", `${sha}^{commit}`])
  if (head !== want) throw new Error(`worktree is at ${head}, not the pinned commit ${want}`)
  const dirty = git(ws.path, ["status", "--porcelain=v1", "-z", "--ignore-submodules=none", "--untracked-files=all"], { raw: true })
  if (dirty !== "") throw new Error(`worktree is not clean at ${want}: ${dirty.split("\0").filter(Boolean).slice(0, 5).join(", ")}`)
  const ignored = leftoverIgnored(ws)
  if (ignored.length > 0) throw new Error(`worktree has ignored files at ${want}: ${ignored.slice(0, 5).join(", ")}`)
}

/** Return the run worktree to the run branch after `checkoutCommit`. */
export function restoreBranch(ws: RunWorkspace): void {
  assertRunWorktree(ws, { requireBranch: false })
  assertFullCheckout(ws)
  assertWorktreeIdle(ws.path)
  git(ws.path, ["checkout", "--force", ws.branch])
  cleanTree(ws)
}

/**
 * Files that differ from `best` in the worktree: tracked changes (renames split into a deletion and
 * an addition, so a move into the approved paths shows its source) and new untracked files. Output
 * is NUL-delimited, so any filename survives.
 */
export function changedFiles(ws: RunWorkspace, best: string): string[] {
  const nul = (out: string) => out.split("\0").filter((f) => f !== "")
  const tracked = nul(git(ws.path, ["diff", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "--name-only", "-z", best], { raw: true }))
  const untracked = nul(git(ws.path, ["ls-files", "--others", "--exclude-standard", "-z"], { raw: true }))
  return [...new Set([...tracked, ...untracked])]
}

/** The paths that differ between two commits, renames and deletes listed as both sides. */
export function committedFiles(ws: RunWorkspace, from: string, to: string): string[] {
  return git(ws.path, ["diff", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "--name-only", "-z", from, to], { raw: true }).split("\0").filter((f) => f !== "")
}

/** A glob with `**` inside a segment, such as `graders/**.py`. Only a segment that is exactly `**` is supported. */
export const hasEmbeddedDoubleStar = (glob: string): boolean => glob.split("/").some((seg) => seg.includes("**") && seg !== "**")

// `*` stays inside a path segment, a double star crosses segments (and `a/<double star>/b` also matches `a/b`), `?` is one character.
export function globToRegExp(glob: string): RegExp {
  let re = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?"
          i += 2
        } else {
          re += ".*"
          i += 1
        }
      } else re += "[^/]*"
    } else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  // Dot-all, so a double star also crosses a newline inside a filename.
  return new RegExp(`^${re}$`, "s")
}

/** Every changed file must match a change-path glob. */
export function checkChangePaths(files: readonly string[], globs: readonly string[]): { ok: boolean; outside: string[] } {
  const embedded = globs.find(hasEmbeddedDoubleStar)
  if (embedded !== undefined) throw new Error(`change path ${embedded} has ** inside a segment; use a/**/b.py, not a/**.py`)
  const res = globs.map(globToRegExp)
  const outside = files.filter((f) => !res.some((r) => r.test(f)))
  return { ok: outside.length === 0, outside }
}

export type FrozenHashes = { files: Record<string, string>; combined: string }

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex")

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT"

/**
 * Frozen paths must be plain files and directories. A symlink in a frozen path, or in any ancestor of
 * it below `root`, is refused: its target is neither hashed nor guarded, so it could be repointed
 * without a hash change. A component that does not exist ends the check (the path is `missing`).
 */
function assertNoSymlinks(root: string, rel: string): void {
  let current = root
  for (const part of rel.split("/").filter((p) => p !== "" && p !== ".")) {
    current = join(current, part)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(current)
    } catch (e) {
      if (isMissing(e)) return
      throw e
    }
    if (stat.isSymbolicLink()) throw new Error(`frozen path ${rel} goes through the symlink ${current}; refusing`)
  }
}

/** Entries are never followed through symlinks. An unreadable directory throws; a missing one is empty. */
function walk(root: string, dir: string, out: string[], links?: string[]): void {
  let entries: import("node:fs").Dirent[]
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true })
  } catch (e) {
    if (isMissing(e)) return
    throw e
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name === ".git") continue
    const rel = dir === "" ? entry.name : `${dir}/${entry.name}`
    if (entry.isSymbolicLink()) links?.push(rel)
    if (entry.isDirectory()) walk(root, rel, out, links)
    else out.push(rel)
  }
}

/** Whether `glob` could match `path` or something below it. A double star segment matches any depth. */
function couldMatchUnder(glob: string, path: string): boolean {
  const g = glob.split("/")
  const p = path.split("/")
  for (let i = 0; i < p.length; i++) {
    const seg = g[i]
    if (seg === undefined) return false
    if (seg === "**") return true
    if (!globToRegExp(seg).test(p[i] as string)) return false
  }
  return true
}

/** A file hashes by content, `missing` when absent. A symlink at the path or above it throws. */
function hashEntry(root: string, rel: string): string {
  assertNoSymlinks(root, rel)
  try {
    return sha256(readFileSync(join(root, rel)))
  } catch (e) {
    if (isMissing(e)) return "missing"
    throw e
  }
}

/**
 * Hash the content of frozen paths under `root`. A pattern is a file, a directory (every file
 * under it) or a glob. A literal path that does not exist hashes as `missing`, so a deletion shows.
 * A symlink in a frozen path or in its ancestors throws, and so does any unreadable path, so a frozen
 * file that cannot be read or that could be redirected never passes as unchanged.
 */
export function hashFrozenPaths(root: string, patterns: readonly string[]): FrozenHashes {
  const files = new Map<string, string>()
  for (const pattern of patterns) {
    if (!/[*?]/.test(pattern)) {
      const rel = pattern.replace(/\/+$/, "")
      assertNoSymlinks(root, rel)
      let isDir = false
      try {
        isDir = lstatSync(join(root, rel)).isDirectory()
      } catch (e) {
        if (!isMissing(e)) throw e
      }
      if (isDir) {
        const found: string[] = []
        walk(root, rel, found)
        for (const f of found) files.set(f, hashEntry(root, f))
      } else files.set(rel, hashEntry(root, rel))
      continue
    }
    if (hasEmbeddedDoubleStar(pattern)) throw new Error(`frozen pattern ${pattern} has ** inside a segment, which cannot be checked for symlinks; use a/**/b.py, not a/**.py`)
    const prefix = pattern.split("/").findIndex((seg) => /[*?]/.test(seg))
    const baseDir = pattern.split("/").slice(0, prefix).join("/")
    assertNoSymlinks(root, baseDir)
    const found: string[] = []
    const links: string[] = []
    walk(root, baseDir, found, links)
    // A symlink the glob could match at or below is neither hashed nor guarded: refuse it.
    for (const link of links)
      if (couldMatchUnder(pattern, link)) throw new Error(`frozen pattern ${pattern} meets the symlink ${link}; refusing`)
    const re = globToRegExp(pattern)
    for (const f of found) if (re.test(f)) files.set(f, hashEntry(root, f))
  }
  const sorted = [...files.keys()].sort()
  const combined = sha256(sorted.map((f) => `${f}\u0000${files.get(f)}\n`).join(""))
  return { files: Object.fromEntries(sorted.map((f) => [f, files.get(f) as string])), combined }
}

/**
 * Hash the frozen patterns under the worktree, and the named files of the run directory under the key
 * `run-dir:<file>`. The run config lives in the run directory, outside the tree, and is frozen too.
 */
export function hashFrozenInputs(root: string, patterns: readonly string[], dir: string, runFiles: readonly string[]): FrozenHashes {
  const base = hashFrozenPaths(root, patterns)
  const files: Record<string, string> = { ...base.files }
  for (const f of runFiles) files[`run-dir:${f}`] = hashEntry(dir, f)
  const sorted = Object.keys(files).sort()
  return { files: Object.fromEntries(sorted.map((f) => [f, files[f] as string])), combined: sha256(sorted.map((f) => `${f}\u0000${files[f]}\n`).join("")) }
}

/** The tree part of `hashFrozenInputs`: the hashes without the `run-dir:` entries, as `hashFrozenPaths` over the same patterns gives them. */
export function treeFrozen(h: FrozenHashes): FrozenHashes {
  const sorted = Object.keys(h.files).filter((f) => !f.startsWith("run-dir:")).sort()
  return { files: Object.fromEntries(sorted.map((f) => [f, h.files[f] as string])), combined: sha256(sorted.map((f) => `${f}\u0000${h.files[f]}\n`).join("")) }
}

/** Paths whose hash differs between two hash sets, sorted. A path in only one set counts. */
export function frozenHashChanges(before: FrozenHashes, after: FrozenHashes): string[] {
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)])
  const at = (h: FrozenHashes, n: string) => (Object.hasOwn(h.files, n) ? h.files[n] : undefined)
  return [...names].filter((n) => at(before, n) !== at(after, n)).sort()
}


/** What the user approved, checked again after every checkout: the frozen files and the baseline commit. */
export type ApprovedInputs = {
  /** The frozen-path patterns and the hashes the user approved. */
  frozen: { patterns: string[]; hashes: FrozenHashes }
  /** Every commit a command runs at must descend from this one. */
  baseline: string
}

/** True when `ancestor` is `commit` or one of its ancestors. */
export function isAncestor(ws: RunWorkspace, ancestor: string, commit: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, commit], { cwd: ws.path, stdio: "ignore", env: cleanEnv() })
    return true
  } catch {
    return false
  }
}

/**
 * `checkoutCommit`, then proof that the approved inputs still hold in the tree that the command will
 * read: the commit descends from the approved baseline and the frozen files hash as approved. A failure
 * throws, so the execution does not start.
 */
export function checkoutApproved(ws: RunWorkspace, commit: string, approved?: ApprovedInputs): void {
  checkoutCommit(ws, commit)
  if (!approved) return
  const sha = git(ws.path, ["rev-parse", "--verify", `${commit}^{commit}`])
  if (!isAncestor(ws, approved.baseline, sha)) throw new Error(`commit ${sha} does not descend from the approved baseline ${approved.baseline}`)
  const changes = frozenHashChanges(approved.frozen.hashes, hashFrozenPaths(ws.path, approved.frozen.patterns))
  if (changes.length > 0) throw new Error(`frozen path changed after checking out ${sha}: ${changes.join(", ")}`)
}
