/**
 * Finds the pi-subagents that pi actually loaded, and its required child-extension registry.
 *
 * child-gates does not guess install directories. pi reports, for every tool, the extension file that registered it
 * (`pi.getAllTools()[].sourceInfo.path`). The package that owns the `subagent` and `subagent_launch` tools is the
 * pi-subagents in force; child-gates imports the `./required-child-extensions` export of that package. A candidate
 * that cannot be read is reported and the others are still tried.
 *
 * A child session is the exception. pi-subagents starts a child in its own process through pi's SDK and registers the
 * child's launch tools from an inline extension factory named `pi-subagents:fanout-child`, which pi reports with the
 * synthetic path `<inline:pi-subagents:fanout-child>` and no file. Only for that source, child-gates falls back to the
 * pi-subagents packages this process is proven to have loaded: those a child-gates instance in this process already
 * found from a reported file, and those whose files the process was started with (pi-subagents' background runner
 * starts `pi --extension <pi-subagents>/…/binary-bootstrap.js` or node on its runner script). With neither, it fails
 * closed.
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
	requireForAllRunners?: true
	admitPlacement?: unknown
}
export type RegisterRequiredChildExtensions = (input: RegistrationInput) => { dispose(): void }

/** One pi-subagents registration API. `id` is the real path of its module, so two spellings of one module are one. */
export type RequiredChildExtensionsApi = { id: string; register: RegisterRequiredChildExtensions; admitsPlacements: boolean }

/** What discovery found: the APIs to register with, and the problems that keep the gates out of force. */
export type Discovery = { apis: RequiredChildExtensionsApi[]; problems: GateProblem[]; launchToolsFound: boolean }

const PI_SUBAGENTS = "pi-subagents"
const MAX_DEPTH = 6
/** pi names an inline factory's extension `<inline:NAME>`; pi-subagents names the factories it gives a child `pi-subagents:*`. */
const PI_SUBAGENTS_INLINE = "<inline:pi-subagents:"

/** The pi-subagents package roots this process has proven loaded, shared by every child-gates copy in the process. */
export type LoadedPackages = { add(root: string): void; roots(): readonly string[] }

const LOADED_KEY = Symbol.for("srobroek.safety.child-gates.loaded-pi-subagents.v1")

/**
 * The process-wide record of proven pi-subagents roots. pi loads each session's extensions without a module cache,
 * so a child's child-gates is a new module; `globalThis` is what it shares with the parent's copy.
 */
export function processLoadedPackages(): LoadedPackages {
	const store = globalThis as Record<symbol, unknown>
	const existing = store[LOADED_KEY]
	const roots = existing instanceof Set ? (existing as Set<string>) : new Set<string>()
	store[LOADED_KEY] = roots
	return { add: (root) => void roots.add(root), roots: () => [...roots] }
}

export type DiscoveryOptions = {
	/** Where proven roots are recorded and read; defaults to the process-wide record. */
	loaded?: LoadedPackages
	/** The process's command line; defaults to `process.argv`. */
	argv?: readonly string[]
}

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

/** Whether the package at `root` is pi-subagents by its manifest. */
async function isPiSubagents(root: string): Promise<boolean> {
	try {
		return JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))?.name === PI_SUBAGENTS
	} catch {
		return false
	}
}

/** The real roots of the pi-subagents packages that own a file named on the command line, as a value or `--flag=value`. */
async function argvPackageRoots(argv: readonly string[]): Promise<string[]> {
	const roots: string[] = []
	for (const arg of argv) {
		const value = arg.startsWith("-") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg
		if (!path.isAbsolute(value)) continue
		try {
			if (!(await stat(value)).isFile()) continue
		} catch {
			continue
		}
		const root = await packageRootOf(value)
		if (root !== undefined) roots.push(root)
	}
	return roots
}

/** The real roots of the pi-subagents packages this process is proven to have loaded, deduplicated. */
async function loadedPiSubagentsRoots(loaded: LoadedPackages, argv: readonly string[]): Promise<string[]> {
	const found = new Set<string>()
	for (const root of [...loaded.roots(), ...(await argvPackageRoots(argv))]) {
		const real = await realpath(root).catch(() => undefined)
		if (real !== undefined && !found.has(real) && (await isPiSubagents(real))) found.add(real)
	}
	return [...found]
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
 * are still loaded. A launch tool that pi-subagents registered inline in a child resolves to the pi-subagents
 * packages this process is proven to have loaded (see the module comment); a package found from a reported file is
 * recorded as proven once its registry loads.
 */
export async function discoverRegistries(tools: readonly ToolInfo[], { loaded = processLoadedPackages(), argv = process.argv }: DiscoveryOptions = {}): Promise<Discovery> {
	const launchTools = tools.filter((tool) => LAUNCH_TOOLS.includes(tool.name))
	const problems: GateProblem[] = []
	const roots = new Map<string, string>()
	const reported = new Set<string>()
	let inline: string[] | undefined
	for (const tool of launchTools) {
		const source = tool.sourceInfo?.path
		if (typeof source === "string" && source.startsWith(PI_SUBAGENTS_INLINE)) {
			inline ??= await loadedPiSubagentsRoots(loaded, argv)
			if (inline.length === 0) {
				problems.push({ package: PI_SUBAGENTS, reason: `pi reports the ${tool.name} tool as registered inline by pi-subagents, and this process has loaded no pi-subagents package child-gates can find` })
				continue
			}
			for (const root of inline) if (!roots.has(root)) roots.set(root, tool.name)
			continue
		}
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
		reported.add(real)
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
		if (reported.has(root)) loaded.add(root)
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
