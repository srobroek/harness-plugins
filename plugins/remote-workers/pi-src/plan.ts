/**
 * The child-gates gate plan: what a machine must load for the safety gates to hold there.
 *
 * STUB: the plan's JSON comes from a `child-gates-plan` command that no plugin here ships any more;
 * the doctor treats the whole check as advisory. Its shape below is an assumption, read only through {@link parseGatePlan}, so that when the
 * real shape lands only this adapter changes. Until a machine has that command, the probe's own
 * approximation stands in (the child-gates extension files with their sha256 and the settings key),
 * converted by {@link approximatePlan}.
 */

/** STUB: the command the probe runs for the plan, and the flag it passes. */
export const GATE_PLAN_COMMAND = "child-gates-plan"
export const GATE_PLAN_ARGS = "--json"

/** One package the gates need, with its npm version or git commit. */
export type PlanPackage = { source: string; version: string; filteredOff?: boolean }
/** One extension file the gates load, by package and relative path, with its sha256. */
export type PlanExtension = { source: string; path: string; sha256: string }

export type GatePlan = {
  /** Where the plan came from: the safety plugin's output, or the probe's approximation. */
  origin: "child-gates-plan" | "approximation"
  packages: PlanPackage[]
  extensions: PlanExtension[]
  /** Whether the user settings carry the `child-gates` key. */
  settingsKey: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

/**
 * The v2 plan `child-gates-plan --json` emits: `{ version: 2, childGates, packages: [{ name, version | commit,
 * extensions: [{ id, sha256 }] }], ... }`. A package is its `name`, an extension file its `id`.
 */
function parseV2(data: Record<string, unknown>): GatePlan | undefined {
  if (!Array.isArray(data.packages) || typeof data.childGates !== "boolean") return undefined
  const packages: PlanPackage[] = []
  const extensions: PlanExtension[] = []
  for (const entry of data.packages) {
    if (!isRecord(entry) || !Array.isArray(entry.extensions)) return undefined
    const source = text(entry.name)
    const version = text(entry.version) ?? text(entry.commit)
    if (source === undefined || version === undefined) return undefined
    packages.push(typeof entry.filteredOff === "boolean" ? { source, version, filteredOff: entry.filteredOff } : { source, version })
    for (const file of entry.extensions) {
      if (!isRecord(file)) return undefined
      const path = text(file.id)
      const sha256 = text(file.sha256)
      if (path === undefined || sha256 === undefined) return undefined
      extensions.push({ source, path, sha256 })
    }
  }
  return { origin: "child-gates-plan", packages, extensions, settingsKey: data.childGates }
}

/**
 * Adapter for the older stub shape: reads the assumed `child-gates-plan --json` shape
 * `{ packages: [{ source, version | commit }], extensions: [{ source, path, sha256 }], settingsKey }`
 * (`settings: { childGates }` is accepted for `settingsKey`). Undefined for anything else, so a plan
 * that does not parse is never read as an empty one.
 */
export function parseGatePlan(json: string): GatePlan | undefined {
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    return undefined
  }
  if (isRecord(data) && data.version === 2) return parseV2(data)
  if (!isRecord(data) || !Array.isArray(data.packages) || !Array.isArray(data.extensions)) return undefined
  const packages: PlanPackage[] = []
  for (const entry of data.packages) {
    if (!isRecord(entry)) return undefined
    const source = text(entry.source)
    const version = text(entry.version) ?? text(entry.commit)
    if (source === undefined || version === undefined) return undefined
    packages.push({ source, version })
  }
  const extensions: PlanExtension[] = []
  for (const entry of data.extensions) {
    if (!isRecord(entry)) return undefined
    const source = text(entry.source)
    const path = text(entry.path)
    const sha256 = text(entry.sha256)
    if (source === undefined || path === undefined || sha256 === undefined) return undefined
    extensions.push({ source, path, sha256 })
  }
  const settingsKey =
    typeof data.settingsKey === "boolean"
      ? data.settingsKey
      : isRecord(data.settings) && typeof data.settings.childGates === "boolean"
        ? data.settings.childGates
        : undefined
  if (settingsKey === undefined) return undefined
  return { origin: "child-gates-plan", packages, extensions, settingsKey }
}

