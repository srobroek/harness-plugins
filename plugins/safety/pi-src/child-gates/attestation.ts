/**
 * Machine attestation: before a child starts on another machine, child-gates asks that machine for its gate plan and
 * compares it with this one. The pieces are pure or take their I/O as arguments, so each is tested alone:
 *
 * - `buildGatePlan` turns a registration plan into what two machines can compare: each registered package with its
 *   version (or its commit, for a git package), the sha256 of each extension file, and the filter the user settings
 *   put on it. It holds no paths.
 * - `diffGatePlans` lists what the remote plan lacks. Each local package must be on the remote at an equal or newer
 *   version within the same major, or at the same commit or one that descends from it. Hashes count only at an equal
 *   version or commit.
 * - `probeRemotePlan` runs a transport with a deadline and fails closed on a timeout, an unreachable machine, a
 *   machine without child-gates or an unreadable answer.
 * - `AttestationCache` keeps a passing attestation per machine for at most ten minutes, and only while the local plan
 *   is the one it was made against.
 *
 * Every refusal names a package and a reason, never a path or a value read from a settings file.
 */

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { PackageFilter } from "./filters.ts"
import type { PackageReader, RegistrationPlan } from "./registration.ts"

export const GATE_PLAN_VERSION = 2

export type GatePlanPackage = {
	name: string
	version?: string
	commit?: string
	extensions: Array<{ id: string; sha256: string }>
	/** The `extensions` filter of the package's entry in the user settings, when it has one. */
	filter?: string[]
	/** Whether that filter drops any of the package's extensions. */
	filteredOff: boolean
}

export type GatePlan = {
	version: typeof GATE_PLAN_VERSION
	/** Set by the plan command that the safety package ships, so a plan always comes from an installed child-gates. */
	childGates: true
	packages: GatePlanPackage[]
	missingPackages: string[]
	brokenPackages: string[]
	/** How many problems keep the gates out of force on that machine; the problems name paths, so only the count travels. */
	problemCount: number
}

/** The sha256 of a file, hex. */
export function fileSha256(file: string): string {
	return createHash("sha256").update(readFileSync(file)).digest("hex")
}

/** The gate plan for `plan`, which `readPackage` built. `hash` reads an extension file's sha256; `filterOf` its settings filter. */
export function buildGatePlan(
	readPackage: PackageReader,
	plan: RegistrationPlan,
	{
		problemCount,
		hash = fileSha256,
		filterOf = () => ({ filteredOff: false }),
	}: { problemCount: number; hash?: (file: string) => string; filterOf?: (name: string, extensions: readonly string[]) => PackageFilter },
): GatePlan {
	const packages = plan.registeredPackages.map((name): GatePlanPackage => {
		const installed = readPackage(name)
		const listed = Array.isArray(installed?.piExtensions) ? installed.piExtensions.filter((entry): entry is string => typeof entry === "string") : []
		const paths = new Set(listed.map((extension) => installed?.resolveExtension(extension)))
		const extensions = plan.extensions.filter((entry) => paths.has(entry.path)).map((entry) => ({ id: entry.id, sha256: hash(entry.path) }))
		const { filter, filteredOff } = filterOf(name, listed)
		return {
			name,
			...(installed?.commit !== undefined ? { commit: installed.commit } : installed?.version !== undefined ? { version: installed.version } : {}),
			extensions,
			...(filter !== undefined ? { filter } : {}),
			filteredOff,
		}
	})
	return {
		version: GATE_PLAN_VERSION,
		childGates: true,
		packages,
		missingPackages: [...plan.missingPackages],
		brokenPackages: [...new Set(plan.brokenPackages.map(({ name }) => name))],
		problemCount,
	}
}

