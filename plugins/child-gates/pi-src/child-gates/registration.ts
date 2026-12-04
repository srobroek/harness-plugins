import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { loadPiPluginSettings, PI_SETTINGS_FILE } from "@srobroek/opencode-lib/pi-settings"

/** Packages that load before the extra packages: cc-safety-net blocks generic destructive commands first. */
export const LEADING_PACKAGES = ["cc-safety-net"] as const

/**
 * The public safety packages child-gates registers in every native child, each when it is installed. Registration
 * order is load order. The extra packages from the `child-gates` key load after `LEADING_PACKAGES` and before the
 * rest: pi-beads-enforcer prefixes every bash command with store exports, and a gate that reads the literal command
 * (such as one that judges only a first `git push`) has to see it first.
 */
export const DEFAULT_PACKAGES = [
  ...LEADING_PACKAGES,
  // child-gates registers its own package too, so a local child's own launches meet the same gate.
  "@srobroek/pi-child-gates",
  "@srobroek/pi-beads-enforcer",
  "@srobroek/pi-trunk-dev-policy",
  "@srobroek/pi-worktrunk-merge-policy",
  "context-mode",
] as const

/** `packageNames` with `extras` after the leading packages, each name once. */
export function registrationOrder(packageNames: readonly string[], extras: readonly string[]): string[] {
  const leading: readonly string[] = LEADING_PACKAGES
  return [...new Set([...packageNames.filter((name) => leading.includes(name)), ...extras, ...packageNames.filter((name) => !leading.includes(name))])]
}

export type PackageReader = (name: string) => {
  /** The installed package directory. */
  root?: string
  piExtensions?: unknown
  error?: string
  /** The manifest version of an npm package. */
  version?: string
  /** The commit checked out in a git package's clone. */
  commit?: string
  resolveExtension(extension: string): string | undefined
} | undefined

const DELETED_PACKAGE = "@srobroek/pi-safety"

/** Packages whose Pi extension was retired or whose package was deleted (pi-safety); listing one is ignored with a migration warning. */
export const RETIRED_PACKAGES: readonly string[] = ["@srobroek/pi-chezmoi-editor", DELETED_PACKAGE]

/** The migration guidance for the retired packages found, matching whether each is listed, installed or both; undefined when none. */
export function retiredNotice(state: RegistrationPlan["retiredState"]): string | undefined {
  // pi-safety's package was deleted, so an installed copy should go; chezmoi-editor still ships skills, so only its listing is stale.
  const names = [...new Set([...state.listed, ...state.installed.filter((name) => name === DELETED_PACKAGE)])]
  if (names.length === 0) return undefined
  const parts = names.map((name) => {
    const listed = state.listed.includes(name)
    const installed = name === DELETED_PACKAGE && state.installed.includes(name)
    const actions = [
      ...(listed ? ["remove it from child-gates.extraPackages"] : []),
      ...(installed ? ["uninstall it with `pi remove npm:" + name + "` (or delete it from the settings packages)"] : []),
    ]
    return `${name}: ${actions.join(" and ")}`
  })
  return `ignored retired package${names.length === 1 ? "" : "s"} (never registered): ${parts.join("; ")}`
}

