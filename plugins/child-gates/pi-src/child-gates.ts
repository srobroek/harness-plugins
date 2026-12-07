/**
 * child-gates on pi: registers the installed safety gates as required extensions of every pi-subagents child, and
 * refuses, early and with a clear reason, launches that pi-subagents would start without them.
 *
 * - `session_start` finds the pi-subagents that pi loaded, from the provenance pi reports for its `subagent` and
 *   `subagent_launch` tools (`discovery.ts`), and registers the gates, child-gates itself included, with its registry
 *   and `requireForAllRunners: false`. A local child loads them; a child on a machine runs with the child gates installed
 *   on that host, since child-gates cannot yet verify a remote host's gates (nicobailon/pi-subagents#3427). A broken
 *   package, an unusable `child-gates` key or a discovery problem adds the sentinel, which fails every local child at
 *   startup.
 * - `tool_call` on `subagent` and `subagent_launch` resolves each child (`placement.ts`) and refuses the ones that
 *   would start with no gates at all, before pi-subagents does any work: an external runner, a `local` pane, and any
 *   placement it cannot work out. While the registration failed it refuses every launch; the other routes are then
 *   unprotected.
 * - Under Kiro Crew (`crew.ts`) the `tool_call` gate refuses every `subagent` and `subagent_launch` call and names
 *   Crew's own children, because a pi-subagents child would run outside Crew's approval gate.
 * - When an installed pi-subagents offers `admitPlacement` (`admission.ts`), child-gates hands it a callback that
 *   attests each machine child at launch (`attestation.ts`). pi-subagents 0.90.0 does not, so attestation is dormant.
 */

import { createHash } from "node:crypto"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { answerPresence } from "@srobroek/opencode-lib/child-gates-presence"
import type { AdmitPlacement, PlacementAdmission } from "./child-gates/admission.ts"
import {
	AttestationCache,
	attestMachine,
	type IsAncestor,
	type MachineResolver,
	type MachineTransport,
	PROBE_TIMEOUT_MS,
} from "./child-gates/attestation.ts"
import { CREW_REFUSAL, underCrew } from "./child-gates/crew.ts"
import { type Discovery, discoverRegistries, type GateProblem, LAUNCH_TOOLS, type ToolInfo } from "./child-gates/discovery.ts"
import { buildLocalPlan, gitIsAncestor } from "./child-gates/local-plan.ts"
import { DELEGATION_TOOLS, type Placement, parseLaunch, RESUME_FOREIGN, resolvePlacement, withSnapshot } from "./child-gates/placement.ts"
import { createPackageReader, getAgentDir, type PackageReader, readExtraPackages, retiredNotice, SETTINGS_KEY, withFailureSentinel } from "./child-gates/registration.ts"
import { SENTINEL_SOURCE } from "./child-gates/sentinel-source.ts"
import { createHerdrTransport } from "./child-gates/transport.ts"

export type { GateProblem, RequiredChildExtensionsApi } from "./child-gates/discovery.ts"
export { LAUNCH_TOOLS }

/** This file, which the safety package lists among its extensions. Children load it too. */
const OWN_EXTENSION = fileURLToPath(import.meta.url)
const SELF_ID = "cg-self"

type Session = {
	sessionManager: { getSessionId(): string }
	cwd?: string
	hasUI?: boolean
	ui?: { notify(message: string, level: "error"): void }
}
type ToolCall = { toolName: string; toolCallId?: string; input?: unknown }
type ToolResult = { toolName: string; toolCallId?: string; details?: unknown }
type PiAPI = {
	on(event: "session_start", handler: (_event: unknown, ctx: Session) => void | Promise<void>): void
	on(event: "session_shutdown", handler: () => void): void
	on(event: "tool_call", handler: (event: ToolCall, ctx: Session) => Promise<{ block: true; reason: string } | undefined>): void
	on(event: "tool_result", handler: (event: ToolResult) => Promise<undefined>): void
	getAllTools?: () => readonly ToolInfo[]
	events?: { on?: (channel: string, handler: (data: unknown) => unknown) => unknown }
}

