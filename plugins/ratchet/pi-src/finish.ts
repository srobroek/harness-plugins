/**
 * Finish outputs (spec: Finish outputs). Opens the pull request from the run branch with the forge CLI of
 * the repository remote. The runner is injected, so a test never reaches a real forge.
 */

import { spawnSync } from "node:child_process"
import type { PrSetting } from "./config.ts"

export type CmdResult = { code: number; stdout: string; stderr: string }
export type CmdRunner = (cmd: string, args: string[], cwd: string) => CmdResult
export type Forge = "gh" | "glab"

/** The production runner: a child process, never a shell. A missing program is code 127. */
export const execRunner: CmdRunner = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 })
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

/** The report without its per-round table, plus where the full report is. */
export function prBody(report: string, reportLink: string): string {
  const lines = report.split("\n")
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    if (line.startsWith("## ")) skipping = line.trim() === "## Status table"
    if (!skipping) out.push(line)
  }
  return `${out.join("\n").trimEnd()}\n\nFull report, with the per-round table: ${reportLink}\n`
}

export type PrOutcome = { status: "opened" | "off" | "skipped" | "failed"; url?: string; detail: string }

export type PrOptions = {
  repo: string
  branch: string
  base: string
  title: string
  report: string
  reportLink: string
  mode: PrSetting
  runner: CmdRunner
  /** Forced forge, else the one the `origin` remote implies. */
  forge?: Forge
}

export function openPullRequest(o: PrOptions): PrOutcome {
  if (o.mode === "off") return { status: "off", detail: "pr is off in the run config" }
  let forge = o.forge
  if (!forge) {
    const remote = o.runner("git", ["remote", "get-url", "origin"], o.repo)
    if (remote.code !== 0) return { status: "skipped", detail: "the repository has no origin remote; open the pull request from the run branch" }
    forge = detectForge(remote.stdout)
    if (!forge) return { status: "skipped", detail: `no gh or glab for the remote ${remote.stdout.trim()}; open the pull request from the run branch` }
  }
  const pushed = o.runner("git", ["push", "-u", "origin", o.branch], o.repo)
  if (pushed.code !== 0) return { status: "failed", detail: `git push failed: ${pushed.stderr.trim() || pushed.stdout.trim()}` }
  const body = prBody(o.report, o.reportLink)
  const draft = o.mode === "draft" ? ["--draft"] : []
  const args =
    forge === "gh"
      ? ["pr", "create", "--base", o.base, "--head", o.branch, "--title", o.title, "--body", body, ...draft]
      : ["mr", "create", "--target-branch", o.base, "--source-branch", o.branch, "--title", o.title, "--description", body, "--yes", ...draft]
  const made = o.runner(forge, args, o.repo)
  if (made.code !== 0) return { status: "failed", detail: `${forge} failed: ${made.stderr.trim() || made.stdout.trim()}` }
  const url = /https?:\/\/\S+/.exec(made.stdout)?.[0]
  return { status: "opened", url, detail: url ?? "opened" }
}
