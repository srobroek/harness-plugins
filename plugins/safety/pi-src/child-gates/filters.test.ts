import { describe, expect, test } from "bun:test"
import { applyFilter, type PackageEntries, packageFilter, sourceIdentity } from "./filters.ts"

const entries = (user: Record<string, unknown>, project: Record<string, unknown> = {}): PackageEntries => ({
	user: new Map(Object.entries(user)),
	project: new Map(Object.entries(project)),
})
const FILES = ["./extensions/safety.js", "./extensions/child-gates.js"]

describe("pi package filters", () => {
	test("an empty list drops everything", () => {
		expect(applyFilter(["./extensions/a.js", "./extensions/b.js"], [])).toEqual([])
	})

	test("plain globs select, ! and - exclude, + adds an exact path back", () => {
		const files = ["./extensions/a.js", "./extensions/b.js", "./_kit/prereqs.ts"]
		expect(applyFilter(files, ["extensions/*.js"])).toEqual(["extensions/a.js", "extensions/b.js"])
		expect(applyFilter(files, ["!extensions/b.js"])).toEqual(["extensions/a.js", "_kit/prereqs.ts"])
		expect(applyFilter(files, ["-_kit/prereqs.ts"])).toEqual(["extensions/a.js", "extensions/b.js"])
		expect(applyFilter(files, ["extensions/a.js", "+_kit/prereqs.ts"])).toEqual(["extensions/a.js", "_kit/prereqs.ts"])
		expect(applyFilter(files, ["**/*.ts"])).toEqual(["_kit/prereqs.ts"])
	})

	test("a pattern without a slash matches the basename, as pi does", () => {
		expect(applyFilter(FILES, ["!child-gates.js"])).toEqual(["extensions/safety.js"])
	})

	test("force-excludes apply last, whatever the order they are written in, as pi's applyPatterns does", () => {
		expect(applyFilter(FILES, ["-extensions/child-gates.js", "+extensions/child-gates.js"])).toEqual(["extensions/safety.js"])
		expect(applyFilter(FILES, ["+extensions/child-gates.js", "!child-gates.js"])).toEqual(["extensions/safety.js", "extensions/child-gates.js"])
		expect(applyFilter(FILES, ["+extensions/child-gates.js", "extensions/safety.js"])).toEqual(["extensions/safety.js", "extensions/child-gates.js"])
	})

	test("a settings entry matches a package by pi's identity", () => {
		expect(sourceIdentity("npm:cc-safety-net@2.8.3")).toBe("cc-safety-net")
		expect(sourceIdentity("npm:@srobroek/pi-safety")).toBe("@srobroek/pi-safety")
		expect(sourceIdentity("git:github.com/acme/gates@v1")).toBe("git:github.com/acme/gates")
		expect(sourceIdentity("https://github.com/acme/gates")).toBe("git:github.com/acme/gates")
	})

	test("a plain entry keeps everything", () => {
		expect(packageFilter(entries({ "@srobroek/pi-safety": "npm:@srobroek/pi-safety" }), "@srobroek/pi-safety", FILES)).toEqual({ filteredOff: false })
	})

	test("a filter that drops one of a package's extensions switches it off", () => {
		const user = entries({ "@srobroek/pi-safety": { source: "npm:@srobroek/pi-safety", extensions: ["!extensions/child-gates.js"] } })
		expect(packageFilter(user, "@srobroek/pi-safety", FILES)).toEqual({ filter: ["!extensions/child-gates.js"], filteredOff: true })
		expect(packageFilter(user, "@srobroek/pi-safety", ["./extensions/safety.js"]).filteredOff).toBe(false)
	})

	test("a package with no entry, autoload false, or unreadable settings counts as off", () => {
		expect(packageFilter(entries({}), "@srobroek/pi-safety", FILES).filteredOff).toBe(true)
		expect(packageFilter(entries({ "@srobroek/pi-safety": { source: "npm:@srobroek/pi-safety", autoload: false } }), "@srobroek/pi-safety", FILES).filteredOff).toBe(true)
		expect(packageFilter({ project: new Map() }, "@srobroek/pi-safety", FILES).filteredOff).toBe(true)
	})

	test("a project entry replaces the user entry, and one with autoload false narrows it", () => {
		const user = { "@srobroek/pi-safety": "npm:@srobroek/pi-safety" }
		expect(packageFilter(entries(user, { "@srobroek/pi-safety": { source: "npm:@srobroek/pi-safety", extensions: ["extensions/safety.js"] } }), "@srobroek/pi-safety", FILES).filteredOff).toBe(true)
		expect(
			packageFilter(entries(user, { "@srobroek/pi-safety": { source: "npm:@srobroek/pi-safety", autoload: false, extensions: ["!child-gates.js"] } }), "@srobroek/pi-safety", FILES)
				.filteredOff,
		).toBe(true)
		expect(packageFilter(entries(user, { "@srobroek/pi-safety": "npm:@srobroek/pi-safety" }), "@srobroek/pi-safety", FILES).filteredOff).toBe(false)
	})
})