export type RegistrationPlan = {
  /** Retired package names the configuration lists or pi still has installed; ignored, never fatal. */
  retiredPackages: string[]
  /** The retired packages the configuration lists, and those pi has installed; either set may overlap the other. */
  retiredState: { listed: string[]; installed: string[] }
  extensions: Array<{ id: string; path: string }>
  registeredPackages: string[]
  missingPackages: string[]
  brokenPackages: Array<{ name: string; reason: string }>
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

/** pi-subagents accepts ids matching `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`. */
const MAX_ID_LENGTH = 128

/** The readable id `cg-<name in base64url>-<index>`, or one built from a hash of the name when that is too long. */
function extensionId(name: string, index: number): string {
  const readable = `cg-${Buffer.from(name).toString("base64url")}-${index}`
  return readable.length <= MAX_ID_LENGTH ? readable : `cg-${createHash("sha256").update(name).digest("base64url")}-${index}`
}

/**
 * `skipPaths` are files that register nowhere, such as the registrar's own extension. A file that an earlier package
 * registered is not registered again: a git package may list a gate that a bundled entry already registered.
 */
export function buildRegistrationPlan(
  readPackage: PackageReader,
  extraPackages: readonly string[] = [],
  packageNames: readonly string[] = DEFAULT_PACKAGES,
  skipPaths: readonly string[] = [],
): RegistrationPlan {
  const extensions: RegistrationPlan["extensions"] = []
  const registeredPackages: string[] = []
  const missingPackages: string[] = []
  const brokenPackages: RegistrationPlan["brokenPackages"] = []
  const retiredPackages: string[] = []
  const retiredState: RegistrationPlan["retiredState"] = { listed: [], installed: [] }
  const seenPackages = new Set<string>()
  const seenPaths = new Set(skipPaths)

  for (const name of registrationOrder(packageNames, extraPackages)) {
    if (seenPackages.has(name)) continue
    seenPackages.add(name)
    if (RETIRED_PACKAGES.includes(name)) {
      retiredPackages.push(name)
      retiredState.listed.push(name)
      continue
    }
    const installed = readPackage(name)
    if (!installed) {
      missingPackages.push(name)
      continue
    }
    if (installed.error) {
      brokenPackages.push({ name, reason: installed.error })
      continue
    }
    if (!isStringArray(installed.piExtensions) || installed.piExtensions.length === 0) {
      brokenPackages.push({ name, reason: "package.json has no pi.extensions entries" })
      continue
    }

    let packageHasExtension = false
    for (const [index, extension] of installed.piExtensions.entries()) {
      const extensionPath = installed.resolveExtension(extension)
      if (!extensionPath) {
        brokenPackages.push({
          name,
          reason: `pi.extensions[${index}] '${extension}' does not resolve to an installed file`,
        })
        continue
      }
      packageHasExtension = true
      if (seenPaths.has(extensionPath)) continue
      seenPaths.add(extensionPath)
      extensions.push({ id: extensionId(name, index), path: extensionPath })
    }
    if (packageHasExtension) registeredPackages.push(name)
  }

  // An installed retired package is noticed even when the configuration never lists it; it is never registered.
  for (const name of RETIRED_PACKAGES) {
    if (!readPackage(name)) continue
    retiredState.installed.push(name)
    if (!seenPackages.has(name)) retiredPackages.push(name)
  }

  return { extensions, registeredPackages, missingPackages, brokenPackages, retiredPackages, retiredState }
}

/** `plan` with the sentinel last, when a package is broken or `problems` keeps the gates out of force. */
export function withFailureSentinel(plan: RegistrationPlan, sentinelPath: string, problems: readonly unknown[] = []): RegistrationPlan {
  if (plan.brokenPackages.length === 0 && problems.length === 0) return plan
  return {
    ...plan,
    extensions: [...plan.extensions, { id: "cg-sentinel", path: sentinelPath }],
  }
}

/** The real path of `extension` under `root`, or undefined when it escapes `root` or is not a file. */
function resolveInside(root: string, extension: string): string | undefined {
  try {
    const realPath = realpathSync(path.resolve(root, extension))
    return realPath.startsWith(`${realpathSync(root)}${path.sep}`) && statSync(realPath).isFile() ? realPath : undefined
  } catch {
    return undefined
  }
}

const GIT_PREFIX = "git:"
/** pi's parseGitUrl takes a source without `git:` as git only when it is such a URL. */
const GIT_URL = /^(https?|ssh|git):\/\//i
const URL_SCHEMES = ["https://", "http://", "ssh://", "git://"]
const SCP_SOURCE = /^git@([^:]+):(.+)$/
const SAFE_PATH_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function isGitSource(name: string): boolean {
  return name.startsWith(GIT_PREFIX) || GIT_URL.test(name)
}

/** `repoPath` without the `@<ref>` pi's splitRef takes off: the text after its first `@`, when neither side is empty. */
function withoutRef(repoPath: string): string {
  const at = repoPath.indexOf("@")
  return at > 0 && at < repoPath.length - 1 ? repoPath.slice(0, at) : repoPath
}

/**
 * The host and path parts of the directory pi 1.6.0 clones a user-scope git source to, `<agentDir>/git/<host>/<path>`,
 * following its parseGitUrl, splitRef, parseGenericGitUrl and buildGitSource:
 * - `git@<host>:<path>` (scp form), with the ref split off the path only
 * - an `https://`, `http://`, `ssh://` or `git://` URL: its hostname (no user, no port) and its path
 * - `<host>/<path>`, where the host has a dot or is `localhost`
 * Then a path that starts with `/` is refused, a trailing `.git` is dropped, and the path needs two parts. pi reads
 * github.com, gitlab.com and bitbucket.org sources with hosted-git-info first, which gives the same `<owner>/<repo>`
 * for these shapes. Every part must also match SAFE_PATH_PART, which is stricter than pi. Undefined for anything else.
 */
export function gitInstallParts(source: string): string[] | undefined {
  const url = source.startsWith(GIT_PREFIX) ? source.slice(GIT_PREFIX.length).trim() : source
  let host: string
  let repoPath: string
  const scp = SCP_SOURCE.exec(url)
  if (scp) {
    host = scp[1] ?? ""
    repoPath = withoutRef(scp[2] ?? "")
  } else if (URL_SCHEMES.some((scheme) => url.startsWith(scheme))) {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return undefined
    }
    host = parsed.hostname
    repoPath = withoutRef(parsed.pathname.replace(/^\/+/, ""))
  } else {
    const slash = url.indexOf("/")
    if (slash < 0) return undefined
    host = url.slice(0, slash)
    repoPath = withoutRef(url.slice(slash + 1))
    if (!host.includes(".") && host !== "localhost") return undefined
  }
  if (repoPath.startsWith("/")) return undefined
  const parts = repoPath.replace(/\.git$/, "").replace(/^\/+/, "").split("/")
  if (parts.length < 2 || ![host, ...parts].every((part) => SAFE_PATH_PART.test(part))) return undefined
  return [host, ...parts]
}

