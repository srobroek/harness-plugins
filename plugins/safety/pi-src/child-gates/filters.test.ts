import { describe, expect, test } from "bun:test"
import { applyFilter, packageFilter, sourceIdentity } from "./filters.ts"

describe("pi package filters", () => {
	test("no extensions key keeps everything, an empty list drops everything", () => {
		expect(applyFilter(["./extensions/a.js", "./extensions/b.js"], [])).toEqual([])
		expect(packageFilter(new Map([["x", "npm:x"]]), "x", ["./a.js"])).toEqual({ filteredOff: false })
	})

	test("plain globs select, ! and - exclude, + adds an exact path back", () => {
		const files = ["./extensions/a.js", "./extensions/b.js", "./_kit/prereqs.ts"]
		expect(applyFilter(files, ["extensions/*.js"])).toEqual(["extensions/a.js", "extensions/b.js"])
		expect(applyFilter(files, ["!extensions/b.js"])).toEqual(["extensions/a.js", "_kit/prereqs.ts"])
		expect(applyFilter(files, ["-_kit/prereqs.ts"])).toEqual(["extensions/a.js", "extensions/b.js"])
		expect(applyFilter(files, ["extensions/a.js", "+_kit/prereqs.ts"])).toEqual(["extensions/a.js", "_kit/prereqs.ts"])
		expect(applyFilter(files, ["**/*.ts"])).toEqual(["_kit/prereqs.ts"])
	})

	test("a settings entry matches a package by pi's identity", () => {
		expect(sourceIdentity("npm:cc-safety-net@2.8.3")).toBe("cc-safety-net")
		expect(sourceIdentity("npm:@srobroek/pi-safety")).toBe("@srobroek/pi-safety")
		expect(sourceIdentity("git:github.com/acme/gates@v1")).toBe("git:github.com/acme/gates")
		expect(sourceIdentity("https://github.com/acme/gates")).toBe("git:github.com/acme/gates")
	})

	test("a filter that drops one of a package's extensions switches it off", () => {
		const entries = new Map<string, unknown>([["@srobroek/pi-safety", { source: "npm:@srobroek/pi-safety", extensions: ["!extensions/child-gates.js"] }]])
		expect(packageFilter(entries, "@srobroek/pi-safety", ["./extensions/safety.js", "./extensions/child-gates.js"])).toEqual({
			filter: ["!extensions/child-gates.js"],
			filteredOff: true,
		})
		expect(packageFilter(entries, "@srobroek/pi-safety", ["./extensions/safety.js"]).filteredOff).toBe(false)
	})
})
