import { appendFileSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { type FormulaFailure, installFormulas as installShipped } from "@srobroek/opencode-lib/formulas"
import { whereArgv } from "./beads.ts"

/**
 * Each setup phase gets its own budget, so one slow networked phase neither starves
 * the phases after it nor hangs setup. A rerun skips the phases already complete.
 */
export const PHASE_TIMEOUT_MS = 60_000

export type RunResult = { exitCode: number; stdout: string; stderr: string }

export const STOPPED = "stopped by the tool call; rerun to resume, finished phases are skipped"

/** Read through a call so a signal aborted mid-run is not narrowed away by an earlier check. */
const isStopped = (signal?: AbortSignal): boolean => signal?.aborted === true

export async function run(
  argv: string[],
  cwd: string | undefined,
  deadline: number,
  signal?: AbortSignal,
): Promise<RunResult> {
  if (signal?.aborted === true) return { exitCode: 130, stdout: "", stderr: STOPPED }
  const remaining = deadline - Date.now()
  if (remaining <= 0)
    return { exitCode: 124, stdout: "", stderr: "phase budget exhausted; earlier phases may have landed" }
  if (testSpawn) return testSpawn(argv, { cwd, timeout: remaining })
  try {
    const proc = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: remaining, env: process.env, ...(signal ? { signal } : {}) })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (isStopped(signal)) return { exitCode: 130, stdout, stderr: `${stderr}\n${STOPPED}` }
    if (proc.signalCode !== null && Date.now() >= deadline)
      return { exitCode: 124, stdout, stderr: `${stderr}\nphase budget exhausted; earlier phases may have landed` }
    return { exitCode, stdout, stderr }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { exitCode: 1, stdout: "", stderr: message }
  }
}
/** `specify`/`bd` answer `--version`; `version` and `-h` cover CLIs that reject it. */
const PROBE_ARGS: readonly (readonly string[])[] = [["--version"], ["version"], ["-h"]]

/**
 * Why `bin` cannot actually RUN, not merely whether it resolves on PATH: `which`
 * succeeds for a mise shim whose tool is not installed, and such a shim fails
 * every probe. Returns null when `bin` runs, else the failure detail; a probe cut
 * off by the phase deadline says so, because the binary may well be on PATH.
 */
export async function unavailable(bin: string, deadline: number, signal?: AbortSignal): Promise<string | null> {
  for (const args of PROBE_ARGS) {
    const r = await run([bin, ...args], undefined, deadline, signal)
    if (r.exitCode === 0) return null
    if (signal?.aborted === true) return STOPPED
    if (r.exitCode === 124 && Date.now() >= deadline) return `${bin} probe timed out`
  }
  return `${bin} not on PATH or does not run`
}

export const FORMULAS = [
  "speckit-feature",
  "speckit-lean",
  "speckit-basic",
  "mol-speckit-iterate",
  "mol-speckit-fix-findings",
  "mol-speckit-bugfix",
  "mol-speckit-refine",
] as const

export const EXTENSIONS = [
  // agent-context is bundled in the core catalog; the other ids remain in the
  // community catalog (discovery-only by default). Do not bypass catalog trust.
  "agent-context",
  "bugfix",
  "cleanup",
  "critique",
  "fix-findings",
  "iterate",
  "qa",
  "refine",
  "retro",
  "security-review",
  "status-report",
  "tinyspec",
] as const

export const CATALOG_URL = "https://raw.githubusercontent.com/github/spec-kit/main/extensions/catalog.community.json"
export const GITIGNORE_ENTRY = "specs/**/spec-status.md"

export type SpawnFn = (argv: string[], opts: { cwd?: string; timeout: number }) => RunResult | Promise<RunResult>

let testSpawn: SpawnFn | null = null
let testPluginRoot: string | null = null

export function setSpawnForTests(fn: SpawnFn | null): void {
  testSpawn = fn
}

export function setPluginRootForTests(root: string | null): void {
  testPluginRoot = root
}

/** The package root: `src/` and the bundled `dist/` both sit one level below it. */
export function pluginRoot(): string {
  if (testPluginRoot) return testPluginRoot
  return join(dirname(fileURLToPath(import.meta.url)), "..")
}

