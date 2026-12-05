/**
 * The journeys.py runner and formula installer shared by the host adapters.
 */

import { execFile } from "node:child_process"
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { basename, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { type FormulaFailure, installFormulas as installShipped } from "@srobroek/opencode-lib/formulas"

const execFileAsync = promisify(execFile)
export const TIMEOUT_MS = 600_000
const MAX_BUFFER = 10 * 1024 * 1024

function pluginAsset(path: string): string {
  const candidates = [
    fileURLToPath(new URL(`../skills/${path}`, import.meta.url)),
    fileURLToPath(new URL(`../common/skills/${path}`, import.meta.url)),
    fileURLToPath(new URL(`../../common/skills/${path}`, import.meta.url)),
  ]
  const asset = candidates.find(existsSync)
  if (asset === undefined) throw new Error(`journeys plugin asset not found: ${path}`)
  return asset
}

export const JOURNEYS_SCRIPT = pluginAsset("journey-init/scripts/journeys.py")
export const FORMULAS_DIR = pluginAsset("journey-verify/formulas/")
export const REQUIRED_FORMULAS = ["journey-step-agentic-verification", "journey-step-human-verification"] as const

export type Exec = (
  file: string,
  args: string[],
  options: { cwd: string; shell: false; timeout: number; maxBuffer: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>

const exec: Exec = async (file, args, options) => {
  const result = await execFileAsync(file, args, options)
  return { stdout: result.stdout, stderr: result.stderr }
}

export type JourneysCommand = "index" | "lint" | "prune"

export type JourneysIndexParams = {
  command: JourneysCommand
  journeysDir: string
  keep?: number
  yes?: boolean
  journey?: string
}

const COMMANDS: readonly JourneysCommand[] = ["index", "lint", "prune"]

export function readIndexParams(input: unknown): JourneysIndexParams | string {
  const value = (input ?? {}) as Record<string, unknown>
  const command = value.command as JourneysCommand
  if (!COMMANDS.includes(command)) return "command must be index, lint or prune"
  if (typeof value.journeysDir !== "string" || value.journeysDir === "") return "journeysDir is required"
  const params: JourneysIndexParams = { command, journeysDir: value.journeysDir }
  if (value.keep !== undefined) {
    if (typeof value.keep !== "number" || !Number.isSafeInteger(value.keep) || value.keep < 0)
      return "keep must be a nonnegative safe integer"
    params.keep = value.keep
  }
  if (value.yes !== undefined) params.yes = value.yes === true
  if (value.journey !== undefined) {
    if (typeof value.journey !== "string" || value.journey === "") return "journey must be a non-empty string"
    params.journey = value.journey
  }
  return params
}

/** Retention `journeys.py prune` applies when `--keep` is omitted. */
export const DEFAULT_PRUNE_KEEP = 20

/** What the user confirms for a prune: the exact journey or all of them, and the retention count. */
export function prunePrompt(params: JourneysIndexParams): string {
  const scope = params.journey === undefined ? `ALL journeys in ${params.journeysDir}` : `journey ${params.journey} in ${params.journeysDir}`
  const keep = `keep the newest ${params.keep ?? DEFAULT_PRUNE_KEEP} runs of each`
  return params.yes === true ? `delete older run files of ${scope}; ${keep}` : `show prune candidates for ${scope}; ${keep}`
}

export function indexResource(params: JourneysIndexParams): string {
  if (params.command !== "prune") return `${params.command} ${params.journeysDir}`
  return `prune ${params.journeysDir} ${params.journey ?? "*all*"}`
}

export type JourneysExecution =
  | { stdout: string; stderr: string; exitCode: number }
  | { stdout: string; stderr: string; unrun: string }

export function journeysWrites(params: Pick<JourneysIndexParams, "command" | "yes">): boolean {
  if (params.command === "lint") return false
  if (params.command === "prune") return params.yes === true
  return true
}

export function journeysArgs(params: JourneysIndexParams, script = JOURNEYS_SCRIPT): string[] {
  const args = [script, params.command, params.journeysDir]
  if (params.command !== "prune") return args
  if (params.keep !== undefined) args.push("--keep", String(params.keep))
  if (params.journey !== undefined) args.push("--journey", params.journey)
  if (params.yes) args.push("--yes")
  return args
}

type ExecError = { code?: unknown; killed?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown }

export async function runJourneys(
  cwd: string,
  params: JourneysIndexParams,
  signal?: AbortSignal,
  runner: Exec = exec,
  timeoutMs = TIMEOUT_MS,
  script = JOURNEYS_SCRIPT,
): Promise<JourneysExecution> {
  try {
    const result = await runner("python3", journeysArgs(params, script), {
      cwd,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
      signal,
    })
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 }
  } catch (error) {
    const failure: ExecError = typeof error === "object" && error !== null ? error : {}
    const stdout = typeof failure.stdout === "string" ? failure.stdout : ""
    const stderr = typeof failure.stderr === "string" ? failure.stderr : typeof failure.message === "string" ? failure.message : ""
    if (signal?.aborted) return { stdout, stderr, unrun: "cancelled" }
    if (failure.killed === true && failure.code === null) return { stdout, stderr, unrun: `timed out after ${timeoutMs / 1000} s` }
    return { stdout, stderr, exitCode: typeof failure.code === "number" ? failure.code : 1 }
  }
}

function localPath(raw: string): string | null {
  if (!raw.includes("://") && !raw.startsWith("file:")) return raw
  if (!raw.startsWith("file:")) return null
  try {
    return fileURLToPath(raw)
  } catch {
    return null
  }
}

/** Resolve a local path or file URL and reject `..` before normalizing symlinks. */
export function managedRoot(dir: string, base: string): string | null {
  const local = localPath(dir)
  if (local === null) return null
  if (local.split(sep === "\\" ? /[\\/]/ : "/").includes("..")) return null
  try {
    return realpathSync(resolve(base, local))
  } catch {
    return null
  }
}

export function formulaSources(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith(".formula.toml")).sort().map((name) => join(dir, name))
}

export type InstallResult = { ok: boolean; text: string; copied?: number; unchanged?: number }

const FORMULA_SUFFIX = ".formula.toml"

/** The journeys wording of a refusal from the shared formula install. */
function installRefusal(failure: FormulaFailure, repoRoot: string): string {
  const paths = failure.paths.join(", ")
  const required = REQUIRED_FORMULAS.some((name) => basename(paths) === `${name}${FORMULA_SUFFIX}`)
  switch (failure.kind) {
    case "symlinked-directory":
      return `ERROR unsafe symlink: ${paths}`
    case "no-workspace":
      return `ERROR not a Beads workspace: ${repoRoot}`
    case "destination-not-directory":
      return `ERROR unsafe formula destination: ${paths}`
    case "source-symlink":
    case "source-missing":
      return required ? `ERROR required formula missing or unsafe: ${paths}` : `ERROR unsafe formula source: ${paths}`
    case "source-unreadable":
      return required ? `ERROR required formula missing or unsafe: ${paths} (${failure.code})` : `ERROR unsafe formula source: ${paths} (${failure.code})`
    case "destination-symlink":
    case "destination-not-file":
    case "destinations-unsafe":
      return `ERROR unsafe formula destinations: ${paths}`
    case "destination-unreadable":
      return `ERROR unsafe formula destinations: ${paths} (${failure.code})`
    case "destination-unwritable":
      return `ERROR cannot write formula destination: ${paths} (${failure.code})${failure.copied.length > 0 ? `; already copied: ${failure.copied.join(", ")}` : ""}`
    case "divergent":
      return `ERROR refusing to overwrite divergent formula files: ${paths}`
  }
}

export function installFormulas(
  rawRepoRoot: string,
  force: boolean,
  base: string,
  rawSourcesDir = FORMULAS_DIR,
): InstallResult {
  const repoRoot = managedRoot(rawRepoRoot, base)
  const sourcesDir = managedRoot(rawSourcesDir, base)
  if (repoRoot === null) return { ok: false, text: `ERROR not a Beads workspace: ${rawRepoRoot}` }
  if (sourcesDir === null) return { ok: false, text: `ERROR no formula sources: ${rawSourcesDir}` }
  const result = installShipped({
    workspace: repoRoot,
    cwd: repoRoot,
    names: () => formulaSources(sourcesDir).map((source) => basename(source).slice(0, -FORMULA_SUFFIX.length)),
    sourcePreflight: REQUIRED_FORMULAS,
    sourceDir: sourcesDir,
    force,
    refusals: "collect",
  })
  if (result.failure !== undefined) return { ok: false, text: installRefusal(result.failure, repoRoot) }
  const copied = result.copied.length
  const unchanged = result.unchanged.length
  return { ok: true, text: `formulas: ${copied} copied, ${unchanged} unchanged`, copied, unchanged }
}