/** The probe's stand-in plan: the packages that ship a child-gates file, those files and the settings key. */
export function approximatePlan(
  packages: ReadonlyMap<string, string>,
  extensions: ReadonlyMap<string, string>,
  settingsKey: boolean,
): GatePlan {
  const files: PlanExtension[] = [...extensions].map(([key, sha256]) => {
    const [source = "", path = ""] = key.split("\t")
    return { source, path, sha256 }
  })
  const sources = new Set(files.map((file) => file.source))
  const planned: PlanPackage[] = [...packages]
    .map(([key, version]) => ({ source: key.split(" ").slice(1).join(" ") || key, version }))
    .filter((entry) => sources.has(entry.source))
  return { origin: "approximation", packages: planned, extensions: files, settingsKey }
}

export type PlanDifference = { kind: "package" | "extension" | "settings"; name: string; field: string; home: string; machine: string }

/**
 * What the machine's plan lacks against home's: every home package at the same version or commit,
 * every home extension file with the same sha256, and the settings key when home has it. Extra
 * entries on the machine are allowed. The differences name the package and field, never a path
 * outside the package or a value from settings.
 */
export function diffPlans(home: GatePlan, machine: GatePlan): PlanDifference[] {
  const out: PlanDifference[] = []
  const versions = new Map(machine.packages.map((entry) => [entry.source, entry.version]))
  const filters = new Map(machine.packages.map((entry) => [entry.source, entry.filteredOff]))
  for (const entry of home.packages) {
    const there = versions.get(entry.source)
    if (there === undefined) out.push({ kind: "package", name: entry.source, field: "installed", home: "yes", machine: "no" })
    else if (there !== entry.version) out.push({ kind: "package", name: entry.source, field: "version", home: entry.version, machine: there })
    else {
      const filtered = filters.get(entry.source)
      if (entry.filteredOff !== undefined && filtered !== entry.filteredOff)
        out.push({ kind: "package", name: entry.source, field: "filteredOff", home: String(entry.filteredOff), machine: String(filtered ?? "unknown") })
    }
  }
  const hashes = new Map(machine.extensions.map((entry) => [`${entry.source}\t${entry.path}`, entry.sha256]))
  for (const entry of home.extensions) {
    const there = hashes.get(`${entry.source}\t${entry.path}`)
    const name = `${entry.source} ${entry.path}`
    if (there === undefined) out.push({ kind: "extension", name, field: "installed", home: "yes", machine: "no" })
    else if (there !== entry.sha256) out.push({ kind: "extension", name, field: "sha256", home: entry.sha256, machine: there })
  }
  if (home.settingsKey && !machine.settingsKey)
    out.push({ kind: "settings", name: "child-gates", field: "settings key", home: "yes", machine: "no" })
  return out
}

/** -1, 0 or 1 for two dotted numeric versions (a leading `v` and any `-suffix` ignored); undefined when either is not one. */
export function compareVersions(a: string, b: string): number | undefined {
  const parse = (value: string) => {
    const core = value.trim().replace(/^v/, "").split(/[-+ ]/)[0] ?? ""
    if (!/^\d+(\.\d+)*$/.test(core)) return undefined
    return core.split(".").map(Number)
  }
  const left = parse(a)
  const right = parse(b)
  if (left === undefined || right === undefined) return undefined
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0)
    if (delta !== 0) return delta < 0 ? -1 : 1
  }
  return 0
}

/** Whether home holds an older version than the machine: home must update, not the machine. */
export function homeBehind(difference: PlanDifference): boolean {
  return difference.field === "version" && compareVersions(difference.home, difference.machine) === -1
}

export const HOME_UPDATE_HINT = "home is behind: run `pi update --extensions` and `/reload` at home"

export function describeDifference(difference: PlanDifference): string {
  const short = (value: string) => (/^[0-9a-f]{40,64}$/.test(value) ? value.slice(0, 12) : value)
  if (difference.field === "installed") return `${difference.name}: missing on the machine`
  if (difference.field === "settings key") return "settings: the child-gates key is missing on the machine"
  const base = `${difference.name}: ${difference.field} home ${short(difference.home)}, machine ${short(difference.machine)}`
  return homeBehind(difference) ? `${base} (${HOME_UPDATE_HINT})` : base
}
