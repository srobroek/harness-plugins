/**
 * The doctor: probe home and a machine with the same read-only script, compare them, and with `fix`
 * bring the machine's pi packages (and pi itself when it is older) up to date, probe again and report
 * what changed. Home is never updated by a tool; when home is the side that is behind, the report says
 * so. The report is advice: nothing launches or refuses a launch on `ok`, and the environment checks (Dolt,
 * gitlab.aws.dev, sccache, server mode) only ever pass, warn or skip. Capacity (cores against load, free disk and lanes already placed) uses built-in defaults that
 * only arguments override.
 */

import { checkPath, PROBE_SCRIPT, PROBE_TIMEOUT_MS, parseLines, type Updater, updateMachine, value } from "./commands.ts"
import {
  approximatePlan,
  compareVersions,
  describeDifference,
  diffPlans,
  type GatePlan,
  HOME_UPDATE_HINT,
  homeBehind,
  parseGatePlan,
} from "./plan.ts"
import { cwdSuggestion, type Placement } from "./settings.ts"
import { lastLine, type RunResult, type Transport } from "./transport.ts"

export const DEFAULT_MIN_FREE_GIB = 5
export const DEFAULT_MAX_LOAD_PER_CPU = 0.8
/** The load one placed lane is counted as, in CPUs. */
export const DEFAULT_CPUS_PER_LANE = 2

/** The default limits, in the words the doctor tool's description uses. */
export const PROBE_DEFAULTS_DOC = "Defaults: 5 GiB free disk, 0.8 load per CPU, 2 CPUs per placed lane."

export type Clone = { head: string; branch: string; defaultBranch: string; upstream: string; dirty?: number }

/** What the probe script reports about one machine. */
export type Probe = {
  /** The host's name and machine id (`/etc/machine-id`, or the platform UUID); empty when unknown. */
  hostName: string
  machineId: string
  pi: string
  /** `<scope> <source>` to version or commit. */
  packages: Map<string, string>
  /** Whether `pi list` failed on the machine, so `packages` says nothing. */
  piListFailed: boolean
  /** `<source>\t<relative path>` of each child-gates extension file to its sha256. */
  extensions: Map<string, string>
  childGatesSettings: boolean
  /** The gate plan from a `child-gates-plan` command, when the machine has one; only a valid plan can pass, and the check is advisory. */
  gatePlan: GatePlanState
  /** The probe's own approximation of the plan, for diagnostics only; it never satisfies the gate. */
  approximation: GatePlan
  diskKb?: number
  load?: number
  cpus?: number
  /** `uname -m` as reported, e.g. `x86_64` or `arm64`. */
  arch?: string
  clone?: Clone | "absent"
  /** The advisory environment facts the probe reported. */
  env?: EnvFacts
}

/** What the probe found about the machine's environment; none of it can fail a doctor run. */
export type EnvFacts = {
  /** `BEADS_DOLT_SERVER_MODE` as set on the machine; empty when unset. */
  serverMode?: string
  dolt?: { state: string; target: string }
  /** `ok`, `failed`, `unavailable` (no ssh) or `unbounded` (no `timeout`, so not run). */
  gitlab?: string
  sccache?: boolean
}

function number(text: string | undefined): number | undefined {
  if (text === undefined || text.trim() === "") return undefined
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Unavailable (no command), invalid (it failed, or its output is not a plan) and valid are distinct. */
export type GatePlanState = { state: "valid"; plan: GatePlan } | { state: "unavailable" } | { state: "invalid"; detail: string }

/** The exact bytes of `gate_plan_hex` as strict UTF-8 text; undefined for bad hex or bad UTF-8. */
export function decodePlanHex(hex: string | undefined): string | undefined {
  if (hex === undefined || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(hex, "hex"))
  } catch {
    return undefined
  }
}

export function readGatePlanState(state: string | undefined, hex: string | undefined): GatePlanState {
  if (state === "unavailable") return { state: "unavailable" }
  if (state === "failed") return { state: "invalid", detail: "child-gates-plan exited nonzero" }
  if (state !== "reported") return { state: "invalid", detail: "the probe reported no gate-plan state" }
  const json = decodePlanHex(hex)
  const plan = json === undefined ? undefined : parseGatePlan(json)
  return plan === undefined ? { state: "invalid", detail: "child-gates-plan output is not a gate plan" } : { state: "valid", plan }
}