/** A stable digest of a plan, so the cache can tell when the local plan changed. */
export function gatePlanDigest(plan: GatePlan): string {
	return createHash("sha256").update(JSON.stringify(plan)).digest("hex")
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string")
const optionalString = (value: unknown) => value === undefined || typeof value === "string"

/** The plan a machine printed, or undefined when the text is not a gate plan of this version. */
export function parseGatePlan(text: string): GatePlan | undefined {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		return undefined
	}
	if (!isObject(value) || value.version !== GATE_PLAN_VERSION || value.childGates !== true) return undefined
	const { packages, missingPackages, brokenPackages, problemCount } = value
	if (!Array.isArray(packages) || !isStrings(missingPackages) || !isStrings(brokenPackages)) return undefined
	if (typeof problemCount !== "number" || !Number.isInteger(problemCount) || problemCount < 0) return undefined
	const parsed: GatePlanPackage[] = []
	for (const entry of packages) {
		if (!isObject(entry) || typeof entry.name !== "string" || !Array.isArray(entry.extensions) || typeof entry.filteredOff !== "boolean") return undefined
		if (!optionalString(entry.version) || !optionalString(entry.commit) || (entry.filter !== undefined && !isStrings(entry.filter))) return undefined
		const extensions: GatePlanPackage["extensions"] = []
		for (const extension of entry.extensions) {
			if (!isObject(extension) || typeof extension.id !== "string" || typeof extension.sha256 !== "string") return undefined
			extensions.push({ id: extension.id, sha256: extension.sha256 })
		}
		parsed.push({
			name: entry.name,
			...(typeof entry.version === "string" ? { version: entry.version } : {}),
			...(typeof entry.commit === "string" ? { commit: entry.commit } : {}),
			extensions,
			...(entry.filter !== undefined ? { filter: entry.filter as string[] } : {}),
			filteredOff: entry.filteredOff,
		})
	}
	return { version: GATE_PLAN_VERSION, childGates: true, packages: parsed, missingPackages, brokenPackages, problemCount }
}

type Semver = { major: number; minor: number; patch: number; pre?: string }

export function parseSemver(version: string): Semver | undefined {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim())
	if (!match) return undefined
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), ...(match[4] ? { pre: match[4] } : {}) }
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. A pre-release sorts before its release. */
export function compareSemver(a: Semver, b: Semver): number {
	const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch
	if (core !== 0) return core
	if (a.pre === b.pre) return 0
	if (a.pre === undefined) return 1
	if (b.pre === undefined) return -1
	return a.pre < b.pre ? -1 : 1
}

/** Which side has to update: `remote` (that machine is behind), `home` (this machine is behind), or `either`. */
export type Behind = "remote" | "home" | "either"
export type Difference = { package: string; reason: string; behind?: Behind }

/**
 * Whether `descendant` is `ancestor` or descends from it, in the history of git package `name` on this machine.
 * Undefined when this machine cannot tell, for example because it has never fetched `descendant`.
 */
export type IsAncestor = (name: string, ancestor: string, descendant: string) => boolean | undefined

function compareHashes(wanted: GatePlanPackage, found: GatePlanPackage): Difference[] {
	const remoteHashes = new Map(found.extensions.map((extension) => [extension.id, extension.sha256]))
	return wanted.extensions.flatMap((extension): Difference[] => {
		const sha256 = remoteHashes.get(extension.id)
		if (sha256 === undefined) return [{ package: wanted.name, reason: `extension ${extension.id} is missing there`, behind: "remote" }]
		if (sha256 !== extension.sha256) return [{ package: wanted.name, reason: `extension ${extension.id} sha256 differs at the same version`, behind: "either" }]
		return []
	})
}