export function parseSpecifyMajorMinor(versionOut: string): { major: number; minor: number } | null {
  const m = versionOut.match(/(\d+)\.(\d+)/)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]) }
}

/** The oldest `specify` CLI setup accepts; the manifest and README state the same minimum. */
const SPECIFY_MINIMUM = { major: 1, minor: 4 }

export function specifyVersionOk(versionOut: string): boolean {
  const v = parseSpecifyMajorMinor(versionOut)
  if (!v) return false
  return v.major > SPECIFY_MINIMUM.major || (v.major === SPECIFY_MINIMUM.major && v.minor >= SPECIFY_MINIMUM.minor)
}

export function ensureGitignore(repo: string): string {
  safePath(join(repo, ".gitignore"), repo)
  const gi = join(repo, ".gitignore")
  const existing = existsSync(gi) ? readFileSync(gi, "utf8") : ""
  if (existing.split("\n").some((l) => l.trim() === GITIGNORE_ENTRY)) {
    return "gitignore already has spec-status.md"
  }
  const prefix = existing.length === 0 || existing.endsWith("\n") ? "" : "\n"
  if (existsSync(gi)) appendFileSync(gi, `${prefix}${GITIGNORE_ENTRY}\n`)
  else writeFileSync(gi, `${GITIGNORE_ENTRY}\n`)
  return "appended specs/**/spec-status.md to .gitignore"
}

/**
 * Refuse a symlink below `base`. Only the components under `base` are checked: they are repo
 * content (or a shipped formula file) that could redirect a read or write. `base` itself and
 * everything above it is the user's filesystem (macOS `/var`, `~/dev` -> a volume), so a
 * symlinked repo root is accepted: the user chose that path and repo content cannot swap it.
 */