/** An npm name lives in `<agentDir>/npm/node_modules/<name>`, a git source where pi clones it. */
export function packageRoot(agentDir: string, name: string): string | undefined {
  if (!isGitSource(name)) return path.join(agentDir, "npm", "node_modules", name)
  const parts = gitInstallParts(name)
  return parts === undefined ? undefined : path.join(agentDir, "git", ...parts)
}

function readInstalledPackage(agentDir: string, name: string) {
  const root = packageRoot(agentDir, name)
  if (root === undefined) return undefined
  const manifestPath = path.join(root, "package.json")
  if (!existsSync(manifestPath)) return undefined

  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown; pi?: { extensions?: unknown } }
    const commit = isGitSource(name) ? gitCommit(root) : undefined
    return {
      root,
      piExtensions: manifest.pi?.extensions,
      ...(commit !== undefined ? { commit } : !isGitSource(name) && typeof manifest.version === "string" ? { version: manifest.version } : {}),
      resolveExtension: (extension: string) => resolveInside(root, extension),
    }
  } catch (error) {
    return {
      error: `cannot read package.json: ${error instanceof Error ? error.message : String(error)}`,
      resolveExtension: () => undefined,
    }
  }
}

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/**
 * The commit checked out in the git clone at `root`, read from `.git` without running git: a detached `HEAD`, or the
 * branch it names, from a loose ref or `packed-refs`. Undefined when none of those gives a commit.
 */
export function gitCommit(root: string): string | undefined {
  try {
    const gitDir = path.join(root, ".git")
    const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim()
    if (COMMIT.test(head)) return head
    const ref = /^ref: (refs\/[^\s]+)$/.exec(head)?.[1]
    if (ref === undefined || ref.split("/").includes("..")) return undefined
    const loose = path.join(gitDir, ref)
    if (existsSync(loose)) {
      const sha = readFileSync(loose, "utf8").trim()
      return COMMIT.test(sha) ? sha : undefined
    }
    const packed = path.join(gitDir, "packed-refs")
    if (!existsSync(packed)) return undefined
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const [sha, name] = line.trim().split(" ")
      if (name === ref && sha !== undefined && COMMIT.test(sha)) return sha
    }
    return undefined
  } catch {
    return undefined
  }
}

/** The top-level key of the user-scope `settings.json` that holds child-gates' settings. */
export const SETTINGS_KEY = "child-gates"