/** Parses the probe script's lines; undefined when the output is not a complete probe (no `probe_done` line). */
export function parseProbe(stdout: string): Probe | undefined {
  const lines = parseLines(stdout)
  if (value(lines, "probe") !== "1" || value(lines, "probe_done") !== "1") return undefined
  const packages = new Map<string, string>()
  const extensions = new Map<string, string>()
  for (const line of lines) {
    const [a = "", b = "", c = ""] = line.values
    if (line.key === "pkg") packages.set(`${a} ${b}`.trim(), c)
    if (line.key === "ext") extensions.set(`${a}\t${b}`, c)
  }
  const cloneState = value(lines, "clone")
  const clone: Probe["clone"] =
    cloneState === "absent"
      ? "absent"
      : cloneState === "present"
        ? {
            head: value(lines, "clone_head") ?? "",
            branch: value(lines, "clone_branch") ?? "",
            defaultBranch: value(lines, "clone_default") ?? "",
            upstream: value(lines, "clone_upstream") ?? "",
            dirty: number(value(lines, "clone_dirty")),
          }
        : undefined
  const childGatesSettings = value(lines, "child_gates_settings") === "yes"
  return {
    hostName: value(lines, "host_name") ?? "",
    machineId: value(lines, "machine_id") ?? "",
    pi: value(lines, "pi") ?? "",
    packages,
    piListFailed: value(lines, "pi_list") === "failed",
    extensions,
    childGatesSettings,
    gatePlan: readGatePlanState(value(lines, "gate_plan_state"), value(lines, "gate_plan_hex")),
    approximation: approximatePlan(packages, extensions, childGatesSettings),
    diskKb: number(value(lines, "disk_kb")),
    load: number(value(lines, "load")),
    cpus: number(value(lines, "cpus")),
    arch: value(lines, "arch") || undefined,
    clone,
    env: readEnv(lines),
  }
}

function readEnv(lines: ReturnType<typeof parseLines>): EnvFacts {
  const dolt = lines.find((line) => line.key === "dolt_server")
  const sccache = value(lines, "sccache")
  return {
    serverMode: value(lines, "beads_server_mode"),
    ...(dolt === undefined ? {} : { dolt: { state: dolt.values[0] ?? "", target: dolt.values[1] ?? "" } }),
    gitlab: value(lines, "gitlab_push"),
    ...(sccache === undefined ? {} : { sccache: sccache === "yes" }),
  }
}

/** `warn` is reported and never fails the doctor. */
export type CheckStatus = "pass" | "fail" | "warn" | "skip"
export type Check = { name: string; status: CheckStatus; detail: string }

export type Limits = { minFreeGiB?: number; maxLoadPerCpu?: number; cpusPerLane?: number }

export type DoctorOptions = Limits & {
  path?: string
  /** Lanes already placed on this machine, counted against its load. */
  lanes?: number
}

function check(name: string, status: CheckStatus, detail: string): Check {
  return { name, status, detail }
}

const short = (sha: string) => (sha === "" ? "(none)" : /^[0-9a-f]{40,64}$/.test(sha) ? sha.slice(0, 12) : sha)

export function piCheck(home: Probe, remote: Probe): Check {
  if (remote.pi === "") return check("pi", "fail", "pi is not on the machine's PATH")
  if (home.pi === "") return check("pi", "fail", "pi is not on the home PATH")
  if (home.pi === remote.pi) return check("pi", "pass", `pi ${remote.pi}`)
  const behind = compareVersions(home.pi, remote.pi) === -1
  return check(
    "pi",
    "fail",
    `pi: home ${home.pi}, machine ${remote.pi}${behind ? "; home is behind: run `pi update --self` and `/reload` at home" : ""}`,
  )
}

/** The fix's own update reaches user packages only; project packages need a trusted `pi update` in the clone. */
export const PROJECT_DRIFT_HINT =
  "project packages are not updated by fix (it runs pi update --extensions --no-approve from $HOME); trust the clone, then run `pi update --extensions` in it"

