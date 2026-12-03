/**
 * pi's package filters: the object form of a `packages` entry in the user settings narrows which of a package's
 * extensions load (`{ "source": "npm:x", "extensions": ["extensions/*.js", "!extensions/old.js"] }`). child-gates
 * reads the filter for each gate package, so a machine whose user settings switch a gate off does not attest.
 *
 * The semantics follow pi's packages documentation (pi 1.6): without an `extensions` key everything the manifest lists
 * loads; `[]` loads none; a plain pattern selects glob matches; `!pattern` excludes glob matches; `+path` includes one
 * exact path; `-path` excludes one exact path.
 */

import { readFileSync } from "node:fs"
import path from "node:path"
import { gitInstallParts, isGitSource } from "./registration.ts"

export type PackageFilter = { filter?: string[]; filteredOff: boolean }

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const normalize = (file: string) => file.replace(/^\.\//, "")

/** A glob as a regular expression: `**` crosses directories, `*` and `?` do not. */
function globRegex(glob: string): RegExp {
	let source = ""
	for (let index = 0; index < glob.length; index++) {
		const char = glob[index] as string
		if (char === "*" && glob[index + 1] === "*") {
			source += ".*"
			index++
		} else if (char === "*") source += "[^/]*"
		else if (char === "?") source += "[^/]"
		else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&")
	}
	return new RegExp(`^${source}$`)
}

/** Whether `pattern` matches `file`: as a path glob, or, when it has no `/`, against the file's basename as pi does. */
function matches(pattern: string, file: string): boolean {
	const glob = normalize(pattern)
	return globRegex(glob).test(file) || (!glob.includes("/") && globRegex(glob).test(path.posix.basename(file)))
}

/**
 * The entries of `extensions` (manifest paths) that `filter` keeps, in pi's order (`applyPatterns`): plain patterns
 * select (all when there are none), then `!` patterns exclude, then `+` paths add back, and `-` paths exclude last.
 */
export function applyFilter(extensions: readonly string[], filter: readonly string[]): string[] {
	const files = extensions.map(normalize)
	if (filter.length === 0) return []
	const of = (prefix: string) => filter.filter((pattern) => pattern.startsWith(prefix)).map((pattern) => pattern.slice(1))
	const plain = filter.filter((pattern) => !/^[!+-]/.test(pattern))
	const excludes = of("!")
	const forceIncludes = of("+").map(normalize)
	const forceExcludes = of("-").map(normalize)
	let kept = plain.length > 0 ? files.filter((file) => plain.some((pattern) => matches(pattern, file))) : [...files]
	kept = kept.filter((file) => !excludes.some((pattern) => matches(pattern, file)))
	for (const file of files) if (!kept.includes(file) && forceIncludes.includes(file)) kept.push(file)
	kept = kept.filter((file) => !forceExcludes.includes(file))
	return files.filter((file) => kept.includes(file))
}

/** pi's identity of a source: an npm package by name, a git package by repository without the ref. */
export function sourceIdentity(source: string): string | undefined {
	if (isGitSource(source) || /^git@/.test(source)) {
		const parts = gitInstallParts(source.startsWith("git@") ? `git:${source}` : source)
		return parts === undefined ? undefined : `git:${parts.join("/")}`
	}
	const name = source.startsWith("npm:") ? source.slice(4) : source
	const at = name.indexOf("@", 1)
	return at > 0 ? name.slice(0, at) : name
}

/** The `packages` entries of one settings file, keyed by identity; undefined when the file exists but is unusable. */
function readEntries(file: string): Map<string, unknown> | undefined {
	const entries = new Map<string, unknown>()
	let settings: unknown
	try {
		settings = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
	} catch (error) {
		return isObject(error) && error.code === "ENOENT" ? entries : undefined
	}
	if (!isObject(settings)) return undefined
	if (settings.packages !== undefined && !Array.isArray(settings.packages)) return undefined
	for (const entry of (settings.packages as unknown[] | undefined) ?? []) {
		const source = typeof entry === "string" ? entry : isObject(entry) && typeof entry.source === "string" ? entry.source : undefined
		const identity = source === undefined ? undefined : sourceIdentity(source)
		if (identity !== undefined) entries.set(identity, entry)
	}
	return entries
}

/** The package entries pi applies in a launch context: the user settings, and the project's when `cwd` names one. */
export type PackageEntries = { user?: Map<string, unknown>; project?: Map<string, unknown> }

/** Reads the user settings in `agentDir` and, when `projectDir` is given, that project's `.pi/settings.json`. */
export function readPackageEntries(agentDir: string, projectDir?: string): PackageEntries {
	const user = readEntries(path.join(agentDir, "settings.json"))
	const project = projectDir === undefined ? new Map<string, unknown>() : readEntries(path.join(projectDir, ".pi", "settings.json"))
	return { ...(user ? { user } : {}), ...(project ? { project } : {}) }
}

/** What one entry keeps of `extensions`, or undefined when the entry loads nothing (no entry, or `autoload: false`). */
function entryKeeps(entry: unknown, extensions: readonly string[]): { kept: string[]; filter?: string[] } | undefined {
	if (entry === undefined) return undefined
	if (typeof entry === "string") return { kept: extensions.map(normalize) }
	if (!isObject(entry) || entry.autoload === false) return undefined
	if (entry.extensions === undefined) return { kept: extensions.map(normalize) }
	const filter = Array.isArray(entry.extensions) ? entry.extensions.filter((item): item is string => typeof item === "string") : []
	return { kept: applyFilter(extensions, filter), filter }
}

/**
 * The filter pi puts on package `name`, and whether it drops any of the package's `extensions`. A package pi does
 * not load counts as filtered off: no entry in the user settings, `autoload: false`, or an unreadable settings file.
 * A project entry replaces the user entry; one with `autoload: false` narrows it.
 */
export function packageFilter(entries: PackageEntries, name: string, extensions: readonly string[]): PackageFilter {
	const identity = sourceIdentity(name)
	if (identity === undefined || entries.user === undefined || entries.project === undefined) return { filteredOff: true }
	const projectEntry = entries.project.get(identity)
	const userKeeps = entryKeeps(entries.user.get(identity), extensions)
	let result = userKeeps
	if (projectEntry !== undefined) {
		const narrowing = isObject(projectEntry) && projectEntry.autoload === false
		const projectKeeps = entryKeeps(narrowing ? { ...projectEntry, autoload: true } : projectEntry, extensions)
		result = narrowing
			? userKeeps && projectKeeps
				? { kept: userKeeps.kept.filter((file) => projectKeeps.kept.includes(file)), filter: [...(userKeeps.filter ?? []), ...(projectKeeps.filter ?? [])] }
				: undefined
			: projectKeeps
	}
	if (result === undefined) return { filteredOff: true }
	return { ...(result.filter ? { filter: result.filter } : {}), filteredOff: result.kept.length < extensions.length }
}
