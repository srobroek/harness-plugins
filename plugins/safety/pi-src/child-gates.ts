/**
 * child-gates on pi: registers the installed safety gates as required extensions of every pi-subagents child, and
 * refuses, early and with a clear reason, launches that pi-subagents would start without them.
 *
 * - `session_start` registers the gates, child-gates itself included, with every pi-subagents install it finds, and
 *   with `requireForAllRunners`. pi-subagents then refuses every child on a machine or under an external runner, on
 *   every launch route: tool calls, schedules, slash commands, RPC and auto-resume alike. A broken package or an
 *   unusable `child-gates` key adds the sentinel, which fails every local child at startup.
 * - `tool_call` on `subagent` and `subagent_launch` resolves each child (`placement.ts`) and refuses the ones that
 *   would not start with the gates, before pi-subagents does any work: an external runner, a `local` pane, a
 *   delegating agent on a machine, a machine while pi-subagents cannot admit one, and any placement it cannot work out.
 * - When an installed pi-subagents offers `admitPlacement` (`admission.ts`), child-gates hands it a callback that
 *   attests each machine child at launch (`attestation.ts`). pi-subagents 0.90.0 does not, so attestation is dormant.
 */

import { createHash } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { type AdmitPlacement, type PlacementAdmission, supportsPlacementAdmission } from "./child-gates/admission.ts"
import {
	AttestationCache,
	attestMachine,
	type IsAncestor,
	type MachineResolver,
	type MachineTransport,
	PROBE_TIMEOUT_MS,
} from "./child-gates/attestation.ts"
import { buildLocalPlan, gitIsAncestor } from "./child-gates/local-plan.ts"
import { DELEGATION_TOOLS, type Placement, parseLaunch, projectRoot, resolvePlacement } from "./child-gates/placement.ts"
import { createPackageReader, getAgentDir, type PackageReader, readExtraPackages, SETTINGS_KEY, withFailureSentinel } from "./child-gates/registration.ts"
import { SENTINEL_SOURCE } from "./child-gates/sentinel-source.ts"
import { createHerdrTransport } from "./child-gates/transport.ts"

/** This file, which the safety package lists among its extensions. Children load it too. */
const OWN_EXTENSION = fileURLToPath(import.meta.url)
const SELF_ID = "cg-self"

type RegistrationInput = {
	sessionId: string
	extensions: readonly { id: string; path: string }[]
	requireForAllRunners: true
	admitPlacement?: AdmitPlacement
}
type RegisterRequiredChildExtensions = (input: RegistrationInput) => { dispose(): void }
/** One pi-subagents install's registration API, and whether it takes `admitPlacement`. */
export type RequiredChildExtensionsApi = { register: RegisterRequiredChildExtensions; admitsPlacements: boolean }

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

/** The pi-subagents tools that start a child from a tool call. Other routes meet pi-subagents' own refusal. */
export const LAUNCH_TOOLS: readonly string[] = ["subagent", "subagent_launch"]

/** What the sentinel fails a child with: packages that are installed but broken, and every other problem. */
export type SentinelFailure = { packages: string[]; problems: string[] }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The pi-subagents package directories pi may load: the user's npm and git installs, and the project's npm install. */
export function piSubagentsDirs(agentDir: string, cwd: string | undefined): string[] {
	const dirs = [path.join(agentDir, "npm", "node_modules", "pi-subagents")]
	if (cwd !== undefined) dirs.push(path.join(projectRoot(cwd), ".pi", "npm", "node_modules", "pi-subagents"))
	const git = path.join(agentDir, "git")
	const walk = (dir: string, depth: number) => {
		if (depth > 3) return
		let entries: import("node:fs").Dirent[]
		try {
			entries = readdirSync(dir, { withFileTypes: true })
		} catch {
			return
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue
			const full = path.join(dir, entry.name)
			if (depth === 2 && entry.name === "pi-subagents") dirs.push(full)
			else walk(full, depth + 1)
		}
	}
	walk(git, 0)
	return [...new Set(dirs)].filter((dir) => existsSync(dir))
}

async function loadApi(packageDir: string): Promise<RequiredChildExtensionsApi> {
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
		return { register: api.registerRequiredChildExtensions as RegisterRequiredChildExtensions, admitsPlacements: supportsPlacementAdmission(api) }
	} catch (error) {
		throw new Error(`pi-subagents is installed but its required child-extension API is unavailable; reinstall pi-subagents and restart Pi. ${errorText(error)}`)
	}
}