/**
 * Packages the child-gates plugin ignores because they were deleted or retired; a copy home still lists is never
 * compared. Keep in step with RETIRED_PACKAGES in plugins/child-gates/pi-src/child-gates/registration.ts (plugins
 * do not import each other).
 */
const RETIRED_PACKAGES: readonly string[] = ["@srobroek/pi-safety"]

/** Whether a probe key (`<scope> <source>`, the source `npm:<name>` with an optional `@version`) names a retired package. */
function isRetired(key: string): boolean {
  const source = key.slice(key.indexOf(" ") + 1)
  return RETIRED_PACKAGES.some((name) => source === `npm:${name}` || source.startsWith(`npm:${name}@`))
}

/** The comparable packages home lists: every one but the retired. */
function comparable(home: Probe): [string, string][] {
  return [...home.packages].filter(([name]) => !isRetired(name))
}

/** The packages home lists that are missing or at another version on the machine. */
export function packageDrift(home: Probe, remote: Probe): { name: string; project: boolean }[] {
  // A failed listing is an unknown inventory, not an empty one: there is nothing to compare.
  if (home.piListFailed || remote.piListFailed) return []
  return comparable(home)
    .filter(([name, version]) => remote.packages.get(name) !== version)
    .map(([name]) => ({ name, project: name.startsWith("project ") }))
}

export function packagesCheck(home: Probe, remote: Probe): Check {
  if (home.piListFailed) return check("packages", "warn", "pi list failed at home; package parity was not checked")
  if (remote.piListFailed) return check("packages", "warn", "pi list failed on the machine; package parity was not checked")
  if (home.packages.size === 0) return check("packages", "skip", "home lists no pi packages")
  const retired = [...home.packages.keys()].filter(isRetired)
  const advisory = retired.length === 0 ? "" : `; advisory: ${retired.join(", ")} is retired and not compared (remove it from home's pi settings)`
  const listed = comparable(home)
  const problems: string[] = []
  let behind = false
  for (const [name, version] of listed) {
    const there = remote.packages.get(name)
    if (there === undefined) problems.push(`${name}: missing`)
    else if (there !== version) {
      problems.push(`${name}: home ${short(version)}, machine ${short(there)}`)
      if (compareVersions(version, there) === -1) behind = true
    }
  }
  if (problems.length === 0) {
    return retired.length === 0
      ? check("packages", "pass", `${listed.length} packages match`)
      : check("packages", "warn", `${listed.length} packages match${advisory}`)
  }
  const project = packageDrift(home, remote).some((entry) => entry.project) ? `; ${PROJECT_DRIFT_HINT}` : ""
  return check("packages", "fail", `${problems.join("; ")}${behind ? `; ${HOME_UPDATE_HINT}` : ""}${project}${advisory}`)
}

/** The valid plans of both sides, or undefined when either side has none. */
function validPlans(home: Probe, remote: Probe): { home: GatePlan; remote: GatePlan } | undefined {
  return home.gatePlan.state === "valid" && remote.gatePlan.state === "valid"
    ? { home: home.gatePlan.plan, remote: remote.gatePlan.plan }
    : undefined
}

function planProblem(side: "home" | "machine", state: GatePlanState): string | undefined {
  if (state.state === "valid") return undefined
  return state.state === "unavailable" ? `${side}: child-gates-plan is not on the PATH` : `${side}: ${state.detail}`
}

/**
 * The gate-plan comparison: what the machine's child-gates plan lacks against home's. It is advisory
 * and never fails: drift, or an unavailable or invalid plan on either side, is a `warn` (the
 * approximation is added as a diagnostic), and no plan command on both sides is a `skip`.
 */