function safePath(path: string, base: string): void {
  const root = resolve(base)
  const rel = relative(root, resolve(path))
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path escapes ${root}: ${path}`)
  let current = root
  for (const part of rel.split(sep === "\\" ? /[\\/]/ : "/").filter(Boolean)) {
    current = join(current, part)
    const st = lstatSync(current, { throwIfNoEntry: false })
    if (st?.isSymbolicLink()) throw new Error(`unsafe symlink: ${current}`)
  }
}

/** The setup wording of a refusal from the shared formula install. */
function installRefusal(failure: FormulaFailure): string {
  const paths = failure.paths.join(", ")
  switch (failure.kind) {
    case "symlinked-directory":
    case "source-symlink":
    case "destination-symlink":
      return `unsafe symlink: ${paths}`
    case "source-missing":
      return `required formula missing or unsafe: ${paths}`
    case "source-unreadable":
      return `required formula missing or unsafe: ${paths} (${failure.code})`
    case "destination-not-directory":
      return `formula destination is not a directory: ${paths}`
    case "destination-unreadable":
      return `cannot read formula destination (${failure.code}): ${paths}`
    case "destination-unwritable":
      return `cannot write formula destination (${failure.code}): ${paths}${failure.copied.length > 0 ? `; already copied: ${failure.copied.join(", ")}` : ""}`
    case "no-workspace":
    case "destination-not-file":
    case "destinations-unsafe":
    case "divergent":
      return `refusing divergent formula destination: ${paths}`
  }
}

export function installFormulas(repo: string, srcDir: string): string[] {
  const result = installShipped({ workspace: repo, cwd: process.cwd(), names: FORMULAS, sourceDir: srcDir, requireWorkspace: false, refusals: "first" })
  if (result.failure !== undefined) throw new Error(installRefusal(result.failure))
  return result.copied.map((name) => `copied ${name}`)
}

/**
 * A note when the beads plugin's `beads-feature` formula is missing: user stories can then not
 * become features. The beads plugin ships and installs it; no plugin imports another.
 */
export function storyFormulaNote(repo: string): string | undefined {
  if (lstatSync(join(repo, ".beads", "formulas", "beads-feature.formula.toml"), { throwIfNoEntry: false })?.isFile())
    return undefined
  return "beads-feature is not installed; run the beads plugin's beads_formulas tool to split user stories into features"
}

/** Extension ids `specify` records as installed in `.specify/extensions/.registry`. */
export function installedExtensions(repo: string): Set<string> {
  const registry = join(repo, ".specify", "extensions", ".registry")
  safePath(registry, repo)
  if (!existsSync(registry)) return new Set()
  try {
    const data: unknown = JSON.parse(readFileSync(registry, "utf8"))
    const extensions = data !== null && typeof data === "object" && "extensions" in data ? data.extensions : undefined
    if (extensions === null || typeof extensions !== "object" || Array.isArray(extensions)) return new Set()
    return new Set(Object.keys(extensions))
  } catch {
    // specify reads a corrupt registry as empty too, so every add is attempted.
    return new Set()
  }
}

/**
 * The community catalog's state in `.specify/extension-catalogs.yml`: registered as an
 * install source, absent, or present with other settings that only the user may change.
 */
export function communityCatalogState(repo: string): "trusted" | "absent" | "conflict" {
  const config = join(repo, ".specify", "extension-catalogs.yml")
  safePath(config, repo)
  if (!existsSync(config)) return "absent"
  const parsed: unknown = Bun.YAML.parse(readFileSync(config, "utf8"))
  const catalogs =
    parsed !== null && typeof parsed === "object" && "catalogs" in parsed && Array.isArray(parsed.catalogs)
      ? parsed.catalogs
      : []
  let conflict = false
  for (const entry of catalogs as unknown[]) {
    if (entry === null || typeof entry !== "object") continue
    const { name, url, install_allowed: installAllowed } = entry as Record<string, unknown>
    if (url === CATALOG_URL && installAllowed === true) return "trusted"
    if (name === "community" || url === CATALOG_URL) conflict = true
  }
  return conflict ? "conflict" : "absent"
}

/** The spec-kit integration `specify init` uses in OpenCode unless the call or the plugin options name another. */
export const DEFAULT_INTEGRATION = "codex"

/** pi's default: spec-kit's first-party pi integration writes the `/speckit.*` prompts to `.pi/prompts/`. */
export const PI_INTEGRATION = "pi"

export type SetupParams = {
  integration?: string
  script?: string
  force?: boolean
  workspace?: string
  installAllowed?: boolean
  skipSpecify?: boolean
}

export type PhaseResult = { phase: string; status: "done" | "skipped" | "failed"; detail: string }
export type SetupResult = { ok: boolean; text: string; phases: PhaseResult[] }

/** A failed command's own words: specify prints warnings on stderr and the error on stdout. */
export function output(result: RunResult): string {
  return [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n") || `exit ${result.exitCode}`
}

/**
 * Bootstrap `params.workspace`, resolved against the caller's `cwd`. Every phase
 * detects work already done and skips it, so a rerun resumes after a failure.
 */
export async function runSetup(params: SetupParams, cwd: string, signal?: AbortSignal): Promise<SetupResult> {
  const repo = resolve(cwd, params.workspace ?? ".")
  const phases: PhaseResult[] = []
  const record = (phase: string, status: PhaseResult["status"], detail: string) =>
    phases.push({ phase, status, detail })
  const finish = (): SetupResult => ({
    ok: phases.every((row) => row.status !== "failed"),
    text: phases.map((row) => `${row.phase}: ${row.status} -- ${row.detail}`).join("\n"),
    phases,
  })
  const budget = () => Date.now() + PHASE_TIMEOUT_MS
  const integration = params.integration ?? DEFAULT_INTEGRATION
  const script = params.script ?? "sh"
  let current = "preflight"
  const fail = (detail: string): SetupResult => {
    record(current, "failed", detail)
    return finish()
  }
  try {
    safePath(join(repo, ".specify"), repo)
    safePath(join(repo, ".beads"), repo)
    safePath(join(repo, ".gitignore"), repo)
    if (params.skipSpecify) record("specify", "skipped", "skipSpecify: specify CLI steps omitted")
    else {
      current = "specify"
      const deadline = budget()
      const specifyMissing = await unavailable("specify", deadline, signal)
      if (specifyMissing) return fail(specifyMissing)
      const ver = await run(["specify", "--version"], repo, deadline, signal)
      if (ver.exitCode !== 0 || !specifyVersionOk(`${ver.stdout}\n${ver.stderr}`))
        return fail(`specify-cli >= ${SPECIFY_MINIMUM.major}.${SPECIFY_MINIMUM.minor}.0 required. Got: ${ver.stdout || ver.stderr}`)
      record(current, "done", ver.stdout.trim())
      current = "specify init"
      if (existsSync(join(repo, ".specify")) && !params.force)
        record(current, "skipped", ".specify already present (pass force=true to re-scaffold)")
      else {
        const init = await run(
          [
            "specify",
            "init",
            "--here",
            "--force",
            "--integration",
            integration,
            "--script",
            script,
            "--ignore-agent-tools",
          ],
          repo,
          budget(),
          signal,
        )
        if (init.exitCode !== 0) return fail(output(init))
        record(current, "done", "scaffolded .specify/")
      }
      current = "catalog community"
      // specify reads SPECKIT_CATALOG_URL first, as one install-allowed catalog that replaces every other.
      const envCatalog = process.env.SPECKIT_CATALOG_URL
      if (envCatalog)
        record(
          current,
          "skipped",
          `SPECKIT_CATALOG_URL=${envCatalog} replaces every catalog for specify; no project catalog is registered or read`,
        )
      else if (!params.installAllowed)
        record(
          current,
          "skipped",
          "not registered: the public community catalog becomes an install source only with installAllowed=true, after vetting",
        )
      else {
        const state = communityCatalogState(repo)
        if (state === "trusted") record(current, "skipped", "already registered as an install source")
        else if (state === "conflict")
          return fail(
            "a community catalog entry with other settings exists in .specify/extension-catalogs.yml; resolve it explicitly, then retry",
          )
        else {
          const catalog = await run(
            ["specify", "extension", "catalog", "add", "--name", "community", "--install-allowed", CATALOG_URL],
            repo,
            budget(),
            signal,
          )
          if (catalog.exitCode !== 0) return fail(output(catalog))
          record(current, "done", "registered as an install source (installAllowed=true)")
        }
      }
      const installed = installedExtensions(repo)
      const hint =
        params.installAllowed || envCatalog
          ? ""
          : " (an extension found only in the community catalog needs installAllowed=true)"
      for (const ext of EXTENSIONS) {
        current = `extension ${ext}`
        if (installed.has(ext)) {
          record(current, "skipped", "already installed")
          continue
        }
        const add = await run(["specify", "extension", "add", ext], repo, budget(), signal)
        if (signal?.aborted === true) return fail(STOPPED)
        if (add.exitCode !== 0) {
          // Optional upstream capabilities must not block beads or formula setup.
          // No success is written to the registry; a rerun retries this extension.
          record(current, "skipped", `not installed: ${output(add)}${hint}`)
          continue
        }
        record(current, "done", "installed")
      }
    }
    // Beads is required: without its workspace and the formulas there is no molecule workflow.
    current = "beads"
    const deadline = budget()
    const bdMissing = await unavailable("bd", deadline, signal)
    if (bdMissing) return fail(`${bdMissing}; install beads (bd), then rerun setup`)
    // The tasks.md guard asks the same question, so setup and the guard agree on the workspace.
    const where = await run(whereArgv(repo), repo, deadline, signal)
    if (where.exitCode === 0) record(current, "skipped", "beads workspace already present")
    else {
      const init = await run(["bd", "init", "--skip-hooks"], repo, deadline, signal)
      if (init.exitCode !== 0) return fail(`bd init: ${output(init)}`)
      record(current, "done", "bd init --skip-hooks")
    }
    current = "formulas"
    const copied = installFormulas(repo, join(pluginRoot(), "formulas"))
    const story = storyFormulaNote(repo)
    const formulas = copied.length ? copied.join(", ") : "every formula already present"
    record(current, copied.length ? "done" : "skipped", story ? `${formulas}; ${story}` : formulas)
    current = "gitignore"
    const gitignore = ensureGitignore(repo)
    record(current, gitignore.startsWith("appended") ? "done" : "skipped", gitignore)
    return finish()
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
}
