/**
 * child-gates on pi: registers the installed safety gates as required extensions of every native pi-subagents child,
 * and gates each launch tool call on where its children run.
 *
 * - `session_start` registers the session's gates, child-gates itself included, so a local child's own launches are
 *   gated too. The registration has no `requireForAllRunners`: child-gates decides about runners and machines itself.
 *   A broken package or an unusable `child-gates` key adds the sentinel, which fails every child at startup, and
 *   refuses every launch.
 * - `tool_call` on a launch tool resolves each child (`placement.ts`): an external runner is refused, a local child
 *   passes, a child on a machine passes only when that machine attests (`attestation.ts`) and its agent does not
 *   delegate, and a placement child-gates cannot work out is refused.
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { type Attestation, AttestationCache, attestMachine, type IsAncestor, type MachineTransport, PROBE_TIMEOUT_MS } from "./child-gates/attestation.ts"
import { buildLocalPlan, gitIsAncestor } from "./child-gates/local-plan.ts"
import { type Placement, parseLaunch, resolvePlacement } from "./child-gates/placement.ts"
import { createPackageReader, getAgentDir, type PackageReader, readExtraPackages, SETTINGS_KEY, userSettingsPath, withFailureSentinel } from "./child-gates/registration.ts"
import { SENTINEL_SOURCE } from "./child-gates/sentinel-source.ts"
import { createHerdrTransport } from "./child-gates/transport.ts"

/** This file, which the safety package lists among its extensions. Children load it too. */
const OWN_EXTENSION = fileURLToPath(import.meta.url)
const SELF_ID = "cg-self"

type RegistrationInput = { sessionId: string; extensions: readonly { id: string; path: string }[]; requireForAllRunners?: boolean }
type RegisterRequiredChildExtensions = (input: RegistrationInput) => { dispose(): void }

type Session = {
	sessionManager: { getSessionId(): string }
	cwd?: string
	hasUI?: boolean
	ui?: { notify(message: string, level: "error"): void }
}
type ToolCall = { toolName: string; input?: unknown }
type PiAPI = {
	on(event: "session_start", handler: (_event: unknown, ctx: Session) => void | Promise<void>): void
	on(event: "session_shutdown", handler: () => void): void
	on(event: "tool_call", handler: (event: ToolCall, ctx: Session) => Promise<{ block: true; reason: string } | undefined>): void
}

/**
 * The pi-subagents tools that start a child: `subagent` (foreground, `async: true`, resume and schedule.create) and
 * `subagent_launch`, which a workflow calls for each child it starts. A child that starts with no tool call behind it
 * (a schedule tick, an auto-resume, an RPC or slash-command request) meets only the sentinel.
 */
export const LAUNCH_TOOLS: readonly string[] = ["subagent", "subagent_launch"]

/** What the sentinel fails a child with: packages that are installed but broken, and every other problem. */
export type SentinelFailure = { packages: string[]; problems: string[] }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function loadRegistration(agentDir: string): Promise<RegisterRequiredChildExtensions | undefined> {
	const packageDir = path.join(agentDir, "npm", "node_modules", "pi-subagents")
	try {
		await stat(packageDir)
	} catch (error) {
		if (isMissingPath(error)) return undefined
		throw error
	}

	try {
		const manifest = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8")) as {
			exports?: Record<string, { default?: string }>
		}
		const exportPath = manifest.exports?.["./required-child-extensions"]?.default
		if (typeof exportPath !== "string") throw new Error("the package does not export ./required-child-extensions")
		const modulePath = await realpath(path.resolve(packageDir, exportPath))
		if (!(await stat(modulePath)).isFile()) throw new Error("the required-child-extensions export is not a file")
		const api = await import(modulePath)
		if (typeof api.registerRequiredChildExtensions !== "function") throw new Error("the export has no registerRequiredChildExtensions function")
		return api.registerRequiredChildExtensions as RegisterRequiredChildExtensions
	} catch (error) {
		throw new Error(`pi-subagents is installed but its required child-extension API is unavailable; reinstall pi-subagents and restart Pi. ${errorText(error)}`)
	}
}

function isMissingPath(error: unknown): boolean {
	return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT"
}

function isAlreadyCreated(error: unknown): boolean {
	return error !== null && typeof error === "object" && "code" in error && error.code === "EEXIST"
}