/** What the sentinel fails a child with: each problem by package and reason, none naming a path. */
export type SentinelFailure = { problems: GateProblem[] }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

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

/** The refusal a launch gets while the session's gates are not in force: each package and reason, and no path. */
export function notInForce(problems: readonly GateProblem[]): string {
	return [
		`${REFUSED} the child would start without its required safety gates.`,
		...problems.map((problem) => `- ${problem.package}: ${problem.reason}`),
		`Fix each one (the "${SETTINGS_KEY}" key in pi's user settings, or the package it names), then run /reload or restart pi.`,
		...(problems.some((problem) => problem.package === "pi-subagents")
			? ["Until child-gates registers with pi-subagents, launches that skip this tool call (RPC, slash commands, schedules, auto-resume) are not protected."]
			: []),
	].join("\n")
}

/** The text of the delegation refusal. */
const DELEGATES = "Launch it locally, or broker its helpers through the orchestrator (remote-workers skill)."

/** The refusal for one child's placement at the tool call, or undefined when it may start. */
export function placementRefusal(placement: Placement): string | undefined {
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
			// A child on a machine runs with the child gates installed on that host; keeping hosts in step is the
			// remote-workers doctor's job. When pi-subagents offers admitPlacement, it asks that callback at launch.
			return undefined
	}
}

/**
 * One session's registration: the problems that keep its gates out of force (path-free, for refusals), whether any
 * registry took it, and how to undo it. `inherited` marks a pi-subagents child session, whose launches use the snapshot
 * it inherited: nothing is registered, and only an unreadable launch and a resume of a run it did not admit are refused.
 */
type BaseRegistration = {
	sessionId: string
	problems: GateProblem[]
	registered: boolean
	admitsPlacements: boolean
	inherited?: boolean
	dispose?: () => void
}
/** A registration, with the run ids it admitted and the tool calls whose results still owe a run id. In memory only. */
type Registration = BaseRegistration & { admitted: Set<string>; pending: Set<string> }

/** The refusal when pi-subagents' launch tools are called but no pi-subagents owns them. */
const NO_PI_SUBAGENTS: GateProblem = { package: "pi-subagents", reason: "pi reports no pi-subagents that registered the launch tools" }

