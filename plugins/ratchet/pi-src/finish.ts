/**
 * Finish outputs (spec: Finish outputs). Opens the pull request from the run branch with the forge CLI of
 * the repository remote. The runner is injected, so a test never reaches a real forge.
 *
 * The destination is resolved before anything leaves the machine: the push URL of `origin` and the
 * repository the pull request goes to must name the same repository. The setup packet shows both, the
 * approval binds them, and the forge CLI gets the repository explicitly (`--repo` or `-R`).
 */

import { spawnSync } from "node:child_process"
import type { PrSetting } from "./config.ts"
import { sanitizedEnv } from "./workspace.ts"

export type CmdResult = { code: number; stdout: string; stderr: string }
export type CmdRunner = (cmd: string, args: string[], cwd: string, env?: Record<string, string>) => CmdResult
export type Forge = "gh" | "glab"

/** The production runner: a child process, never a shell, with no inherited repository-local git variable. A missing program is code 127. */
export const execRunner: CmdRunner = (cmd, args, cwd, env) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, env: { ...sanitizedEnv(), ...env } })
  if (r.error) return { code: 127, stdout: "", stderr: String(r.error.message) }
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
}

/** `gh` for a GitHub remote, `glab` for a GitLab one (any host with "gitlab" in its name). */
export function detectForge(remoteUrl: string): Forge | undefined {
  const url = remoteUrl.trim().toLowerCase()
  if (/^(?:[a-z+]+:\/\/|[^@/]+@)(?:[^/:]*@)?github\.com[/:]/.test(url)) return "gh"
  if (/^(?:[a-z+]+:\/\/|[^@/]+@)(?:[^/:]*@)?[^/:]*gitlab[^/:]*[/:]/.test(url)) return "glab"
  return undefined
}

/** Host and repository path of a remote URL (`https://h:8443/o/r.git`, `ssh://git@h:22/o/r`, `git@h:o/r.git`). `webHost` is the host the forge CLI talks to: an explicit HTTPS port stays, an ssh port says nothing about the web host. */
export function parseRemote(remoteUrl: string): { host: string; path: string; scheme: string; port?: string } | undefined {
  const url = remoteUrl.trim()
  const m = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/@]*@)?([^/:]+)(?::(\d+))?\/(.+)$/i.exec(url)
  const scp = m ? null : /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)(.+)$/.exec(url)
  if (!m && !scp) return undefined
  const rawPath = (m ? m[4] : scp?.[2]) as string
  const host = (m ? m[2] : scp?.[1]) as string
  const path = rawPath.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/^\/+/, "")
  if (path.split("/").length < 2 || path.split("/").some((seg) => seg === "")) return undefined
  return { host: host.toLowerCase(), path, scheme: m ? (m[1] as string).toLowerCase() : "ssh", port: m?.[3] }
}

/** The host the forge CLI is bound to, or why it cannot be named without ambiguity. */
export function forgeHost(p: { host: string; scheme: string; port?: string }, _forge: Forge): { ok: true; host: string } | { ok: false; reason: string } {
  if (p.scheme === "http") return { ok: false, reason: `the remote uses plain http on ${p.host}; the forge CLI host cannot be named unambiguously` }
  if (p.scheme === "https") return { ok: true, host: p.port ? `${p.host}:${p.port}` : p.host }
  // ssh, git or scp form: the port is the ssh port, not the web port. Port 22 is the ssh default, so it names nothing.
  if (p.port && p.port !== "22") return { ok: false, reason: `the remote ${p.host} uses ssh port ${p.port}, so the web host of the forge cannot be told; use an https remote` }
  return { ok: true, host: p.host }
}

/** The URL without credentials, safe to show and to store. */
export const publicUrl = (remoteUrl: string): string => remoteUrl.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1")

export type Destination = {
  forge: Forge
  /** What the CLI is given: `HOST/OWNER/REPO`, the host being the approved forge host (with an explicit HTTPS port). */
  repo: string
  /** The forge host the CLI is bound to (`GH_HOST` or `GITLAB_HOST`); absent for a forced repository. */
  host?: string
  fetchUrl: string
  pushUrl: string
}
export type DestinationResult = { ok: true; destination: Destination } | { ok: false; reason: string }

/** One line that names the destination in the approval packet and in the stored approval. */
export const describeDestination = (d: Destination): string => `${d.forge} ${d.repo}, push ${d.pushUrl}`