/** `<agentDir>/settings.json`, the only settings file child-gates reads. */
export function userSettingsPath(agentDir: string): string {
  return path.join(agentDir, PI_SETTINGS_FILE)
}

/** How a message names the key: `<agentDir>/settings.json key "child-gates"`. */
function settingName(agentDir: string): string {
  return `${userSettingsPath(agentDir)} key "${SETTINGS_KEY}"`
}

/** How a problem names the key without a path. */
export const SETTINGS_KEY_PACKAGE = `settings key "${SETTINGS_KEY}"`

/** A problem with the `child-gates` key: `message` names the file for local diagnostics, `reason` names no path. */
export class SettingsKeyError extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message)
  }
}

/** A problem that keeps the gates out of force: path-free `package` and `reason`, and a local `detail` that may name paths. */
export type LocalProblem = { package: string; reason: string; detail: string }

/** Whether the user-scope `settings.json` sets anything under the `child-gates` key. Throws when the file cannot be used. */
export function hasSettingsKey(agentDir: string): boolean {
  return Object.keys(readChildGatesKey(agentDir)).length > 0
}

/** The object under the key, `{}` without one. Throws the reader's warning, which names the file, when it cannot be used. */
function readChildGatesKey(agentDir: string): Readonly<Record<string, unknown>> {
  // pi takes an empty settings.json for `{}`.
  if (isEmptyFile(userSettingsPath(agentDir))) return {}
  const { options, warning } = loadPiPluginSettings(userSettingsPath(agentDir), SETTINGS_KEY, "so child launches are refused")
  if (warning !== undefined) throw new SettingsKeyError(warning, warning.replaceAll(userSettingsPath(agentDir), "pi's user settings.json").replaceAll(agentDir, "the pi agent directory"))
  return options
}

function isEmptyFile(file: string): boolean {
  try {
    return readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim() === ""
  } catch {
    return false
  }
}

/**
 * The packages that the `child-gates` key of the user-scope `settings.json` adds to the built-in gates. The key is
 * optional: without it, none. A project's `.pi/settings.json` is never read, so a repository cannot change the gates.
 * Throws an error that names the file and the key when the file cannot be read or is not a JSON object, the value has
 * the wrong shape, or it names a git source that pi would not install where child-gates looks.
 */
export function readExtraPackages(agentDir: string): string[] {
  const settings = readChildGatesKey(agentDir)
  const key = settingName(agentDir)
  const extras = settings.extraPackages
  if (extras === undefined) return []
  if (!isStringArray(extras) || extras.some((name) => name.trim() !== name || name.length === 0)) {
    const reason = "extraPackages must be an array of non-empty package names"
    throw new SettingsKeyError(`${key}: ${reason}`, reason)
  }
  const malformed = extras.find((name) => isGitSource(name) && gitInstallParts(name) === undefined)
  if (malformed !== undefined) {
    const reason = `extraPackages entry '${malformed}' is not a git source that pi installs under git/<host>/<owner>/<repo>`
    throw new SettingsKeyError(`${key}: ${reason}`, reason)
  }
  return extras
}

/** One problem per package that the `child-gates` key names and `plan` could not register: not installed, or broken. */
export function extraPackageProblems(agentDir: string, extras: readonly string[], plan: RegistrationPlan): LocalProblem[] {
  const key = settingName(agentDir)
  const missing = extras
    .filter((name) => plan.missingPackages.includes(name))
    .map((name) => ({
      package: name,
      reason: "is named in extraPackages but not installed",
      detail: `${key}: extraPackages entry '${name}' is not installed; child-gates looked for ${path.join(packageRoot(agentDir, name) ?? name, "package.json")}`,
    }))
  const broken = plan.brokenPackages
    .filter(({ name }, index, all) => extras.includes(name) && all.findIndex((other) => other.name === name) === index)
    .map(({ name, reason }) => ({ package: name, reason: `does not resolve: ${reason}`, detail: `${key}: extraPackages entry '${name}' does not resolve: ${reason}` }))
  return [...missing, ...broken]
}

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent")
}

/** Reads packages from where pi installs them for the user: npm names under `npm/node_modules`, git sources under `git/`. */
export function createPackageReader(agentDir: string): PackageReader {
  return (name) => readInstalledPackage(agentDir, name)
}