export function createChildGatesExtension({
	agentDir = getAgentDir(),
	readPackage,
	readExtras = readExtraPackages,
	discover = discoverRegistries,
	writeSentinel = writeFailureSentinel,
	machines,
	cache = new AttestationCache(),
	probeTimeoutMs = PROBE_TIMEOUT_MS,
	isAncestor,
	builtinAgentDirs,
	home,
	ownExtension,
	env = process.env,
	log = (message: string) => console.warn(message),
}: {
	agentDir?: string
	readPackage?: PackageReader
	readExtras?: (agentDir: string) => string[]
	/** Finds the pi-subagents registries from the tools pi reports; the default follows each launch tool's provenance. */
	discover?: (tools: readonly ToolInfo[]) => Promise<Discovery>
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
	/** The environment that says whether pi runs under Kiro Crew (`crew.ts`); defaults to this process's. */
	env?: Readonly<Record<string, string | undefined>>
	log?: (message: string) => void
} = {}) {
	let current: Registration | undefined
	let starting: { sessionId: string; done: Promise<Registration> } | undefined
	/** Bumped by every start and shutdown; a registration made for an older one is never registered. */
	let generation = 0
	let tools: () => readonly ToolInfo[] = () => []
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
	 * Registers the session's gates with each registry of the pi-subagents pi loaded. Never throws: every problem is
	 * returned, and the sentinel is registered for it. A failed registry does not stop the others, and every
	 * registration that succeeded keeps its disposer.
	 */
	const register = async (sessionId: string, live: () => boolean): Promise<BaseRegistration> => {
		const problems: GateProblem[] = []
		const details: string[] = []
		const disposers: Array<() => void> = []
		const dispose = () => {
			for (const undo of disposers.splice(0)) undo()
		}
		try {
			let discovery: Discovery
			try {
				discovery = await discover(tools())
			} catch (error) {
				discovery = { apis: [], problems: [{ package: "pi-subagents", reason: "child-gates could not look up the pi-subagents pi loaded" }], launchToolsFound: true }
				details.push(errorText(error))
			}
			problems.push(...discovery.problems)
			if (discovery.inheritedSnapshot && problems.length === 0) {
				log("child-gates: a pi-subagents child session; its launches use the gates the parent passed down, so nothing is registered")
				return { sessionId, problems: [], registered: false, admitsPlacements: false, inherited: true }
			}
			if (!discovery.launchToolsFound) {
				log("child-gates: pi reports no subagent launch tools; nothing to register")
				return { sessionId, problems: [NO_PI_SUBAGENTS], registered: false, admitsPlacements: false }
			}
			const local = buildLocalPlan({ agentDir, readPackage: reader(), readExtras })
			const plan = local.registration
			problems.push(...local.problems.map(({ package: name, reason }) => ({ package: name, reason })))
			details.push(...local.problems.map((problem) => problem.detail))
			for (const { name, reason } of plan.brokenPackages) {
				if (!problems.some((problem) => problem.package === name)) problems.push({ package: name, reason: `is broken: ${reason}; reinstall it` })
			}
			const sentinelPath = problems.length > 0 ? await writeSentinel(agentDir, { problems }) : ""
			const { extensions } = withFailureSentinel(plan, sentinelPath, problems)
			// A child loads child-gates too, so the launches it makes are gated the same way.
			const self = await own()
			const withSelf = extensions.some((entry) => entry.path === self) ? extensions : [...extensions, { id: SELF_ID, path: self }]
			// A shutdown or a newer start during the awaits above retired this start: register nothing, so nothing leaks.
			if (!live()) return { sessionId, problems: [{ package: "child-gates", reason: "its registration was superseded by a newer start or a shutdown" }], registered: false, admitsPlacements: false }
			for (const api of discovery.apis) {
				try {
					disposers.push(
						api.register({ sessionId, extensions: withSelf, requireForAllRunners: false, ...(api.admitsPlacements ? { admitPlacement } : {}) }).dispose,
					)
				} catch (error) {
					problems.push({ package: "pi-subagents", reason: "its registry refused child-gates' registration" })
					details.push(errorText(error))
				}
			}
			const registered = disposers.length > 0
			if (!registered && problems.length === 0) problems.push({ package: "pi-subagents", reason: "no registry took child-gates' registration" })
			const admitsPlacements = registered && discovery.apis.every((api) => api.admitsPlacements)
			log(
				`child-gates: registered [${plan.registeredPackages.join(", ") || "none"}] with ${disposers.length} registr${disposers.length === 1 ? "y" : "ies"}; missing [${plan.missingPackages.join(", ") || "none"}]${retiredNotice(plan.retiredState) ? `; ${retiredNotice(plan.retiredState)}` : ""}${problems.length ? `; launches refused: ${[...problems.map((problem) => `${problem.package}: ${problem.reason}`), ...details].join("; ")}` : ""}`,
			)
			return { sessionId, problems, registered, admitsPlacements, dispose }
		} catch (error) {
			problems.push({ package: "child-gates", reason: "its registration failed" })
			log(`child-gates: launches refused: ${[...problems.map((problem) => `${problem.package}: ${problem.reason}`), ...details, errorText(error)].join("; ")}`)
			return { sessionId, problems, registered: disposers.length > 0, admitsPlacements: false, dispose }
		}
	}

	/** Drops the previous session's registration and registers `sessionId`, once even when calls overlap. */
	const start = (sessionId: string): Promise<Registration> => {
		current?.dispose?.()
		current = undefined
		cache.clear()
		const mine = ++generation
		const done = register(sessionId, () => generation === mine).then((base): Registration => {
			// Runs admitted under this registration, by run id; a new registration starts empty.
			const registration: Registration = { ...base, admitted: new Set(), pending: new Set() }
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

	/**
	 * The refusal for a launch's children, or undefined when every one of them may start; and whether its result names
	 * a run to record. The tool call never probes a host. A resume passes only for a run this registration admitted. In
	 * a child session the placement checks are left to the inherited snapshot; the resume check stays, because a
	 * resumed run starts with the extensions it saved, not the inherited ones.
	 */
	const launchRefusal = (event: ToolCall, cwd: string, registration: Registration): { reason?: string; records: boolean } => {
		const parsed = parseLaunch(event.toolName, event.input)
		if (!parsed.ok) return { reason: `${REFUSED} ${parsed.reason}.`, records: false }
		if (parsed.resumeOf !== undefined && !registration.admitted.has(parsed.resumeOf)) return { reason: `${REFUSED} ${RESUME_FOREIGN}.`, records: false }
		if (registration.inherited) return { records: parsed.starts === true }
		const context = { agentDir, cwd, ...(home ? { home } : {}), ...(builtinAgentDirs ? { builtinDirs: builtinAgentDirs } : {}) }
		const refusals = withSnapshot(() => new Set(parsed.specs.flatMap((spec) => placementRefusal(resolvePlacement(spec, context)) ?? [])))
		return refusals.size > 0 ? { reason: [...refusals].join("\n"), records: false } : { records: parsed.starts === true }
	}

	return (pi: PiAPI) => {
		tools = () => (typeof pi.getAllTools === "function" ? pi.getAllTools() : [])
		answerPresence(pi.events)

		pi.on("session_start", async (_event, ctx) => {
			const { problems } = await start(ctx.sessionManager.getSessionId())
			if (problems.length > 0 && problems[0] !== NO_PI_SUBAGENTS && ctx.hasUI) ctx.ui?.notify(notInForce(problems), "error")
		})

		// The gate lives on the launch itself, so it holds even when no session_start ran or the registration failed.
		pi.on("tool_call", async (event, ctx) => {
			if (!LAUNCH_TOOLS.includes(event.toolName)) return undefined
			// Under Kiro Crew a child would skip Crew's gate, so every launch is refused before anything else.
			if (underCrew(env)) return { block: true, reason: CREW_REFUSAL }
			const registration = await registrationFor(ctx.sessionManager.getSessionId())
			if (registration.problems.length > 0) return { block: true, reason: notInForce(registration.problems) }
			// A pi-subagents child registers nothing: pi-subagents forwards the inherited snapshot to its launches.
			if (!registration.registered && !registration.inherited) return { block: true, reason: notInForce([NO_PI_SUBAGENTS]) }
			try {
				const { reason, records } = launchRefusal(event, ctx.cwd ?? process.cwd(), registration)
				if (reason !== undefined) return { block: true, reason }
				if (records && typeof event.toolCallId === "string") registration.pending.add(event.toolCallId)
				return undefined
			} catch {
				return { block: true, reason: `${REFUSED} it could not tell where the child runs.` }
			}
		})

		// An admitted launch's result names its run (`details.runId ?? details.asyncId`, as pi-subagents reads it), and a
		// resume's result names the new run. Both start with this registration's snapshot, so both may be resumed.
		pi.on("tool_result", async (event) => {
			const registration = current
			if (!registration || typeof event.toolCallId !== "string" || !registration.pending.delete(event.toolCallId)) return undefined
			const details = event.details !== null && typeof event.details === "object" ? (event.details as Record<string, unknown>) : {}
			for (const id of [details.runId, details.asyncId]) if (typeof id === "string" && id.trim()) registration.admitted.add(id.trim())
			return undefined
		})

		pi.on("session_shutdown", () => {
			current?.dispose?.()
			current = undefined
			starting = undefined
			generation++
			cache.clear()
		})
	}
}

export default createChildGatesExtension()