function compareVersions(wanted: GatePlanPackage, found: GatePlanPackage): Difference[] {
	const here = wanted.version
	const there = found.version
	if (here === undefined || there === undefined) {
		return here === there ? compareHashes(wanted, found) : [{ package: wanted.name, reason: `version unknown (here ${here ?? "none"}, there ${there ?? "none"})`, behind: "either" }]
	}
	if (here === there) return compareHashes(wanted, found)
	const a = parseSemver(here)
	const b = parseSemver(there)
	if (!a || !b) return [{ package: wanted.name, reason: `version differs and is not semver (here ${here}, there ${there})`, behind: "either" }]
	if (b.major !== a.major) return [{ package: wanted.name, reason: `different major version (here ${here}, there ${there})`, behind: b.major < a.major ? "remote" : "home" }]
	const order = compareSemver(b, a)
	if (order < 0) return [{ package: wanted.name, reason: `older there (here ${here}, there ${there})`, behind: "remote" }]
	return order === 0 ? compareHashes(wanted, found) : []
}

function compareCommits(wanted: GatePlanPackage, found: GatePlanPackage, isAncestor: IsAncestor): Difference[] {
	const here = wanted.commit as string
	const there = found.commit
	if (there === undefined) return [{ package: wanted.name, reason: "no commit there", behind: "remote" }]
	if (there === here) return compareHashes(wanted, found)
	if (isAncestor(wanted.name, here, there) === true) return []
	if (isAncestor(wanted.name, there, here) === true) return [{ package: wanted.name, reason: `older commit there (here ${here.slice(0, 12)}, there ${there.slice(0, 12)})`, behind: "remote" }]
	return [
		{
			package: wanted.name,
			reason: `commit differs and does not provably descend from this one (here ${here.slice(0, 12)}, there ${there.slice(0, 12)})`,
			behind: "either",
		},
	]
}

/** What `remote` lacks against `local`; empty when the remote covers every local gate and its own gates are in force. */
export function diffGatePlans(local: GatePlan, remote: GatePlan, isAncestor: IsAncestor = () => undefined): Difference[] {
	const differences: Difference[] = []
	if (remote.problemCount > 0) differences.push({ package: "child-gates", reason: "its child gates are not in force there", behind: "remote" })
	for (const name of remote.brokenPackages) differences.push({ package: name, reason: "broken there", behind: "remote" })
	const remotePackages = new Map(remote.packages.map((entry) => [entry.name, entry]))
	for (const wanted of local.packages) {
		const found = remotePackages.get(wanted.name)
		if (!found) {
			differences.push({ package: wanted.name, reason: "not installed there", behind: "remote" })
			continue
		}
		if (found.filteredOff) differences.push({ package: wanted.name, reason: "filtered off by that machine's package settings" })
		differences.push(...(wanted.commit !== undefined ? compareCommits(wanted, found, isAncestor) : compareVersions(wanted, found)))
	}
	return differences
}

/** The update hint for a refusal, or undefined when no side is behind. */
export function updateHint(machine: string, differences: readonly Difference[]): string | undefined {
	const sides = new Set(differences.flatMap((difference) => (difference.behind ? [difference.behind] : [])))
	const remote = sides.has("remote") || sides.has("either")
	const home = sides.has("home") || sides.has("either")
	const hints = [
		...(remote ? [`run \`offload doctor ${machine} --fix\` or \`pi update --extensions\` on that host`] : []),
		...(home ? ["run `pi update --extensions` here, then `/reload`"] : []),
	]
	return hints.length > 0 ? hints.join("; or ") : undefined
}

/** What a transport reports for one run of the plan command on a machine. `reason`, when set, names no path or secret. */
export type TransportResult = { exitCode: number | null; stdout: string; error?: string; reason?: string }

/** Runs the plan command on `machine` and reports its output. It must stop when `signal` aborts. */
export type MachineTransport = (machine: string, signal: AbortSignal) => Promise<TransportResult>

export const PROBE_TIMEOUT_MS = 15_000

/** The exit code of the remote command when the safety package there ships no `child-gates-plan.js`. */
export const CHILD_GATES_MISSING_EXIT = 3

export type ProbeResult = { ok: true; plan: GatePlan } | { ok: false; reason: string; behind?: Behind }

