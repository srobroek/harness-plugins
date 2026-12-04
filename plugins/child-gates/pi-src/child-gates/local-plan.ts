/**
 * This machine's plan: what child-gates registers here, and the gate plan another machine compares against. The
 * extension and the plan command (`child-gates-plan.ts`) build it with this one function, so both machines read
 * each package's `pi.extensions` from its manifest the same way.
 */

import { spawnSync } from "node:child_process"
import { buildGatePlan, type GatePlan, type IsAncestor } from "./attestation.ts"
import { type PackageEntries, packageFilter, readPackageEntries } from "./filters.ts"
import {
	buildRegistrationPlan,
	DEFAULT_PACKAGES,
	extraPackageProblems,
	type LocalProblem,
	type PackageReader,
	packageRoot,
	type RegistrationPlan,
	readExtraPackages,
	SETTINGS_KEY_PACKAGE,
	SettingsKeyError,
} from "./registration.ts"

/** This machine's registration plan, its gate plan (built on demand: it hashes every extension), and its problems. */
export type LocalPlan = { registration: RegistrationPlan; gatePlan: () => GatePlan; problems: LocalProblem[] }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Builds this machine's plan. Never throws: a problem with the `child-gates` key is returned. `projectDir` is the launch's project, whose package settings pi applies too. */
export function buildLocalPlan({
	agentDir,
	readPackage,
	readExtras = readExtraPackages,
	projectDir,
}: {
	agentDir: string
	readPackage: PackageReader
	readExtras?: (agentDir: string) => string[]
	projectDir?: string
}): LocalPlan {
	const problems: LocalProblem[] = []
	let extras: string[] = []
	try {
		extras = readExtras(agentDir)
	} catch (error) {
		problems.push({ package: SETTINGS_KEY_PACKAGE, reason: error instanceof SettingsKeyError ? error.reason : "cannot be read", detail: errorText(error) })
	}
	const registration = buildRegistrationPlan(readPackage, extras, DEFAULT_PACKAGES)
	problems.push(...extraPackageProblems(agentDir, extras, registration))
	const gatePlan = () => {
		const entries = readPackageEntries(agentDir, projectDir)
		return buildGatePlan(readPackage, registration, {
			problemCount: problems.length + registration.brokenPackages.length,
			filterOf: (name, extensions) => packageFilter(entries, name, extensions),
			childGates: childGatesEnabled(readPackage, registration, entries),
		})
	}
	return { registration, gatePlan, problems }
}

/** The package that ships child-gates, and the manifest path of its extension. */
export const CHILD_GATES_PACKAGE = "@srobroek/pi-child-gates"
const CHILD_GATES_FILE = /(?:^|\/)extensions\/child-gates\.js$/

/** Whether child-gates itself is registered here and kept by the package settings pi applies. */
function childGatesEnabled(readPackage: PackageReader, registration: RegistrationPlan, entries: PackageEntries): boolean {
	if (!registration.registeredPackages.includes(CHILD_GATES_PACKAGE)) return false
	const installed = readPackage(CHILD_GATES_PACKAGE)
	const listed = Array.isArray(installed?.piExtensions) ? installed.piExtensions.filter((entry): entry is string => typeof entry === "string") : []
	const own = listed.filter((entry) => CHILD_GATES_FILE.test(entry))
	if (own.length !== 1) return false
	const filter = packageFilter(entries, CHILD_GATES_PACKAGE, own)
	return !filter.filteredOff
}

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** Whether `descendant` descends from `ancestor` in this machine's clone of git package `name`; undefined when git cannot tell. */
export function gitIsAncestor(agentDir: string): IsAncestor {
	return (name, ancestor, descendant) => {
		const root = packageRoot(agentDir, name)
		if (root === undefined || !COMMIT.test(ancestor) || !COMMIT.test(descendant)) return undefined
		const run = spawnSync("git", ["-C", root, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore", timeout: 5_000 })
		return run.status === 0 ? true : run.status === 1 ? false : undefined
	}
}