export function childGatesCheck(home: Probe, remote: Probe): Check {
  const plans = validPlans(home, remote)
  if (plans === undefined) {
    if (home.gatePlan.state === "unavailable" && remote.gatePlan.state === "unavailable")
      return check("child-gates", "skip", "no child-gates-plan command on either side; gate drift is advisory only")
    const problems = [planProblem("home", home.gatePlan), planProblem("machine", remote.gatePlan)].filter(
      (entry): entry is string => entry !== undefined,
    )
    const approximated = diffPlans(home.approximation, remote.approximation)
    const note =
      approximated.length === 0
        ? "approximation (diagnostic only): no differences"
        : `approximation (diagnostic only): ${approximated.map(describeDifference).join("; ")}`
    return check("child-gates", "warn", `the gate plan cannot be verified: ${problems.join("; ")}; ${note}`)
  }
  const differences = diffPlans(plans.home, plans.remote)
  if (differences.length === 0)
    return check("child-gates", "pass", `plan: ${plans.home.packages.length} packages, ${plans.home.extensions.length} files match`)
  return check("child-gates", "warn", `plan: ${differences.map(describeDifference).join("; ")}`)
}

/** The differences between two valid plans; none when either side has no valid plan. */
function planDifferences(home: Probe, remote: Probe) {
  const plans = validPlans(home, remote)
  return plans === undefined ? [] : diffPlans(plans.home, plans.remote)
}

/** Whether the gate differences are only ones home must fix: nothing a machine update can repair. */
export function onlyHomeBehind(home: Probe, remote: Probe): boolean {
  const differences = planDifferences(home, remote)
  return differences.length > 0 && differences.every(homeBehind)
}

export function cloneCheck(remote: Probe, path: string | undefined): Check {
  if (path === undefined) return check("clone", "skip", "no path given")
  if (remote.clone === undefined || remote.clone === "absent") return check("clone", "fail", "no clone at the path; run remote_workers_provision")
  const clone = remote.clone
  if (clone.upstream === "") return check("clone", "fail", "cannot read origin HEAD from the machine")
  const problems: string[] = []
  if (clone.dirty === undefined) problems.push("git status failed, so the clone may be dirty")
  else if (clone.dirty > 0) problems.push(`${clone.dirty} changed paths`)
  if (clone.defaultBranch === "") problems.push("cannot read origin's default branch")
  else if (clone.branch !== clone.defaultBranch) problems.push(`on ${clone.branch || "a detached HEAD"}, not ${clone.defaultBranch}`)
  if (clone.head !== clone.upstream) problems.push(`HEAD ${short(clone.head)}, origin HEAD ${short(clone.upstream)}`)
  return problems.length === 0
    ? check("clone", "pass", `at origin HEAD ${short(clone.head)}`)
    : check("clone", "fail", `${problems.join("; ")}; run remote_workers_provision`)
}

export function diskCheck(remote: Probe, minFreeGiB = DEFAULT_MIN_FREE_GIB): Check {
  if (remote.diskKb === undefined) return check("disk", "fail", "cannot read free disk space")
  const free = remote.diskKb / 1024 / 1024
  const text = `${free.toFixed(1)} GiB free`
  return free >= minFreeGiB ? check("disk", "pass", text) : check("disk", "fail", `${text}, below ${minFreeGiB} GiB`)
}

/** The 1-minute load per CPU with the placed lanes added, or undefined when the probe has no load or CPUs. */
export function loadPerCpu(remote: Probe, lanes = 0, cpusPerLane = DEFAULT_CPUS_PER_LANE): number | undefined {
  if (remote.load === undefined || remote.cpus === undefined || remote.cpus <= 0) return undefined
  return (remote.load + lanes * cpusPerLane) / remote.cpus
}

export function loadCheck(remote: Probe, limits: Limits = {}, lanes = 0): Check {
  const max = limits.maxLoadPerCpu ?? DEFAULT_MAX_LOAD_PER_CPU
  const perCpu = loadPerCpu(remote, lanes, limits.cpusPerLane)
  if (perCpu === undefined) return check("load", "fail", "cannot read the load average or CPU count")
  const placed = lanes > 0 ? ` plus ${lanes} placed lanes` : ""
  const text = `load ${remote.load}${placed} on ${remote.cpus} CPUs (${perCpu.toFixed(2)} per CPU)`
  return perCpu <= max ? check("load", "pass", text) : check("load", "fail", `${text}, above ${max}`)
}

/** What doctor knows about the hc machine, the Herdr saved machines pi-subagents places on, and pi-subagents' `subagents.machines` settings. */
export type MachineFacts = {
  /** The machine's name and id in hc. */
  label: string
  id?: string
  /** Every Herdr saved label and id; absent when `herdr machine list` could not be read (see `herdrError`). */
  saved?: readonly string[]
  herdrError?: string
  /** The placement lookup for this machine: its cwd, every `subagents.machines` key, or the read error. */
  placement: Placement
}

