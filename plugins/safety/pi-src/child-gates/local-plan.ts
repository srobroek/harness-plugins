/**
 * This machine's plan: what child-gates registers here, and the gate plan another machine compares against. The
 * extension and the plan command (`child-gates-plan.ts`) build it with this one function, so both machines read
 * each package's `pi.extensions` from its manifest the same way.
 */

import { spawnSync } from "node:child_process"
import { buildGatePlan, type GatePlan, type IsAncestor } from "./attestation.ts"
import { packageFilter, readPackageEntries } from "./filters.ts"
import {
	buildRegistrationPlan,
	DEFAULT_PACKAGES,
	extraPackageProblems,
	type PackageReader,
	packageRoot,
	type RegistrationPlan,
	readExtraPackages,
} from "./registration.ts"

/** This machine's registration plan, its gate plan (built on demand: it hashes every extension), and its problems. */
export type LocalPlan = { registration: RegistrationPlan; gatePlan: () => GatePlan; problems: string[] }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Builds this machine's plan. Never throws: a problem with the `child-gates` key is returned. */
export function buildLocalPlan({
	agentDir,
	readPackage,
	readExtras = readExtraPackages,
}: {
	agentDir: string
	readPackage: PackageReader
	readExtras?: (agentDir: string) => string[]
}): LocalPlan {
	const problems: string[] = []
	let extras: string[] = []
	try {
		extras = readExtras(agentDir)
	} catch (error) {
		problems.push(errorText(error))
	}
	const registration = buildRegistrationPlan(readPackage, extras, DEFAULT_PACKAGES)
	problems.push(...extraPackageProblems(agentDir, extras, registration))
	const gatePlan = () => {
		const entries = readPackageEntries(agentDir)
		return buildGatePlan(readPackage, registration, {
			problemCount: problems.length + registration.brokenPackages.length,
			filterOf: (name, extensions) => packageFilter(entries, name, extensions),
		})
	}
	return { registration, gatePlan, problems }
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