/**
 * Where `git push origin` writes and where the pull request goes. The push URL and the fetch URL of
 * `origin` must name one repository on one forge host; a mismatch is refused. `force` overrides the
 * forge and the repository, for a test or a setup the URL cannot express.
 */
export function resolveDestination(repo: string, runner: CmdRunner, force: { forge?: Forge; repo?: string } = {}): DestinationResult {
  const fetched = runner("git", ["remote", "get-url", "origin"], repo)
  if (fetched.code !== 0) return { ok: false, reason: "the repository has no origin remote" }
  // `git push origin` writes to every push URL, or to every fetch URL when no push URL is set: all of them count.
  const allFetch = runner("git", ["remote", "get-url", "--all", "origin"], repo)
  const allPush = runner("git", ["remote", "get-url", "--push", "--all", "origin"], repo)
  const lines = (r: CmdResult) => (r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "") : [])
  const effective = lines(allPush).length > 0 ? lines(allPush) : lines(allFetch)
  if (effective.length === 0) return { ok: false, reason: "the push URL of origin cannot be read" }
  if (effective.length > 1) return { ok: false, reason: `origin has ${effective.length} push destinations (${effective.map(publicUrl).join(", ")}); a push would write to all of them` }
  const pushed: CmdResult = { code: 0, stdout: effective[0] as string, stderr: "" }
  const fetchUrl = publicUrl(fetched.stdout)
  const pushUrl = publicUrl(pushed.stdout)
  if (force.forge && force.repo) return { ok: true, destination: { forge: force.forge, repo: force.repo, fetchUrl, pushUrl } }
  const f = parseRemote(fetched.stdout)
  const p = parseRemote(pushed.stdout)
  if (!f || !p) return { ok: false, reason: `the origin URLs name no repository on a forge host (fetch ${fetchUrl}, push ${pushUrl})` }
  if (f.host !== p.host || f.path.toLowerCase() !== p.path.toLowerCase()) return { ok: false, reason: `the push URL and the fetch URL of origin name different repositories (push ${pushUrl}, fetch ${fetchUrl})` }
  const forge = force.forge ?? detectForge(pushed.stdout)
  if (!forge) return { ok: false, reason: `no gh or glab for the remote ${pushUrl}` }
  const h = forgeHost(p, forge)
  if (!h.ok) return { ok: false, reason: h.reason }
  const repoSpec = force.repo ?? `${h.host}/${p.path}`
  return { ok: true, destination: { forge, repo: repoSpec, host: force.repo ? undefined : h.host, fetchUrl, pushUrl } }
}

const BODY_LIMIT = 60_000

/**
 * The pull request body: the report with its per-round table folded into a section, so a reviewer reads
 * the whole report in the pull request. Over the platform limit the table is cut, not the report.
 */
export function prBody(report: string, limit = BODY_LIMIT): string {
  const lines = report.split("\n")
  const main: string[] = []
  const table: string[] = []
  let inTable = false
  for (const line of lines) {
    if (line.startsWith("## ")) inTable = line.trim() === "## Status table"
    if (inTable && !line.startsWith("## ")) table.push(line)
    else if (!inTable) main.push(line)
  }
  const head = main.join("\n").trimEnd()
  const rows = table.join("\n").trim()
  if (rows === "") return `${head}\n`
  const wrap = (t: string) => `${head}\n\n<details>\n<summary>Per-round table</summary>\n\n${t}\n\n</details>\n`
  const room = limit - wrap("").length - 120
  return wrap(rows.length <= room ? rows : `${rows.slice(0, Math.max(0, room))}\n\n(the table is cut here: it is longer than the pull request body allows)`)
}

export type PrOutcome = { status: "opened" | "off" | "skipped" | "failed"; url?: string; detail: string }

export type PrOptions = {
  repo: string
  branch: string
  base: string
  title: string
  report: string
  mode: PrSetting
  runner: CmdRunner
  /** Forced forge, else the one the `origin` remote implies. */
  forge?: Forge
  /** Forced repository for the forge CLI, else the one the `origin` URL implies. */
  forgeRepo?: string
  /** The destination line the user approved (`describeDestination`). The pull request opens only when it still holds. */
  approvedDestination: string | null
  /** The commit that was measured and approved (for a frontier run, the picked member's commit). The branch tip must still be it; exactly it is pushed. */
  sha?: string
  /** Called right after the push succeeds, before any later step, so the caller can record that the commit is public. */
  onPushed?: () => void
  /** The commit an earlier attempt already pushed to this branch. When it is `sha`, the push is not repeated and only the pull request step runs. */
  alreadyPushed?: string
}

