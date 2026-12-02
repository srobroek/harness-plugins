/**
 * The script-backed offload steps. Each runs one script from `scripts/` on a machine through a
 * {@link Transport} and turns its tab-separated lines into a JSON result. The scripts are idempotent;
 * these functions only validate input, choose defaults and parse. The doctor and the gate update are
 * in `doctor.ts`, which reuses the parsing here.
 */

import CLEANUP_SCRIPT from "./scripts/cleanup.sh" with { type: "text" }
import PROBE_SCRIPT from "./scripts/probe.sh" with { type: "text" }
import PROVISION_SCRIPT from "./scripts/provision.sh" with { type: "text" }
import UPDATE_SCRIPT from "./scripts/update.sh" with { type: "text" }
import { lastLine, type RunResult, type Transport, tail } from "./transport.ts"

export { CLEANUP_SCRIPT, PROBE_SCRIPT, PROVISION_SCRIPT, UPDATE_SCRIPT }

export const PROVISION_TIMEOUT_MS = 30 * 60_000
export const PROBE_TIMEOUT_MS = 120_000
export const UPDATE_TIMEOUT_MS = 15 * 60_000
export const CLEANUP_TIMEOUT_MS = 60_000
export const DEFAULT_ROOT = "~/offload"

/** One protocol line: its key and its tab-separated values. */
export type Line = { key: string; values: string[] }

export function parseLines(stdout: string): Line[] {
  return stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [key = "", ...values] = line.split("\t")
      return { key, values }
    })
}

/** Whether a text holds a control character (U+0000 to U+001F, or DEL). */
export function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** A path the scripts accept: absolute or under `~/`, one line, no `..` segment. */
export function checkPath(path: string, what: string): string | undefined {
  if (!(path.startsWith("/") || path === "~" || path.startsWith("~/"))) return `${what} must be absolute or start with ~/`
  if (hasControl(path)) return `${what} must be one line with no control characters`
  if (path.split("/").includes("..")) return `${what} must not contain a .. segment`
  return undefined
}

/** The repository name a URL ends in (`.../name.git` or `...:owner/name`), or undefined. */
export function repoName(url: string): string | undefined {
  const last = url.replace(/\/+$/, "").split(/[/:]/).at(-1)?.replace(/\.git$/, "")
  return last && /^[A-Za-z0-9._-]+$/.test(last) && last !== "." && last !== ".." ? last : undefined
}

/** The git transports offload runs: the scripts export the same list as `GIT_ALLOW_PROTOCOL`. */
export const GIT_PROTOCOLS = ["https", "ssh", "file"] as const

/**
 * The transport a repository URL selects, or undefined for anything outside {@link GIT_PROTOCOLS}:
 * `https://`, `ssh://`, scp-like `[user@]host:path`, `file://` and an absolute path.
 */