/** The registration API of every pi-subagents install pi may load; empty when there is none. */
async function loadRegistrations(agentDir: string, cwd: string | undefined): Promise<RequiredChildExtensionsApi[]> {
	const apis: RequiredChildExtensionsApi[] = []
	for (const dir of piSubagentsDirs(agentDir, cwd)) apis.push(await loadApi(dir))
	return apis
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

const REFUSED = "child-gates refused this subagent launch:"

/** The refusal a launch gets while the session's gates are not in force. It names no path: the details stay local. */
function notInForce(problemCount: number): string {
	return [
		`${REFUSED} the child would start without its required safety gates (${problemCount} problem${problemCount === 1 ? "" : "s"}).`,
		`The session notice and the child-gates log line list them. Fix the "${SETTINGS_KEY}" key in pi's user settings, or reinstall the package it names, then run /reload or restart pi.`,
	].join("\n")
}

/** The refusal a launch gets when child-gates found no pi-subagents install to register with. */
const NO_REGISTRATION = `${REFUSED} child-gates found no pi-subagents install to register its gates with, so a child would start without them. Install pi-subagents under pi's agent directory or this project's .pi, then run /reload.`

/** The text of the delegation refusal. */
const DELEGATES = "Launch it locally, or broker its helpers through the orchestrator (offload skill)."

/** The refusal for one child's placement at the tool call, or undefined when it may start. */
export function placementRefusal(placement: Placement, admitsPlacements: boolean): string | undefined {
	switch (placement.kind) {
		case "local":
			return undefined
		case "pane":
			return `${REFUSED} machine 'local' runs the child in a new pane, which loads none of the safety gates. Leave out machine to run it here.`
		case "external":
			return `${REFUSED} its agent runs under runner.type '${placement.runner}', which loads none of the safety gates.`
		case "ambiguous":
			return `${REFUSED} ${placement.reason}.`
		case "machine":
			if (placement.delegates) {
				return `${REFUSED} its agent can start subagents of its own (it has the subagent or subagents_enable tool), so it cannot run on machine '${placement.machine}'. ${DELEGATES}`
			}
			if (!admitsPlacements) {
				return `${REFUSED} machine '${placement.machine}' cannot load this session's safety gates, and the installed pi-subagents cannot admit an attested machine (it has no admitPlacement). Run the child here.`
			}
			// pi-subagents asks the admitPlacement callback at launch.
			return undefined
	}
}

/** One session's registration: the problems that keep its gates out of force, whether any install took it, and how to undo it. */
type Registration = { sessionId: string; problems: string[]; registered: boolean; admitsPlacements: boolean; dispose?: () => void }

export function createChildGatesExtension({
	agentDir = getAgentDir(),
	readPackage,
	readExtras = readExtraPackages,
	registerRequiredChildExtensions = loadRegistrations,
	writeSentinel = writeFailureSentinel,
	machines,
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
	registerRequiredChildExtensions?: (agentDir: string, cwd: string | undefined) => Promise<RequiredChildExtensionsApi[]>
	writeSentinel?: (agentDir: string, failure: SentinelFailure) => Promise<string>
	/** How a machine selector resolves to a host, and how that host is asked for its plan. */
	machines?: { resolve: MachineResolver; transport: MachineTransport }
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
	const hosts = () => machines ?? createHerdrTransport({ agentDir })

	/** The admitPlacement callback: the same decisions as the tool call, with a machine attested against this one. */
	const admitPlacement: AdmitPlacement = async (request): Promise<PlacementAdmission> => {
		const refuse = (reason: string): PlacementAdmission => ({ admitted: false, reason: `child-gates: ${reason}` })
		if (request.runnerType !== "pi") return refuse(`runner.type '${request.runnerType}' loads none of the safety gates`)
		if (request.machine === undefined) return { admitted: true }
		if (request.machine === "local") return refuse("machine 'local' runs in a new pane, which loads none of the safety gates")
		if ((request.tools ?? []).some((tool) => DELEGATION_TOOLS.includes(tool))) return refuse(`an agent that can start subagents cannot run on machine '${request.machine}'. ${DELEGATES}`)
		if (request.cwd === undefined) return refuse(`it cannot attest machine '${request.machine}' without the child's cwd there`)
		const local = buildLocalPlan({ agentDir, readPackage: reader(), readExtras })
		if (local.problems.length > 0 || local.registration.brokenPackages.length > 0) return refuse("this machine's own child gates are not in force")
		const { resolve, transport } = hosts()
		const attestation = await attestMachine({
			machine: request.machine,
			local: local.gatePlan(),
			transport,
			resolve,
			cwd: request.cwd,
			cache,
			isAncestor: isAncestor ?? gitIsAncestor(agentDir),
			timeoutMs: probeTimeoutMs,
		})
		return attestation.attested ? { admitted: true } : refuse(attestation.reason)
	}

	/**
	 * Registers the session's gates with every pi-subagents install. Never throws: a problem with the `child-gates` key
	 * or with the registration itself is returned, and the sentinel is registered for it.
	 */
	const register = async (sessionId: string, cwd: string | undefined): Promise<Registration> => {
		const problems: string[] = []
		try {
			const apis = await registerRequiredChildExtensions(agentDir, cwd)
			if (apis.length === 0) {
				log("child-gates: no pi-subagents install found; subagent launches are refused")
				return { sessionId, problems, registered: false, admitsPlacements: false }
			}
			const local = buildLocalPlan({ agentDir, readPackage: reader(), readExtras })
			const plan = local.registration
			problems.push(...local.problems)
			const brokenPackages = [...new Set(plan.brokenPackages.map(({ name }) => name))]
			const sentinelPath = brokenPackages.length > 0 || problems.length > 0 ? await writeSentinel(agentDir, { packages: brokenPackages, problems }) : ""
			const { extensions } = withFailureSentinel(plan, sentinelPath, problems)
			// A child loads child-gates too, so the launches it makes are gated the same way.
			const self = await own()
			const withSelf = extensions.some((entry) => entry.path === self) ? extensions : [...extensions, { id: SELF_ID, path: self }]
			const admitsPlacements = apis.every((api) => api.admitsPlacements)
			const disposers = apis.map(
				(api) =>
					api.register({
						sessionId,
						extensions: withSelf,
						requireForAllRunners: true,
						...(api.admitsPlacements ? { admitPlacement } : {}),
					}).dispose,
			)
			log(
				`child-gates: registered [${plan.registeredPackages.join(", ") || "none"}]; missing [${plan.missingPackages.join(", ") || "none"}]${brokenPackages.length ? `; broken [${brokenPackages.join(", ")}]` : ""}${problems.length ? `; launches refused: ${problems.join("; ")}` : ""}`,
			)
			return { sessionId, problems, registered: true, admitsPlacements, dispose: () => { for (const dispose of disposers) dispose() } }
		} catch (error) {
			problems.push(errorText(error))
			log(`child-gates: launches refused: ${problems.join("; ")}`)
			return { sessionId, problems, registered: false, admitsPlacements: false }
		}
	}

	/** Drops the previous session's registration and registers `sessionId`, once even when calls overlap. */
	const start = (sessionId: string, cwd: string | undefined): Promise<Registration> => {
		current?.dispose?.()
		current = undefined
		cache.clear()
		const done = register(sessionId, cwd).then((registration) => {
			if (starting?.done === done) {
				current = registration
				starting = undefined
			}
			return registration
		})
		starting = { sessionId, done }
		return done
	}

	const registrationFor = (sessionId: string, cwd: string | undefined): Promise<Registration> => {
		if (current?.sessionId === sessionId) return Promise.resolve(current)
		if (starting?.sessionId === sessionId) return starting.done
		return start(sessionId, cwd)
	}

	/** The refusal for a launch's children, or undefined when every one of them may start. The tool call never probes a host. */
	const launchRefusal = (event: ToolCall, cwd: string, admitsPlacements: boolean): string | undefined => {
		const parsed = parseLaunch(event.toolName, event.input)
		if (!parsed.ok) return `${REFUSED} ${parsed.reason}.`
		const context = { agentDir, cwd, ...(home ? { home } : {}), ...(builtinAgentDirs ? { builtinDirs: builtinAgentDirs } : {}) }
		const refusals = new Set(parsed.specs.flatMap((spec) => placementRefusal(resolvePlacement(spec, context), admitsPlacements) ?? []))
		return refusals.size > 0 ? [...refusals].join("\n") : undefined
	}

	return (pi: PiAPI) => {
		pi.on("session_start", async (_event, ctx) => {
			const { problems } = await start(ctx.sessionManager.getSessionId(), ctx.cwd)
			if (problems.length > 0 && ctx.hasUI) ctx.ui?.notify(`child-gates: subagent launches are refused.\n${problems.map((problem) => `- ${problem}`).join("\n")}`, "error")
		})

		// The gate lives on the launch itself, so it holds even when no session_start ran or the registration failed.
		pi.on("tool_call", async (event, ctx) => {
			if (!LAUNCH_TOOLS.includes(event.toolName)) return undefined
			const registration = await registrationFor(ctx.sessionManager.getSessionId(), ctx.cwd)
			if (registration.problems.length > 0) return { block: true, reason: notInForce(registration.problems.length) }
			if (!registration.registered) return { block: true, reason: NO_REGISTRATION }
			try {
				const reason = launchRefusal(event, ctx.cwd ?? process.cwd(), registration.admitsPlacements)
				return reason === undefined ? undefined : { block: true, reason }
			} catch {
				return { block: true, reason: `${REFUSED} it could not tell where the child runs.` }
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
