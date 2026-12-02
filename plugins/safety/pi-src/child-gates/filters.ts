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

/** The entries of `extensions` (manifest paths) that `filter` keeps. */
export function applyFilter(extensions: readonly string[], filter: readonly string[]): string[] {
	const files = extensions.map(normalize)
	if (filter.length === 0) return []
	const plain = filter.filter((pattern) => !/^[!+-]/.test(pattern))
	let kept = new Set(plain.length > 0 ? files.filter((file) => plain.some((pattern) => globRegex(normalize(pattern)).test(file))) : files)
	for (const pattern of filter) {
		const rest = normalize(pattern.slice(1))
		if (pattern.startsWith("!")) kept = new Set([...kept].filter((file) => !globRegex(rest).test(file)))
		else if (pattern.startsWith("-")) kept.delete(rest)
		else if (pattern.startsWith("+") && files.includes(rest)) kept.add(rest)
	}
	return files.filter((file) => kept.has(file))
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

/** The `packages` entries of the user settings in `agentDir`, keyed by identity; empty when the file is unusable. */
export function readPackageEntries(agentDir: string): Map<string, unknown> {
	const entries = new Map<string, unknown>()
	let settings: unknown
	try {
		settings = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8").replace(/^\uFEFF/, ""))
	} catch {
		return entries
	}
	const packages = isObject(settings) && Array.isArray(settings.packages) ? settings.packages : []
	for (const entry of packages) {
		const source = typeof entry === "string" ? entry : isObject(entry) && typeof entry.source === "string" ? entry.source : undefined
		const identity = source === undefined ? undefined : sourceIdentity(source)
		if (identity !== undefined) entries.set(identity, entry)
	}
	return entries
}

/** The filter the settings put on package `name`, and whether it drops any of the package's `extensions`. */
export function packageFilter(entries: ReadonlyMap<string, unknown>, name: string, extensions: readonly string[]): PackageFilter {
	const identity = sourceIdentity(name)
	const entry = identity === undefined ? undefined : entries.get(identity)
	if (!isObject(entry) || entry.extensions === undefined) return { filteredOff: false }
	const filter = Array.isArray(entry.extensions) ? entry.extensions.filter((item): item is string => typeof item === "string") : []
	return { filter, filteredOff: applyFilter(extensions, filter).length < extensions.length }
}