/** Flags a machine without a `subagents.machines` cwd, and entries whose label Herdr has not saved. */
export function machineSettingsCheck(facts: MachineFacts): Check {
  const notes: string[] = facts.placement.error === undefined ? [] : [facts.placement.error]
  const own = facts.placement.cwd
  if (own === undefined && facts.placement.error === undefined)
    notes.push(
      `no subagents.machines.${facts.label}.cwd; remote-workers never writes settings: add ${JSON.stringify(cwdSuggestion(facts.label, "<clone path>"))} to pi's user or project settings`,
    )
  if (facts.saved === undefined) notes.push(`cannot check pi-subagents placement: ${facts.herdrError ?? "no Herdr catalog"}`)
  else {
    const saved = new Set(facts.saved)
    if (!saved.has(facts.label) && (facts.id === undefined || !saved.has(facts.id)))
      notes.push(`${facts.label} is an hc machine but not a Herdr saved machine, so pi-subagents cannot place leaves there (herdr machine list)`)
    const orphans = facts.placement.keys.filter((label) => label !== "local" && !saved.has(label))
    if (orphans.length > 0) notes.push(`subagents.machines entries for labels Herdr has not saved: ${orphans.join(", ")}`)
  }
  return notes.length === 0
    ? check("machine-settings", "pass", `subagents.machines.${facts.label}.cwd is ${own}`)
    : check("machine-settings", "warn", notes.join("; "))
}

const SKIP_NOT_REPORTED = "the probe did not report it"

/**
 * The advisory environment checks. They only ever `pass`, `warn` or `skip`: a problem is reported for the
 * user and never fails the doctor or blocks a launch.
 */
export function doltCheck(remote: Probe): Check {
  const dolt = remote.env?.dolt
  if (dolt === undefined) return check("dolt", "skip", SKIP_NOT_REPORTED)
  if (dolt.state === "reachable") return check("dolt", "pass", `the Dolt server at ${dolt.target} accepts connections`)
  if (dolt.state === "unreachable") return check("dolt", "warn", `the Dolt server at ${dolt.target} did not accept a connection`)
  if (dolt.state === "unchecked") return check("dolt", "skip", `nc is not on the machine's PATH; ${dolt.target} was not tried`)
  if (dolt.state === "unbounded") return check("dolt", "skip", `timeout is not on the machine's PATH, so ${dolt.target} was not tried`)
  return check("dolt", "skip", "the repository's beads do not run in server mode")
}

export function gitlabCheck(remote: Probe): Check {
  const state = remote.env?.gitlab
  if (state === "ok") return check("gitlab", "pass", "ssh to gitlab.aws.dev answers")
  if (state === "failed") return check("gitlab", "warn", "ssh -T git@gitlab.aws.dev failed: pushes to gitlab.aws.dev will not work from the machine")
  if (state === "unavailable") return check("gitlab", "skip", "ssh is not on the machine's PATH")
  if (state === "unbounded") return check("gitlab", "skip", "timeout is not on the machine's PATH, so the ssh check was not run")
  return check("gitlab", "skip", SKIP_NOT_REPORTED)
}

export function sccacheCheck(remote: Probe): Check {
  const found = remote.env?.sccache
  if (found === undefined) return check("sccache", "skip", SKIP_NOT_REPORTED)
  return found ? check("sccache", "pass", "sccache is on the machine's PATH") : check("sccache", "warn", "sccache is not on the machine's PATH; Rust builds are uncached")
}

export function serverModeCheck(remote: Probe): Check {
  const mode = remote.env?.serverMode
  if (mode === undefined) return check("beads-server-mode", "skip", SKIP_NOT_REPORTED)
  return mode === ""
    ? check("beads-server-mode", "skip", "BEADS_DOLT_SERVER_MODE is not set on the machine")
    : check("beads-server-mode", "pass", `BEADS_DOLT_SERVER_MODE=${mode}`)
}