export function urlProtocol(url: string): (typeof GIT_PROTOCOLS)[number] | undefined {
  if (url.includes("::")) return undefined
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase()
  if (scheme !== undefined) return scheme === "https" || scheme === "ssh" || scheme === "file" ? scheme : undefined
  if (url.startsWith("/")) return "file"
  return /^([A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+:[^/]/.test(url) && !url.slice(0, url.indexOf(":")).includes("/") ? "ssh" : undefined
}

export function checkRepoUrl(url: string): string | undefined {
  if (url === "" || url.startsWith("-") || /\s/.test(url) || hasControl(url)) return "repoUrl must be one word that does not start with -"
  if (urlProtocol(url) === undefined)
    return "repoUrl must use https://, ssh://, user@host:path, file:// or an absolute path; other git transports never run"
  if (repoName(url) === undefined) return "repoUrl must end in a repository name"
  return undefined
}

export type Failure = { ok: false; machine: string; error: string; stderr?: string[] }

/** The failure a run ended with: the script's `fail` line, else the transport's error, else the exit code. */
export function failure(machine: string, lines: readonly Line[], result: RunResult): Failure | undefined {
  const failed = lines.find((line) => line.key === "fail")
  const done = lines.some((line) => line.key === "ok")
  if (failed === undefined && done && result.code === 0) return undefined
  const error =
    failed?.values.join("\t") ??
    (result.error !== undefined
      ? `transport: ${result.error}`
      : `transport: exit ${result.code}${lastLine(result.stderr) ? `: ${lastLine(result.stderr)}` : ""}`)
  const stderr = tail(result.stderr)
  return { ok: false, machine, error, ...(stderr.length > 0 ? { stderr } : {}) }
}

export function values(lines: readonly Line[], key: string): string[] {
  return lines.filter((line) => line.key === key).map((line) => line.values.join("\t"))
}

export function value(lines: readonly Line[], key: string): string | undefined {
  return lines.find((line) => line.key === key)?.values[0]
}

// --- provision -------------------------------------------------------------

export type ProvisionParams = { machine: string; repoUrl: string; path?: string; worktreeRoot?: string }

export type ProvisionResult =
  | {
      ok: true
      machine: string
      path: string
      worktreeRoot: string
      actions: string[]
      setup: string[]
      beads: boolean
      warnings: string[]
    }
  | Failure

/** The clone path and worktree root: `~/offload/<name>` and `<path>.worktrees` unless given. */
export function provisionPaths(params: ProvisionParams): { path: string; worktreeRoot: string } | string {
  const urlProblem = checkRepoUrl(params.repoUrl)
  if (urlProblem !== undefined) return urlProblem
  const path = (params.path ?? `${DEFAULT_ROOT}/${repoName(params.repoUrl)}`).replace(/\/+$/, "")
  const worktreeRoot = (params.worktreeRoot ?? defaultWorktreeRoot(path)).replace(/\/+$/, "")
  return checkPath(path, "path") ?? checkPath(worktreeRoot, "worktreeRoot") ?? { path, worktreeRoot }
}

/** The clone, setup, beads and worktree-root step of a provision. */
export async function provision(params: ProvisionParams, transport: Transport, signal?: AbortSignal): Promise<ProvisionResult> {
  const paths = provisionPaths(params)
  if (typeof paths === "string") return { ok: false, machine: transport.machine, error: `input: ${paths}` }
  const result = await transport.run(PROVISION_SCRIPT, [params.repoUrl, paths.path, paths.worktreeRoot], {
    timeoutMs: PROVISION_TIMEOUT_MS,
    signal,
  })
  const lines = parseLines(result.stdout)
  const failed = failure(transport.machine, lines, result)
  if (failed !== undefined) return failed
  return {
    ok: true,
    machine: transport.machine,
    path: value(lines, "path") ?? paths.path,
    worktreeRoot: value(lines, "worktree_root") ?? paths.worktreeRoot,
    actions: values(lines, "action"),
    setup: values(lines, "setup"),
    beads: value(lines, "beads") === "bootstrapped",
    warnings: values(lines, "warn"),
  }
}

// --- update ----------------------------------------------------------------

export type UpdateResult = { ok: true; machine: string; updated: string[] } | Failure

/** `pi update --extensions` on the machine, after `pi update --self` when `self` is set. Never on home. */
export async function updateMachine(transport: Transport, self: boolean, signal?: AbortSignal): Promise<UpdateResult> {
  const result = await transport.run(UPDATE_SCRIPT, [self ? "self" : ""], { timeoutMs: UPDATE_TIMEOUT_MS, signal })
  const lines = parseLines(result.stdout)
  const failed = failure(transport.machine, lines, result)
  if (failed !== undefined) return failed
  return { ok: true, machine: transport.machine, updated: values(lines, "updated") }
}

// --- cleanup ---------------------------------------------------------------

export type CleanupParams = { machine: string; worktree: string; worktreeRoot?: string }

export type CleanupResult = { ok: true; machine: string; path: string; state: "removed" | "absent"; branch?: string } | Failure

/** The worktree root derived from a clone path: the sibling directory `<clone>.worktrees`. */
export function defaultWorktreeRoot(clone: string): string {
  return `${clone.replace(/\/+$/, "")}.worktrees`
}

/**
 * Removes one linked worktree of `clone` (the machine's configured `subagents.machines.<label>.cwd`).
 * The script refuses a path outside the worktree root (default {@link defaultWorktreeRoot}) once symlinks
 * are resolved, and a worktree whose git common directory is not the clone's.
 */
export async function cleanup(
  params: CleanupParams,
  clone: string | undefined,
  transport: Transport,
  signal?: AbortSignal,
): Promise<CleanupResult> {
  if (clone === undefined)
    return { ok: false, machine: transport.machine, error: `confine.clone: no subagents.machines cwd for this machine; run offload_provision first` }
  const root = params.worktreeRoot ?? defaultWorktreeRoot(clone)
  const problem = checkPath(params.worktree, "worktree") ?? checkPath(clone, "clone") ?? checkPath(root, "worktreeRoot")
  if (problem !== undefined) return { ok: false, machine: transport.machine, error: `input: ${problem}` }
  const result = await transport.run(CLEANUP_SCRIPT, [params.worktree, clone, root], { timeoutMs: CLEANUP_TIMEOUT_MS, signal })
  const lines = parseLines(result.stdout)
  const failed = failure(transport.machine, lines, result)
  if (failed !== undefined) return failed
  const state = value(lines, "state")
  if (state !== "removed" && state !== "absent")
    return { ok: false, machine: transport.machine, error: `transport: the cleanup script reported no state` }
  const branch = value(lines, "branch")
  return {
    ok: true,
    machine: transport.machine,
    path: value(lines, "path") ?? params.worktree,
    state,
    ...(branch ? { branch } : {}),
  }
}
