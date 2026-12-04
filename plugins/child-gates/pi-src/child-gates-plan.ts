/**
 * The plan command: `node child-gates-plan.js --json [--cwd-b64 <base64url cwd>]` prints this machine's gate plan.
 * Another machine's child-gates runs it over ssh before it admits a child here (`child-gates/transport.ts`). With a
 * cwd, the plan applies the package settings of the project that cwd is in, as pi would for a child started there.
 */

import { buildLocalPlan } from "./child-gates/local-plan.ts"
import { projectRoot } from "./child-gates/placement.ts"
import { createPackageReader, getAgentDir } from "./child-gates/registration.ts"

const args = process.argv.slice(2)
const at = args.indexOf("--cwd-b64")
const encoded = at >= 0 ? args[at + 1] : undefined
const valid = args.includes("--json") && (at < 0 || (encoded !== undefined && /^[A-Za-z0-9_-]+$/.test(encoded)))
if (valid) {
	const agentDir = getAgentDir()
	const cwd = encoded === undefined ? undefined : Buffer.from(encoded, "base64url").toString("utf8")
	const { gatePlan } = buildLocalPlan({ agentDir, readPackage: createPackageReader(agentDir), ...(cwd ? { projectDir: projectRoot(cwd) } : {}) })
	process.stdout.write(`${JSON.stringify(gatePlan())}\n`)
} else {
	process.stderr.write("usage: child-gates-plan.js --json [--cwd-b64 <base64url cwd>]\n")
	process.exitCode = 2
}
