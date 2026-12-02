/**
 * The plan command: `node child-gates-plan.js --json` prints this machine's gate plan. Another machine's child-gates
 * runs it over ssh before it places a child here (`child-gates/transport.ts`).
 */

import { buildLocalPlan } from "./child-gates/local-plan.ts"
import { createPackageReader, getAgentDir } from "./child-gates/registration.ts"

if (process.argv.includes("--json")) {
	const agentDir = getAgentDir()
	const { gatePlan } = buildLocalPlan({ agentDir, readPackage: createPackageReader(agentDir) })
	process.stdout.write(`${JSON.stringify(gatePlan())}\n`)
} else {
	process.stderr.write("usage: child-gates-plan.js --json\n")
	process.exitCode = 2
}