async function writeFailureSentinel(agentDir: string, failure: SentinelFailure): Promise<string> {
	const directory = path.join(agentDir, "child-gates-sentinels")
	const sidecar = JSON.stringify(failure)
	const stem = `failure-${createHash("sha256").update(sidecar).digest("hex").slice(0, 16)}`
	const extensionPath = path.join(directory, `${stem}.ts`)
	const sidecarPath = path.join(directory, `${stem}.json`)
	await mkdir(directory, { recursive: true })

	const contents: Array<[string, string]> = [
		[extensionPath, SENTINEL_SOURCE],
		[sidecarPath, sidecar],
	]
	for (const [file, content] of contents) {
		try {
			await writeFile(file, content, { encoding: "utf8", flag: "wx" })
		} catch (error) {
			if (!isAlreadyCreated(error)) throw error
		}
	}
	return extensionPath
}

/** The refusal a launch gets while the session's gates are not in force. */
function refusal(agentDir: string, problems: readonly string[]): string {
	const file = userSettingsPath(agentDir)
	const fix = problems.some((problem) => problem.includes(file))
		? `Fix the "${SETTINGS_KEY}" key in ${file}: install each package it names (\`pi install <source>\`), correct the entry or remove it. Without the key, only the built-in gates apply.`
		: "Fix the cause above."
	return [
		"child-gates refused this subagent launch: the child would start without its required safety gates.",
		...problems.map((problem) => `- ${problem}`),
		`${fix} Then run /reload or restart pi.`,
	].join("\n")
}

const REFUSED = "child-gates refused this subagent launch:"

/** The refusal for one child's placement, or undefined when it may start. */
export function placementRefusal(placement: Placement, attestation?: Attestation): string | undefined {
	switch (placement.kind) {
		case "local":
			return undefined
		case "external":
			return `${REFUSED} its agent runs under runner.type '${placement.runner}', which loads none of the safety gates.`
		case "ambiguous":
			return `${REFUSED} ${placement.reason}.`
		case "machine":
			if (placement.delegates) {
				return `${REFUSED} its agent can start subagents of its own (it has the subagent or subagents_enable tool), so it cannot run on machine '${placement.machine}'. Launch it locally, or broker its helpers through the orchestrator (offload skill).`
			}
			if (attestation === undefined || attestation.attested) return undefined
			return `${REFUSED} ${attestation.reason}.`
	}
}

/** One session's registration: the problems that keep its gates out of force, and how to undo it. */
type Registration = { sessionId: string; problems: string[]; dispose?: () => void }

