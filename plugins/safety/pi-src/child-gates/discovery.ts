/**
 * Finds the pi-subagents that pi actually loaded, and its required child-extension registry.
 *
 * child-gates does not guess install directories. pi reports, for every tool, the extension file that registered it
 * (`pi.getAllTools()[].sourceInfo.path`). The package that owns the `subagent` and `subagent_launch` tools is the
 * pi-subagents in force; child-gates imports the `./required-child-extensions` export of that package. A candidate
 * that cannot be read is reported and the others are still tried.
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
	requireForAllRunners: true
	admitPlacement?: unknown
}
export type RegisterRequiredChildExtensions = (input: RegistrationInput) => { dispose(): void }

/** One pi-subagents registration API. `id` is the real path of its module, so two spellings of one module are one. */
export type RequiredChildExtensionsApi = { id: string; register: RegisterRequiredChildExtensions; admitsPlacements: boolean }

/** What discovery found: the APIs to register with, and the problems that keep the gates out of force. */
export type Discovery = { apis: RequiredChildExtensionsApi[]; problems: GateProblem[]; launchToolsFound: boolean }

const PI_SUBAGENTS = "pi-subagents"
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
 * The registration APIs of the pi-subagents that registered the launch tools in `tools`. Each distinct module is
 * loaded once. A tool whose source child-gates cannot place, or a package that cannot be loaded, is a problem; the
 * other candidates are still loaded.
 */
export async function discoverRegistries(tools: readonly ToolInfo[]): Promise<Discovery> {
	const launchTools = tools.filter((tool) => LAUNCH_TOOLS.includes(tool.name))
	const problems: GateProblem[] = []
	const roots = new Map<string, string>()
	for (const tool of launchTools) {
		const source = tool.sourceInfo?.path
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
		try {
			const api = await loadApi(root)
			if (!apis.some((known) => known.id === api.id)) apis.push(api)
		} catch (error) {
			problems.push({ package: PI_SUBAGENTS, reason: `the package that registered the ${toolName} tool offers no usable registry: ${error instanceof Error ? error.message : String(error)}` })
		}
	}
	if (launchTools.length > 0 && apis.length === 0 && problems.length === 0) problems.push({ package: PI_SUBAGENTS, reason: "no registry was found" })
	return { apis, problems, launchToolsFound: launchTools.length > 0 }
}