/**
 * The gate plan `machine` reports through `transport`, bounded by `timeoutMs`. A timeout, a transport error, a
 * non-zero exit or output that is not a gate plan each fail closed with a reason that names the machine.
 */
export async function probeRemotePlan(transport: MachineTransport, machine: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
	const controller = new AbortController()
	let timer: ReturnType<typeof setTimeout> | undefined
	const deadline = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs)
	})
	try {
		const outcome = await Promise.race([
			transport(machine, controller.signal).catch((error: unknown): TransportResult => ({ exitCode: null, stdout: "", error: errorText(error) })),
			deadline,
		])
		if (outcome === "timeout") {
			controller.abort()
			return { ok: false, reason: `machine '${machine}' did not report its gate plan within ${Math.ceil(timeoutMs / 1000)} s` }
		}
		if (outcome.exitCode === CHILD_GATES_MISSING_EXIT) return { ok: false, reason: `child-gates is not installed on machine '${machine}'`, behind: "remote" }
		if (outcome.error !== undefined || outcome.exitCode !== 0) {
			return {
				ok: false,
				reason: `machine '${machine}' is unreachable or could not run child-gates (${outcome.reason ?? (outcome.error !== undefined ? "transport error" : `exit ${outcome.exitCode ?? "signal"}`)})`,
			}
		}
		const plan = parseGatePlan(outcome.stdout.trim())
		if (!plan) return { ok: false, reason: `machine '${machine}' did not report a gate plan this child-gates can read`, behind: "either" }
		return { ok: true, plan }
	} finally {
		clearTimeout(timer)
	}
}

export const ATTESTATION_TTL_MS = 10 * 60_000

/** Passing attestations per machine, each valid for `ttlMs` and only against the local plan digest it was made for. */
export class AttestationCache {
	readonly #entries = new Map<string, { digest: string; at: number }>()

	constructor(
		readonly ttlMs = ATTESTATION_TTL_MS,
		readonly now: () => number = Date.now,
	) {}

	/** Whether `machine` passed against `digest` less than `ttlMs` ago. A stale or other-plan entry is dropped. */
	has(machine: string, digest: string): boolean {
		const entry = this.#entries.get(machine)
		if (!entry) return false
		if (entry.digest !== digest || this.now() - entry.at >= this.ttlMs) {
			this.#entries.delete(machine)
			return false
		}
		return true
	}

	set(machine: string, digest: string): void {
		this.#entries.set(machine, { digest, at: this.now() })
	}

	clear(): void {
		this.#entries.clear()
	}
}

export type Attestation = { attested: true; cached: boolean } | { attested: false; reason: string }

/** Attests `machine` against `local`: a cached pass, else a probe and a diff. Only a pass is cached. */
export async function attestMachine({
	machine,
	local,
	transport,
	cache,
	isAncestor,
	timeoutMs = PROBE_TIMEOUT_MS,
}: {
	machine: string
	local: GatePlan
	transport: MachineTransport
	cache: AttestationCache
	isAncestor?: IsAncestor
	timeoutMs?: number
}): Promise<Attestation> {
	const digest = gatePlanDigest(local)
	if (cache.has(machine, digest)) return { attested: true, cached: true }
	const probe = await probeRemotePlan(transport, machine, timeoutMs)
	if (!probe.ok) {
		const hint = updateHint(machine, probe.behind ? [{ package: "child-gates", reason: probe.reason, behind: probe.behind }] : [])
		return { attested: false, reason: hint ? `${probe.reason}; ${hint}` : probe.reason }
	}
	const differences = diffGatePlans(local, probe.plan, isAncestor)
	if (differences.length > 0) {
		const hint = updateHint(machine, differences)
		const listed = differences.map((difference) => `${difference.package}: ${difference.reason}`).join("; ")
		return { attested: false, reason: `machine '${machine}' does not match this machine's gates: ${listed}${hint ? `. To fix it, ${hint}` : ""}` }
	}
	cache.set(machine, digest)
	return { attested: true, cached: false }
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