/** The advisory checks of one machine. */
export function envChecks(remote: Probe): Check[] {
  return [serverModeCheck(remote), doltCheck(remote), gitlabCheck(remote), sccacheCheck(remote)]
}

/** The checks that compare home with the machine. */
export function gateChecks(home: Probe, remote: Probe): Check[] {
  return [piCheck(home, remote), packagesCheck(home, remote), childGatesCheck(home, remote)]
}

/** Every check of one doctor run, from the two probes. */
export function compareProbes(home: Probe, remote: Probe, options: DoctorOptions = {}): Check[] {
  return [
    check("reach", "pass", "the machine ran the probe"),
    ...gateChecks(home, remote),
    cloneCheck(remote, options.path),
    diskCheck(remote, options.minFreeGiB),
    loadCheck(remote, options, options.lanes),
    ...envChecks(remote),
  ]
}

export type Change = { name: string; before: string; after: string }

export type FixReport = {
  updated: string[]
  /** The gate checks whose status or detail changed with the update. */
  changed: Change[]
  error?: string
  /** The update's terminal could not be confirmed removed on the machine; the update's result stands. */
  cleanupWarning?: string
  /** Set when the machine still differs after the update. */
  stillBehind?: boolean
  /** Project-scope packages that differ: fix does not update them (see {@link PROJECT_DRIFT_HINT}). */
  projectDrift?: string[]
  /** Set when home is the side behind: the user updates home, no tool does. */
  homeBehind?: string
}

export type DoctorReport = { ok: boolean; machine: string; path?: string; checks: Check[]; fix?: FixReport }

const COMPARED = ["pi", "packages", "child-gates"] as const
const REMOTE_ONLY = ["clone", "disk", "load", "beads-server-mode", "dolt", "gitlab", "sccache"] as const

function report(machine: string, path: string | undefined, checks: Check[], fix?: FixReport): DoctorReport {
  return {
    // A fix that ran and failed is never success, even when every remaining check only warns.
    ok: checks.every((entry) => entry.status !== "fail") && fix?.error === undefined,
    machine,
    ...(path === undefined ? {} : { path }),
    checks,
    ...(fix === undefined ? {} : { fix }),
  }
}

function probeError(result: RunResult): string {
  if (result.error !== undefined) return result.error
  if (result.code !== 0) return `exit ${result.code}${lastLine(result.stderr) ? `: ${lastLine(result.stderr)}` : ""}`
  return "the output has no completion marker"
}

/**
 * A probe run's result, only when the run ended with exit 0 and the probe's completion marker; anything
 * else (a timeout, an ssh failure, a nonzero exit, cut-off output) means the machine is unavailable.
 */
export function readProbe(result: RunResult): { probe: Probe } | { error: string } {
  if (result.error === undefined && result.code === 0) {
    const probe = parseProbe(result.stdout)
    if (probe !== undefined) return { probe }
  }
  return { error: probeError(result) }
}

const failed = (checks: readonly Check[]) => checks.some((entry) => entry.status === "fail")

/**
 * Why the machine must not be updated as a remote: either identity is unknown, or it is the home host
 * (a saved alias of this machine). Undefined when both are known and distinct.
 */
export function sameHostProblem(home: Probe, remote: Probe): string | undefined {
  if (home.machineId === "" || home.hostName === "") return "identity.unknown: cannot read the home machine's host name and machine id"
  if (remote.machineId === "" || remote.hostName === "") return "identity.unknown: cannot read the machine's host name and machine id"
  if (home.machineId === remote.machineId || home.hostName === remote.hostName)
    return `identity.home: the machine is the home host (${remote.hostName}); remote-workers never updates home`
  return undefined
}

/** Whether both machines have valid gate plans and the plans differ: independent evidence of gate drift. */
function validPlansDiffer(home: Probe, remote: Probe): boolean {
  const plans = validPlans(home, remote)
  return plans !== undefined && diffPlans(plans.home, plans.remote).length > 0
}

/**
 * Why the update does not run, as the fix report: the gates match, only home is behind, only project
 * packages differ, or the machine is the home host or of unknown identity. Undefined when it runs.
 */
