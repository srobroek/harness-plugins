/**
 * Finds the pi-subagents that pi actually loaded, and its required child-extension registry.
 *
 * child-gates does not guess install directories. pi reports, for every tool, the extension file that registered it
 * (`pi.getAllTools()[].sourceInfo.path`). The package that owns the `subagent` and `subagent_launch` tools is the
 * pi-subagents in force; child-gates imports the `./required-child-extensions` export of that package. A candidate
 * that cannot be read is reported and the others are still tried.
 *
 * A child session trusts the snapshot it inherited. pi-subagents registers a child's launch tools from its inline factory
 * `pi-subagents:fanout-child`, which pi reports as `<inline:pi-subagents:fanout-child>` with no file. A launch from that
 * child uses the snapshot the child inherited, which pi-subagents forwards to every launch, so child-gates registers
 * nothing there. Any other source with no file, and a mix of the inline source with a file source, stays refused.
 */

import { readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { supportsPlacementAdmission } from "./admission.ts"

/** The tools that start a child from a tool call; pi-subagents registers both. */
export const LAUNCH_TOOLS: readonly string[] = ["subagent", "subagent_launch"]

/** One tool as `pi.getAllTools()` reports it; only the provenance matters here. */
export type ToolInfo = { name: string; sourceInfo?: { path?: string; baseDir?: string } }

/** A problem that keeps the gates out of force. `package` and `reason` name no host path, so they may travel. */
export type GateProblem = { package: string; reason: string }

export type RegistrationInput = {
	sessionId: string
	extensions: readonly { id: string; path: string }[]
	requireForAllRunners?: boolean
	admitPlacement?: unknown
}
export type RegisterRequiredChildExtensions = (input: RegistrationInput) => { dispose(): void }

/** One pi-subagents registration API. `id` is the real path of its module, so two spellings of one module are one. */
export type RequiredChildExtensionsApi = { id: string; register: RegisterRequiredChildExtensions; admitsPlacements: boolean }

/** What discovery found: the APIs to register with, and the problems that keep the gates out of force. */
export type Discovery = {
	apis: RequiredChildExtensionsApi[]
	problems: GateProblem[]
	launchToolsFound: boolean
	/** Every launch tool comes from pi-subagents' child factory: the session's launches use the snapshot it inherited. */
	inheritedSnapshot?: boolean
}

const PI_SUBAGENTS = "pi-subagents"
/** The source pi reports for the launch tools pi-subagents gives a child session. */
export const FANOUT_CHILD_SOURCE = "<inline:pi-subagents:fanout-child>"
/** Why a child session whose launch tools come from both the child factory and a file is refused. */
export const MIXED_SOURCES_REASON =
	"pi reports launch tools from both pi-subagents' child factory and a file, so child-gates cannot tell which gates a launch uses"
const MAX_DEPTH = 6

/** The nearest directory at or above `file`'s directory that holds a package.json, or undefined. */
async function packageRootOf(file: string): Promise<string | undefined> {
	let dir = path.dirname(path.resolve(file))
	for (let depth = 0; depth < MAX_DEPTH; depth++) {
		try {
			if ((await stat(path.join(dir, "package.json"))).isFile()) return dir
		} catch {
			// keep walking up
		}
		const parent = path.dirname(dir)
		if (parent === dir) return undefined
		dir = parent
	}
	return undefined
}

/** Loads the registration API that the package at `root` exports. Throws a path-free reason. */
async function loadApi(root: string): Promise<RequiredChildExtensionsApi> {
	let manifest: { exports?: Record<string, { default?: string } | string> }
	try {
		manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
	} catch {
		throw new Error("its package.json cannot be read")
	}
	const entry = manifest.exports?.["./required-child-extensions"]
	const exportPath = typeof entry === "string" ? entry : entry?.default
	if (typeof exportPath !== "string") throw new Error("it does not export ./required-child-extensions")
	let modulePath: string
	try {
		modulePath = await realpath(path.resolve(root, exportPath))
		if (!(await stat(modulePath)).isFile()) throw new Error("not a file")
	} catch {
		throw new Error("its required-child-extensions export is not a file")
	}
	let api: Record<string, unknown>
	try {
		api = await import(modulePath)
	} catch {
		throw new Error("its required-child-extensions export cannot be imported")
	}
	if (typeof api.registerRequiredChildExtensions !== "function") throw new Error("its export has no registerRequiredChildExtensions function")
	return { id: modulePath, register: api.registerRequiredChildExtensions as RegisterRequiredChildExtensions, admitsPlacements: supportsPlacementAdmission(api) }
}

/**
 * Whether `a` and `b` write to one registry. Each pi-subagents copy keeps its registry on `globalThis`, so two
 * modules can share one. The test uses only the public API: a throwaway session registered through `a` is refused
 * as already registered through `b` exactly when they share it. Undefined when `b` fails for another reason.
 */
export function sameRegistry(a: RequiredChildExtensionsApi, b: RequiredChildExtensionsApi): boolean | undefined {
	const sessionId = `child-gates-registry-probe-${process.pid}-${Math.random().toString(36).slice(2)}`
	const probe = a.register({ sessionId, extensions: [] })
	try {
		b.register({ sessionId, extensions: [] }).dispose()
		return false
	} catch (error) {
		return /already registered/.test(error instanceof Error ? error.message : String(error)) ? true : undefined
	} finally {
		probe.dispose()
	}
}

/**
 * The registration APIs of the pi-subagents that registered the launch tools in `tools`, one per registry. Each
 * distinct module is loaded once, and a module that shares a registry with one already kept is dropped. A tool whose
 * source child-gates cannot place, or a package that cannot be loaded or probed, is a problem; the other candidates
 * are still loaded.
 */
export async function discoverRegistries(tools: readonly ToolInfo[]): Promise<Discovery> {
	const launchTools = tools.filter((tool) => LAUNCH_TOOLS.includes(tool.name))
	const inline = launchTools.filter((tool) => tool.sourceInfo?.path === FANOUT_CHILD_SOURCE)
	if (launchTools.length > 0 && inline.length === launchTools.length) return { apis: [], problems: [], launchToolsFound: true, inheritedSnapshot: true }
	const problems: GateProblem[] = inline.length > 0 ? [{ package: PI_SUBAGENTS, reason: MIXED_SOURCES_REASON }] : []
	const roots = new Map<string, string>()
	for (const tool of launchTools) {
		const source = tool.sourceInfo?.path
		if (source === FANOUT_CHILD_SOURCE) continue
		if (typeof source !== "string" || !path.isAbsolute(source)) {
			problems.push({ package: PI_SUBAGENTS, reason: `pi does not report which file registered the ${tool.name} tool` })
			continue
		}
		const root = await packageRootOf(source)
		if (root === undefined) {
			problems.push({ package: PI_SUBAGENTS, reason: `the file that registered the ${tool.name} tool is in no package` })
			continue
		}
		const real = await realpath(root).catch(() => root)
		if (!roots.has(real)) roots.set(real, tool.name)
	}
	const apis: RequiredChildExtensionsApi[] = []
	for (const [root, toolName] of roots) {
		let api: RequiredChildExtensionsApi
		try {
			api = await loadApi(root)
		} catch (error) {
			problems.push({ package: PI_SUBAGENTS, reason: `the package that registered the ${toolName} tool offers no usable registry: ${error instanceof Error ? error.message : String(error)}` })
			continue
		}
		if (apis.some((known) => known.id === api.id)) continue
		try {
			const shared = apis.map((known) => sameRegistry(known, api))
			if (shared.includes(undefined)) {
				problems.push({ package: PI_SUBAGENTS, reason: `child-gates cannot tell whether the registry of the ${toolName} tool's package is one it already registers with` })
				continue
			}
			if (!shared.includes(true)) apis.push(api)
		} catch {
			problems.push({ package: PI_SUBAGENTS, reason: `the registry of the ${toolName} tool's package cannot be probed` })
		}
	}
	if (launchTools.length > 0 && apis.length === 0 && problems.length === 0) problems.push({ package: PI_SUBAGENTS, reason: "no registry was found" })
	return { apis, problems, launchToolsFound: launchTools.length > 0 }
}