export function createChildGatesExtension({
	agentDir = getAgentDir(),
	readPackage,
	readExtras = readExtraPackages,
	registerRequiredChildExtensions = loadRegistration,
	writeSentinel = writeFailureSentinel,
	transport = createHerdrTransport(),
	cache = new AttestationCache(),
	probeTimeoutMs = PROBE_TIMEOUT_MS,
	isAncestor,
	builtinAgentDirs,
	home,
	ownExtension,
	log = (message: string) => console.warn(message),
}: {
	agentDir?: string
	readPackage?: PackageReader
	readExtras?: (agentDir: string) => string[]
	registerRequiredChildExtensions?: (agentDir: string) => Promise<RegisterRequiredChildExtensions | undefined>
	writeSentinel?: (agentDir: string, failure: SentinelFailure) => Promise<string>
	transport?: MachineTransport
	cache?: AttestationCache
	probeTimeoutMs?: number
	isAncestor?: IsAncestor
	builtinAgentDirs?: string[]
	/** The home directory whose `~/.agents` holds user agents; defaults to the real one. */
	home?: string
	ownExtension?: string
	log?: (message: string) => void
} = {}) {
	let current: Registration | undefined
	let starting: { sessionId: string; done: Promise<Registration> } | undefined
	const reader = () => readPackage ?? createPackageReader(agentDir)
	const own = async () => ownExtension ?? (await realpath(OWN_EXTENSION))

	/** Attests `machine` against this machine's plan as it is now, so a changed local plan misses the cache. */
	const attest = async (machine: string): Promise<Attestation> => {
		const local = buildLocalPlan({ agentDir, readPackage: reader(), readExtras })
		if (local.problems.length > 0 || local.registration.brokenPackages.length > 0) {
			return { attested: false, reason: "this machine's own child gates are not in force" }
		}
		return attestMachine({ machine, local: local.gatePlan(), transport, cache, isAncestor: isAncestor ?? gitIsAncestor(agentDir), timeoutMs: probeTimeoutMs })
	}

	/**
	 * Registers the session's gates with pi-subagents. Never throws: a problem with the `child-gates` key or with the
	 * registration itself is returned, and the sentinel is registered for it when pi-subagents accepts a registration.
	 */
	const register = async (sessionId: string): Promise<Registration> => {
		const problems: string[] = []
		try {
			const registerRequired = await registerRequiredChildExtensions(agentDir)
			// Without pi-subagents there are no children to gate.
			if (!registerRequired) return { sessionId, problems }
			const local = buildLocalPlan({ agentDir, readPackage: reader(), readExtras })
			const plan = local.registration
			problems.push(...local.problems)
			const brokenPackages = [...new Set(plan.brokenPackages.map(({ name }) => name))]
			const sentinelPath = brokenPackages.length > 0 || problems.length > 0 ? await writeSentinel(agentDir, { packages: brokenPackages, problems }) : ""
			const { extensions } = withFailureSentinel(plan, sentinelPath, problems)
			// A child loads child-gates too, so the launches it makes are gated the same way.
			const self = await own()
			const withSelf = extensions.some((entry) => entry.path === self) ? extensions : [...extensions, { id: SELF_ID, path: self }]
			const { dispose } = registerRequired({ sessionId, extensions: withSelf })
			log(
				`child-gates: registered [${plan.registeredPackages.join(", ") || "none"}]; missing [${plan.missingPackages.join(", ") || "none"}]${brokenPackages.length ? `; broken [${brokenPackages.join(", ")}]` : ""}${problems.length ? `; launches refused: ${problems.join("; ")}` : ""}`,
			)
			return { sessionId, problems, dispose }
		} catch (error) {
			problems.push(errorText(error))
			log(`child-gates: launches refused: ${problems.join("; ")}`)
			return { sessionId, problems }
		}
	}

	/** Drops the previous session's registration and registers `sessionId`, once even when calls overlap. */
	const start = (sessionId: string): Promise<Registration> => {
		current?.dispose?.()
		current = undefined
		cache.clear()
		const done = register(sessionId).then((registration) => {
			if (starting?.done === done) {
				current = registration
				starting = undefined
			}
			return registration
		})
		starting = { sessionId, done }
		return done
	}

	const registrationFor = (sessionId: string): Promise<Registration> => {
		if (current?.sessionId === sessionId) return Promise.resolve(current)
		if (starting?.sessionId === sessionId) return starting.done
		return start(sessionId)
	}

	/** The refusal for a launch's children, or undefined when every one of them may start. */
	const launchRefusal = async (event: ToolCall, cwd: string): Promise<string | undefined> => {
		const parsed = parseLaunch(event.toolName, event.input)
		if (!parsed.ok) return `${REFUSED} ${parsed.reason}.`
		const context = { agentDir, cwd, ...(home ? { home } : {}), ...(builtinAgentDirs ? { builtinDirs: builtinAgentDirs } : {}) }
		const placements = parsed.specs.map((spec) => resolvePlacement(spec, context))
		const attestations = new Map<string, Attestation>()
		const refusals = new Set<string>()
		for (const placement of placements) {
			if (placement.kind === "machine" && !placement.delegates && !attestations.has(placement.machine)) {
				attestations.set(placement.machine, await attest(placement.machine))
			}
			const reason = placementRefusal(placement, placement.kind === "machine" ? attestations.get(placement.machine) : undefined)
			if (reason) refusals.add(reason)
		}
		return refusals.size > 0 ? [...refusals].join("\n") : undefined
	}

	return (pi: PiAPI) => {
		pi.on("session_start", async (_event, ctx) => {
			const { problems } = await start(ctx.sessionManager.getSessionId())
			if (problems.length > 0 && ctx.hasUI) ctx.ui?.notify(refusal(agentDir, problems), "error")
		})

		// The gate lives on the launch itself, so it holds even when no session_start ran or the registration failed.
		pi.on("tool_call", async (event, ctx) => {
			if (!LAUNCH_TOOLS.includes(event.toolName)) return undefined
			const registration = await registrationFor(ctx.sessionManager.getSessionId())
			if (registration.problems.length > 0) return { block: true, reason: refusal(agentDir, registration.problems) }
			try {
				const reason = await launchRefusal(event, ctx.cwd ?? process.cwd())
				return reason === undefined ? undefined : { block: true, reason }
			} catch (error) {
				return { block: true, reason: `${REFUSED} it could not tell where the child runs (${errorText(error)}).` }
			}
		})

		pi.on("session_shutdown", () => {
			current?.dispose?.()
			current = undefined
			starting = undefined
			cache.clear()
		})
	}
}

export default createChildGatesExtension()