export function skipUpdate(home: Probe, before: Probe, beforeChecks: readonly Check[]): FixReport | undefined {
  // A failed `pi list` only warns now. Before, it failed and so let differing valid plans reach the updater;
  // keep that one path (gate drift alone, with a good listing, stays advisory).
  const listFailedEarly = home.piListFailed || before.piListFailed
  if (!failed(beforeChecks) && !(listFailedEarly && validPlansDiffer(home, before))) return { updated: [], changed: [] }
  const homeHint = homeHintFor(home, before)
  if (homeHint !== undefined && onlyHomeBehind(home, before) && compareVersions(before.pi, home.pi) !== -1)
    return { updated: [], changed: [], homeBehind: homeHint }
  const drift = packageDrift(home, before)
  const listFailed = home.piListFailed || before.piListFailed
  // A failed `pi list` makes the inventory unknown, not empty: the packages check stays failed and visible, and
  // the updater runs only on independent evidence (differing valid plans, or a remote pi older than home's).
  if (listFailed && !validPlansDiffer(home, before) && !(before.pi !== "" && compareVersions(before.pi, home.pi) === -1))
    return { updated: [], changed: [] }
  const otherFailures = beforeChecks.some((entry) => entry.name !== "packages" && entry.status === "fail")
  if (drift.length > 0 && drift.every((entry) => entry.project) && !otherFailures)
    return { updated: [], changed: [], projectDrift: drift.map((entry) => entry.name), stillBehind: true }
  const identity = sameHostProblem(home, before)
  return identity === undefined ? undefined : { updated: [], changed: [], error: identity }
}

/**
 * The gate update: `pi update --extensions` on the machine, plus `pi update --self` when its pi is
 * older than home's, then a second probe and comparison. Skipped when the gates already match, and
 * when only home is behind, since no machine update can fix that. Refused when the machine's identity
 * is unknown or equals home's.
 */
export async function syncGates(
  remote: Transport,
  home: Probe,
  before: Probe,
  path: string | undefined,
  signal?: AbortSignal,
  update: Updater = updateMachine,
): Promise<{ probe: Probe; fix: FixReport }> {
  const beforeChecks = gateChecks(home, before)
  const skipped = skipUpdate(home, before, beforeChecks)
  if (skipped !== undefined) return { probe: before, fix: skipped }
  const self = compareVersions(before.pi, home.pi) === -1
  const updated = await update(
    remote,
    {
      self,
      expected: { hostName: before.hostName, machineId: before.machineId },
      home: { hostName: home.hostName, machineId: home.machineId },
    },
    signal,
  )
  const cleanupWarning = updated.cleanupWarning === undefined ? {} : { cleanupWarning: updated.cleanupWarning }
  if (!updated.ok) return { probe: before, fix: { updated: [], changed: [], error: updated.error, ...cleanupWarning } }
  const again = await remote.run(PROBE_SCRIPT, [path ?? ""], { timeoutMs: PROBE_TIMEOUT_MS, signal })
  const read = readProbe(again)
  if ("error" in read)
    return { probe: before, fix: { updated: updated.updated, changed: [], error: `the probe after the update did not run: ${read.error}`, ...cleanupWarning } }
  const after = read.probe
  const afterChecks = gateChecks(home, after)
  const changed: Change[] = []
  for (const [index, entry] of afterChecks.entries()) {
    const previous = beforeChecks[index]
    if (previous !== undefined && (previous.status !== entry.status || previous.detail !== entry.detail))
      changed.push({ name: entry.name, before: `${previous.status}: ${previous.detail}`, after: `${entry.status}: ${entry.detail}` })
  }
  const hint = homeHintFor(home, after)
  const projectDrift = packageDrift(home, after)
    .filter((entry) => entry.project)
    .map((entry) => entry.name)
  return {
    probe: after,
    fix: {
      updated: updated.updated,
      changed,
      ...cleanupWarning,
      ...(failed(afterChecks) ? { stillBehind: true } : {}),
      ...(hint === undefined ? {} : { homeBehind: hint }),
      ...(projectDrift.length === 0 ? {} : { projectDrift }),
    },
  }
}