/** Why the branch tip or the worktree is not the measured commit, or undefined when both are. */
function tipMismatch(runner: CmdRunner, repo: string, branch: string, sha: string): string | undefined {
  for (const [what, ref] of [[`the branch ${branch}`, `refs/heads/${branch}`], ["the run worktree", "HEAD"]] as const) {
    const r = runner("git", ["rev-parse", "--verify", ref], repo)
    if (r.code !== 0 || r.stdout.trim() !== sha) return `${what} is at ${r.stdout.trim().slice(0, 10) || "unknown"}, not the measured commit ${sha.slice(0, 10)}`
  }
  return undefined
}

/**
 * The commit `ref` points at on the endpoint `git push origin` writes to, or "" when it is absent or
 * cannot be read. The push URL is asked, not the fetch URL that `ls-remote origin` would read; the
 * destination check allows only one push URL.
 */
function pushEndpointTip(runner: CmdRunner, repo: string, ref: string): string {
  const url = runner("git", ["remote", "get-url", "--push", "origin"], repo)
  const endpoint = url.code === 0 ? url.stdout.trim() : ""
  if (endpoint === "") return ""
  const remote = runner("git", ["ls-remote", "--", endpoint, ref], repo)
  if (remote.code !== 0) return ""
  // ls-remote matches ref suffixes too: only the line for the exact ref counts.
  return remote.stdout.split("\n").map((l) => l.trim().split(/\s+/)).find((f) => f[1] === ref)?.[0] ?? ""
}

export function openPullRequest(o: PrOptions): PrOutcome {
  if (o.mode === "off") return { status: "off", detail: "pr is off in the run config" }
  const resolved = resolveDestination(o.repo, o.runner, { forge: o.forge, repo: o.forgeRepo })
  if (!resolved.ok) return { status: "skipped", detail: `${resolved.reason}; open the pull request from the run branch` }
  const d = resolved.destination
  const now = describeDestination(d)
  if (o.approvedDestination !== now) return { status: "skipped", detail: `the destination is ${now}, which is not the one the user approved (${o.approvedDestination ?? "none"}); open the pull request from the run branch` }
  const moved = o.sha ? tipMismatch(o.runner, o.repo, o.branch, o.sha) : undefined
  if (moved) return { status: "skipped", detail: `${moved}; nothing was pushed` }
  // origin has exactly one push destination (checked above), so the explicit refspec writes the measured commit there and nowhere else.
  // A retry after a recorded push of this same commit resumes at the pull request, but only when the remote branch still holds it.
  if (o.sha && o.alreadyPushed === o.sha) {
    const ref = `refs/heads/${o.branch}`
    const at = pushEndpointTip(o.runner, o.repo, ref)
    if (at !== o.sha)
      return { status: "failed", detail: `the remote branch ${o.branch} is at ${at === "" ? "nothing (or cannot be read)" : at.slice(0, 10)}, not the commit ${o.sha.slice(0, 10)} pushed earlier; nothing was pushed again. Check the remote, then push and open the pull request by hand` }
  } else {
    const pushed = o.runner("git", ["push", "origin", `${o.sha ?? o.branch}:refs/heads/${o.branch}`], o.repo)
    if (pushed.code !== 0) return { status: "failed", detail: `git push failed: ${pushed.stderr.trim() || pushed.stdout.trim()}` }
    o.onPushed?.()
  }
  const body = prBody(o.report)
  const draft = o.mode === "draft" ? ["--draft"] : []
  const args =
    d.forge === "gh"
      ? ["pr", "create", "--repo", d.repo, "--base", o.base, "--head", o.branch, "--title", o.title, "--body", body, ...draft]
      : ["mr", "create", "-R", d.repo, "--target-branch", o.base, "--source-branch", o.branch, "--title", o.title, "--description", body, "--yes", ...draft]
  // The host is bound twice: in the repository argument and in the environment, so an inherited GH_HOST or GITLAB_HOST cannot redirect the CLI.
  const env = d.host ? { [d.forge === "gh" ? "GH_HOST" : "GITLAB_HOST"]: d.host } : undefined
  const made = o.runner(d.forge, args, o.repo, env)
  if (made.code !== 0) return { status: "failed", detail: `${d.forge} failed: ${made.stderr.trim() || made.stdout.trim()}` }
  const url = /https?:\/\/\S+/.exec(made.stdout)?.[0]
  return { status: "opened", url, detail: url ?? "opened" }
}
