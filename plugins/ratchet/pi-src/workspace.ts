/**
 * Git workspace (spec: Workspace and git). Creates the run worktree and branch, commits attempts,
 * saves attempt refs, resets to the best commit, checks changed files against the change paths and
 * hashes frozen paths. It has no pi imports. Git runs through `execFileSync` with an argument
 * array, so no value passes through a shell.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

export type RunWorkspace = {
  /** The repository the worktree belongs to. */
  repo: string
  /** The run worktree. The only place `resetToBest` may run. */
  path: string
  run: string
  /** `ratchet/<run>` */
  branch: string
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function git(cwd: string, args: readonly string[], opts: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  } catch (e) {
    if (opts.allowFail) return ""
    const stderr = (e as { stderr?: string }).stderr?.trim()
    throw new Error(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`)
  }
}

function worktreePathFor(repo: string, branch: string): string {
  const out = git(repo, ["worktree", "list", "--porcelain"])
  let current = ""
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length)
    else if (line === `branch refs/heads/${branch}`) return current
  }
  throw new Error(`no worktree found for branch ${branch}`)
}

function wtAvailable(): boolean {
  try {
    execFileSync("wt", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/** Add `.ratchet/` to `.git/info/exclude` of the repository, once. */
function excludeState(wsPath: string): void {
  const file = resolve(wsPath, git(wsPath, ["rev-parse", "--git-path", "info/exclude"]))
  mkdirSync(dirname(file), { recursive: true })
  const current = existsSync(file) ? readFileSync(file, "utf8") : ""
  if (current.split("\n").includes(".ratchet/")) return
  appendFileSync(file, `${current === "" || current.endsWith("\n") ? "" : "\n"}.ratchet/\n`)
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
}): RunWorkspace {
  const { run } = opts
  if (!RUN_ID.test(run) || run.includes("..")) throw new Error(`run id ${JSON.stringify(run)} is not a safe branch name`)
  const repo = resolve(opts.repo)
  const branch = `ratchet/${run}`
  const base = git(repo, ["rev-parse", "--verify", `${opts.base}^{commit}`])
  let path: string
  if (opts.useWt ?? wtAvailable()) {
    execFileSync("wt", ["switch", "-y", "--create", "--no-cd", "--base", base, branch], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
    })
    path = worktreePathFor(repo, branch)
  } else {
    path = resolve(opts.worktreePath ?? join(dirname(repo), `${basename(repo)}.ratchet-${run}`))
    git(repo, ["worktree", "add", "-b", branch, path, base])
  }
  excludeState(path)
  return { repo, path, run, branch }
}

/** Stage everything and commit. An attempt with no change still gets an (empty) commit and a ref. */
export function commitAttempt(ws: RunWorkspace, message: string): string {
  git(ws.path, ["add", "-A"])
  const identity = git(ws.path, ["config", "user.name"], { allowFail: true })
    ? []
    : ["-c", "user.name=ratchet", "-c", "user.email=ratchet@localhost"]
  git(ws.path, [...identity, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message])
  return git(ws.path, ["rev-parse", "HEAD"])
}

/** Save `refs/ratchet/<run>/attempts/vN`, so a reverted idea stays inspectable. */
export function saveAttemptRef(ws: RunWorkspace, n: number, sha: string): string {
  const ref = `refs/ratchet/${ws.run}/attempts/v${n}`
  git(ws.path, ["update-ref", ref, sha])
  return ref
}

/**
 * `git reset --hard <best>` and remove untracked files, in the run worktree only. Refuses when
 * `ws.path` is the main checkout or not a worktree top level, or when its branch is not the run
 * branch. `.ratchet/` is excluded, so `git clean` keeps it.
 */
export function resetToBest(ws: RunWorkspace, best: string): void {
  const real = (p: string) => realpathSync(p)
  if (real(ws.path) === real(ws.repo) || real(git(ws.path, ["rev-parse", "--show-toplevel"])) !== real(ws.path))
    throw new Error(`${ws.path} is not the run worktree; refusing to reset`)
  const branch = git(ws.path, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (branch !== ws.branch) throw new Error(`worktree is on branch ${branch}, not ${ws.branch}; refusing to reset`)
  git(ws.path, ["reset", "--hard", best])
  git(ws.path, ["clean", "-fd"])
}

/** Files that differ from `best` in the worktree: tracked changes and new untracked files. */
export function changedFiles(ws: RunWorkspace, best: string): string[] {
  const tracked = git(ws.path, ["diff", "--name-only", best]).split("\n")
  const untracked = git(ws.path, ["ls-files", "--others", "--exclude-standard"]).split("\n")
  return [...new Set([...tracked, ...untracked].filter((f) => f !== ""))]
}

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
  return new RegExp(`^${re}$`)
}

/** Every changed file must match a change-path glob. */
export function checkChangePaths(files: readonly string[], globs: readonly string[]): { ok: boolean; outside: string[] } {
  const res = globs.map(globToRegExp)
  const outside = files.filter((f) => !res.some((r) => r.test(f)))
  return { ok: outside.length === 0, outside }
}

export type FrozenHashes = { files: Record<string, string>; combined: string }

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex")

function walk(root: string, dir: string, out: string[]): void {
  let entries: string[]
  try {
    entries = readdirSync(join(root, dir))
  } catch {
    return
  }
  for (const name of entries.sort()) {
    if (name === ".git") continue
    const rel = dir === "" ? name : `${dir}/${name}`
    if (statSync(join(root, rel)).isDirectory()) walk(root, rel, out)
    else out.push(rel)
  }
}

/**
 * Hash the content of frozen paths under `root`. A pattern is a file, a directory (every file
 * under it) or a glob. A literal path that does not exist hashes as `missing`, so a deletion shows.
 */
export function hashFrozenPaths(root: string, patterns: readonly string[]): FrozenHashes {
  const files: Record<string, string> = {}
  const add = (rel: string) => {
    files[rel] = sha256(readFileSync(join(root, rel)))
  }
  for (const pattern of patterns) {
    if (!/[*?]/.test(pattern)) {
      const rel = pattern.replace(/\/+$/, "")
      if (!existsSync(join(root, rel))) files[rel] = "missing"
      else if (statSync(join(root, rel)).isDirectory()) {
        const found: string[] = []
        walk(root, rel, found)
        for (const f of found) add(f)
      } else add(rel)
      continue
    }
    const prefix = pattern.split("/").findIndex((seg) => /[*?]/.test(seg))
    const baseDir = pattern.split("/").slice(0, prefix).join("/")
    const found: string[] = []
    walk(root, baseDir, found)
    const re = globToRegExp(pattern)
    for (const f of found) if (re.test(f)) add(f)
  }
  const sorted = Object.keys(files).sort()
  const combined = sha256(sorted.map((f) => `${f}\u0000${files[f]}\n`).join(""))
  return { files: Object.fromEntries(sorted.map((f) => [f, files[f] as string])), combined }
}

/** Paths whose hash differs between two hash sets, sorted. A path in only one set counts. */
export function frozenHashChanges(before: FrozenHashes, after: FrozenHashes): string[] {
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)])
  return [...names].filter((n) => before.files[n] !== after.files[n]).sort()
}