/** The instruction for the user when home holds older pi or packages than the machine. */
export function homeHintFor(home: Probe, remote: Probe): string | undefined {
  const piBehind = home.pi !== "" && remote.pi !== "" && compareVersions(home.pi, remote.pi) === -1
  const packagesBehind = comparable(home).some(([name, version]) => {
    const there = remote.packages.get(name)
    return there !== undefined && compareVersions(version, there) === -1
  })
  const planBehind = planDifferences(home, remote).some(homeBehind)
  if (!piBehind && !packagesBehind && !planBehind) return undefined
  return piBehind
    ? "home is behind: run `pi update --self`, `pi update --extensions` and `/reload` at home"
    : HOME_UPDATE_HINT
}

export type GateStep = { ok: boolean; checks: Check[]; fix?: FixReport; error?: string }

/** The last step of a provision: probe both sides, update the machine when the gates differ, compare again. */
export async function gateStep(
  remote: Transport,
  home: Transport,
  path: string,
  signal?: AbortSignal,
  update?: Updater,
): Promise<GateStep> {
  const run = { timeoutMs: PROBE_TIMEOUT_MS, signal }
  const [there, here] = await Promise.all([remote.run(PROBE_SCRIPT, [path], run), home.run(PROBE_SCRIPT, [""], run)])
  const remoteRead = readProbe(there)
  const homeRead = readProbe(here)
  if ("error" in remoteRead) return { ok: false, checks: [], error: `the machine probe did not run: ${remoteRead.error}` }
  if ("error" in homeRead) return { ok: false, checks: [], error: `the home probe did not run: ${homeRead.error}` }
  const remoteProbe = remoteRead.probe
  const homeProbe = homeRead.probe
  const synced = await syncGates(remote, homeProbe, remoteProbe, path, signal, update)
  const checks = gateChecks(homeProbe, synced.probe)
  return { ok: !failed(checks) && synced.fix?.error === undefined, checks, fix: synced.fix }
}

export type DoctorDeps = {
  /** Herdr catalog and settings facts; without them the machine-settings check is skipped. */
  facts?: MachineFacts
  update?: Updater
  signal?: AbortSignal
}

/** Probes home and the machine, then compares them; with `fix`, updates the machine first. */
export async function doctor(
  options: DoctorOptions & { machine: string; fix?: boolean },
  remote: Transport | string,
  home: Transport,
  deps: DoctorDeps = {},
): Promise<DoctorReport> {
  const path = options.path
  const problem = path === undefined ? undefined : checkPath(path, "path")
  const machine = typeof remote === "string" ? options.machine : remote.machine
  if (problem !== undefined) return report(machine, path, [check("input", "fail", problem)])
  const settings =
    deps.facts === undefined ? check("machine-settings", "skip", "no machine facts") : machineSettingsCheck(deps.facts)
  const unreached = (reason: string) =>
    report(machine, path, [
      check("reach", "fail", reason),
      ...[...COMPARED, ...REMOTE_ONLY].map((name) => check(name, "skip", "the machine was not reached")),
      settings,
    ])
  if (typeof remote === "string") return unreached(remote)
  const run = { timeoutMs: PROBE_TIMEOUT_MS, signal: deps.signal }
  const [there, here] = await Promise.all([remote.run(PROBE_SCRIPT, [path ?? ""], run), home.run(PROBE_SCRIPT, [""], run)])
  const remoteRead = readProbe(there)
  if ("error" in remoteRead) return unreached(`the probe did not run: ${remoteRead.error}`)
  let remoteProbe = remoteRead.probe
  const homeRead = readProbe(here)
  const homeProbe = "probe" in homeRead ? homeRead.probe : undefined
  if (homeProbe === undefined) {
    const checks = compareProbes(remoteProbe, remoteProbe, options).map((entry) =>
      (COMPARED as readonly string[]).includes(entry.name)
        ? check(entry.name, entry.name === "child-gates" ? "warn" : "fail", `the home probe did not run: ${probeError(here)}`)
        : entry,
    )
    return report(machine, path, [...checks, settings])
  }
  let fix: FixReport | undefined
  if (options.fix === true) {
    const synced = await syncGates(remote, homeProbe, remoteProbe, path, deps.signal, deps.update)
    remoteProbe = synced.probe
    fix = synced.fix
  }
  return report(machine, path, [...compareProbes(homeProbe, remoteProbe, options), settings], fix)
}
