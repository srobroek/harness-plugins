import { describe, expect, test } from "bun:test"
import {
	AttestationCache,
	attestMachine,
	buildGatePlan,
	CHILD_GATES_MISSING_EXIT,
	compareSemver,
	diffGatePlans,
	type GatePlan,
	type GatePlanPackage,
	type MachineResolver,
	type MachineTransport,
	parseGatePlan,
	parseSemver,
	probeRemotePlan,
	updateHint,
} from "./attestation.ts"
import type { PackageReader } from "./registration.ts"

/** A 64-hex-digit sha256 made of one repeated digit. */
const H = (digit: string) => digit.repeat(64)

const plan = (packages: GatePlan["packages"], extra: Partial<GatePlan> = {}): GatePlan => ({
	version: 2,
	childGates: true,
	packages,
	missingPackages: [],
	brokenPackages: [],
	problemCount: 0,
	...extra,
})

const pkg = (name: string, extra: Partial<GatePlanPackage> = {}): GatePlanPackage => ({ name, extensions: [{ id: `${name}-0`, sha256: H("0") }], filteredOff: false, ...extra })
const SAFETY = pkg("@srobroek/pi-safety", { version: "3.1.0", extensions: [{ id: "cg-a-0", sha256: H("a") }, { id: "cg-a-1", sha256: H("b") }] })
const NET = pkg("cc-safety-net", { version: "2.9.0", extensions: [{ id: "cg-b-0", sha256: H("c") }] })
const GATES = pkg("git:github.com/acme/gates", { commit: "1".repeat(40), extensions: [{ id: "cg-g-0", sha256: H("d") }] })
const LOCAL = plan([SAFETY, NET])

const reasons = (local: GatePlan, remote: GatePlan, isAncestor?: Parameters<typeof diffGatePlans>[2]) =>
	diffGatePlans(local, remote, isAncestor).map((difference) => `${difference.package}: ${difference.reason}`)

/** A transport that answers with `answer` printed as JSON. */
const answering =
	(answer: GatePlan | string, exitCode = 0): MachineTransport =>
	async () => ({ exitCode, stdout: typeof answer === "string" ? answer : `${JSON.stringify(answer)}\n` })

describe("the gate plan", () => {
	test("lists each registered package with its version, the sha256 of each extension it registered, and its filter", () => {
		const reader: PackageReader = (name) =>
			name === "gates" ? { piExtensions: ["./a.ts", "./b.ts"], version: "1.2.3", resolveExtension: (extension) => `/pkg${extension.slice(1)}` } : undefined
		const registration = { extensions: [{ id: "cg-g-1", path: "/pkg/b.ts" }], registeredPackages: ["gates"], missingPackages: ["other"], brokenPackages: [], retiredPackages: [], retiredState: { listed: [], installed: [] } }
		const built = buildGatePlan(reader, registration, {
			problemCount: 0,
			hash: (file) => (file === "/pkg/b.ts" ? H("b") : H("0")),
			filterOf: (_name, extensions) => ({ filter: ["!a.ts"], filteredOff: extensions.includes("./a.ts") }),
			childGates: false,
		})
		expect(built).toEqual(
			plan([pkg("gates", { version: "1.2.3", extensions: [{ id: "cg-g-1", sha256: H("b") }], filter: ["!a.ts"], filteredOff: true })], { missingPackages: ["other"], childGates: false }),
		)
		expect(JSON.stringify(built)).not.toContain("/pkg")
	})

	test("parses a printed plan", () => {
		expect(parseGatePlan(JSON.stringify(LOCAL))).toEqual(LOCAL)
	})

	test.each([
		["not JSON", "not json"],
		["another plan version", JSON.stringify({ ...LOCAL, version: 1 })],
		["no childGates flag", JSON.stringify({ ...LOCAL, childGates: "yes" })],
		["a duplicate package", JSON.stringify(plan([SAFETY, SAFETY]))],
		["a package without extensions", JSON.stringify(plan([{ ...SAFETY, extensions: [] }]))],
		["a duplicate extension id", JSON.stringify(plan([{ ...NET, extensions: [NET.extensions[0] as never, NET.extensions[0] as never] }]))],
		["a sha256 that is not 64 hex digits", JSON.stringify(plan([{ ...NET, extensions: [{ id: "x", sha256: "cc" }] }]))],
		["a version that is not semver", JSON.stringify(plan([{ ...NET, version: "latest" }]))],
		["a short commit", JSON.stringify(plan([{ ...GATES, commit: "abc" }]))],
		["neither version nor commit", JSON.stringify(plan([{ ...NET, version: undefined }]))],
		["both version and commit", JSON.stringify(plan([{ ...NET, commit: "1".repeat(40) }]))],
	])("rejects %s", (_name, text) => {
		expect(parseGatePlan(text)).toBeUndefined()
	})
})

describe("semver", () => {
	const order = (a: string, b: string) => Math.sign(compareSemver(parseSemver(a) as never, parseSemver(b) as never))

	test("orders versions, a pre-release before its release", () => {
		expect(order("3.1.0", "3.0.9")).toBe(1)
		expect(order("3.1.0-rc.1", "3.1.0")).toBe(-1)
		expect(order("3.1.0", "3.1.0")).toBe(0)
		expect(parseSemver("latest")).toBeUndefined()
	})

	test("compares numeric pre-release identifiers by value", () => {
		expect(order("1.0.0-rc.2", "1.0.0-rc.10")).toBe(-1)
		expect(order("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1)
		expect(order("1.0.0-1", "1.0.0-alpha")).toBe(-1)
	})
})

describe("the plan diff", () => {
	test("an equal plan passes", () => {
		expect(reasons(LOCAL, plan([NET, SAFETY]))).toEqual([])
	})

	test("a remote plan with more packages passes", () => {
		expect(reasons(LOCAL, plan([SAFETY, NET, pkg("@acme/extra", { version: "1.0.0" })]))).toEqual([])
	})

	test("a newer version within the same major passes when it registers every local gate", () => {
		expect(reasons(LOCAL, plan([{ ...SAFETY, version: "3.2.0", extensions: [{ id: "cg-a-0", sha256: H("e") }, { id: "cg-a-1", sha256: H("f") }] }, NET]))).toEqual([])
	})

	test("a newer version that drops a gate fails", () => {
		expect(reasons(LOCAL, plan([{ ...SAFETY, version: "3.2.0", extensions: [{ id: "cg-a-0", sha256: H("e") }] }, NET]))).toEqual([
			"@srobroek/pi-safety: extension cg-a-1 is missing there",
		])
	})

	test("a missing package fails", () => {
		expect(reasons(LOCAL, plan([SAFETY]))).toEqual(["cc-safety-net: not installed there"])
	})

	test("an older version fails", () => {
		expect(reasons(LOCAL, plan([{ ...SAFETY, version: "3.0.4" }, NET]))).toEqual(["@srobroek/pi-safety: older there (here 3.1.0, there 3.0.4)"])
	})

	test("a different major fails, whichever side is ahead", () => {
		expect(reasons(LOCAL, plan([{ ...SAFETY, version: "4.0.0" }, NET]))).toEqual(["@srobroek/pi-safety: different major version (here 3.1.0, there 4.0.0)"])
		expect(diffGatePlans(LOCAL, plan([{ ...SAFETY, version: "4.0.0" }, NET]))[0]?.behind).toBe("home")
		expect(diffGatePlans(LOCAL, plan([{ ...SAFETY, version: "2.9.0" }, NET]))[0]?.behind).toBe("remote")
	})

	test("at an equal version a different hash or a missing extension fails", () => {
		const remote = plan([{ ...SAFETY, extensions: [{ id: "cg-a-0", sha256: H("f") }] }, NET])
		expect(reasons(LOCAL, remote)).toEqual(["@srobroek/pi-safety: extension cg-a-0 sha256 differs at the same version", "@srobroek/pi-safety: extension cg-a-1 is missing there"])
	})

	test("a package filtered off by the remote settings fails", () => {
		expect(reasons(LOCAL, plan([{ ...SAFETY, filteredOff: true }, NET]))).toEqual(["@srobroek/pi-safety: filtered off by that machine's package settings"])
	})

	test("a remote whose own gates are not in force fails", () => {
		expect(reasons(LOCAL, plan([SAFETY, NET], { problemCount: 1, brokenPackages: ["@acme/x"] }))).toEqual([
			"child-gates: its child gates are not in force there",
			"@acme/x: broken there",
		])
	})

	test("a remote where child-gates is not enabled fails", () => {
		expect(reasons(LOCAL, plan([SAFETY, NET], { childGates: false }))).toEqual(["child-gates: child-gates is not enabled there"])
	})

	test("a local package with neither a version nor a proven commit fails", () => {
		const unproven = pkg("git:github.com/acme/gates")
		expect(reasons(plan([unproven]), plan([unproven]))).toEqual(["git:github.com/acme/gates: no proven version or commit here"])
	})

	describe("a git package", () => {
		const local = plan([GATES])
		const newer = "2".repeat(40)

		test("the same commit passes, and its hashes count", () => {
			expect(reasons(local, plan([GATES]))).toEqual([])
			expect(reasons(local, plan([{ ...GATES, extensions: [{ id: "cg-g-0", sha256: H("9") }] }]))).toEqual(["git:github.com/acme/gates: extension cg-g-0 sha256 differs at the same version"])
		})

		test("a commit that descends from this one passes", () => {
			const isAncestor = (_name: string, ancestor: string, descendant: string) => ancestor === GATES.commit && descendant === newer
			expect(reasons(local, plan([{ ...GATES, commit: newer }]), isAncestor)).toEqual([])
		})

		test("an older commit fails and names the remote as behind", () => {
			const isAncestor = (_name: string, ancestor: string, descendant: string) => ancestor === newer && descendant === GATES.commit
			const differences = diffGatePlans(local, plan([{ ...GATES, commit: newer }]), isAncestor)
			expect(differences.map((difference) => difference.reason)).toEqual(["older commit there (here 111111111111, there 222222222222)"])
			expect(differences[0]?.behind).toBe("remote")
		})

		test("a commit whose descent cannot be proven fails", () => {
			expect(reasons(local, plan([{ ...GATES, commit: newer }]), () => undefined)).toEqual([
				"git:github.com/acme/gates: commit differs and does not provably descend from this one (here 111111111111, there 222222222222)",
			])
		})
	})
})

describe("refusal hints", () => {
	test("a remote that is behind gets the doctor and update hint, a home that is behind gets the local one", () => {
		expect(updateHint("box", [{ package: "x", reason: "r", behind: "remote" }])).toBe("run `remote-workers doctor box --fix` or `pi update --extensions` on that host")
		expect(updateHint("box", [{ package: "x", reason: "r", behind: "home" }])).toBe("run `pi update --extensions` here, then `/reload`")
		expect(updateHint("box", [{ package: "x", reason: "r" }])).toBeUndefined()
	})
})

describe("the remote probe fails closed", () => {
	test("a matching answer returns the plan", async () => {
		expect(await probeRemotePlan(answering(LOCAL), "box")).toEqual({ ok: true, plan: LOCAL })
	})

	test("a machine that does not answer in time", async () => {
		let aborted = false
		const hanging: MachineTransport = (_machine, signal) =>
			new Promise((resolve) => {
				signal.addEventListener("abort", () => {
					aborted = true
					resolve({ exitCode: null, stdout: "" })
				})
			})
		expect(await probeRemotePlan(hanging, "box", 20)).toEqual({ ok: false, reason: "machine 'box' did not report its gate plan within 1 s" })
		expect(aborted).toBe(true)
	})

	test("an unreachable machine, without leaking the transport's error", async () => {
		expect(await probeRemotePlan(answering("", 255), "box")).toEqual({ ok: false, reason: "machine 'box' is unreachable or could not run child-gates (exit 255)" })
		const throwing: MachineTransport = async () => {
			throw new Error("spawn /secret/path/ssh ENOENT")
		}
		expect(await probeRemotePlan(throwing, "box")).toEqual({ ok: false, reason: "machine 'box' is unreachable or could not run child-gates (transport error)" })
	})

	test("a machine without child-gates", async () => {
		expect(await probeRemotePlan(answering("", CHILD_GATES_MISSING_EXIT), "box")).toEqual({ ok: false, reason: "child-gates is not installed on machine 'box'", behind: "remote" })
	})

	test("an answer that is not a gate plan", async () => {
		expect((await probeRemotePlan(answering("node: not found"), "box")).ok).toBe(false)
	})
})

describe("attestation", () => {
	const clock = () => {
		let now = 0
		return {
			now: () => now,
			advance: (ms: number) => {
				now += ms
			},
		}
	}
	const counting = (answer: () => GatePlan) => {
		const state = { asked: 0, targets: [] as string[] }
		const transport: MachineTransport = async (resolved) => {
			state.asked++
			state.targets.push(resolved.target)
			return { exitCode: 0, stdout: JSON.stringify(answer()) }
		}
		return { transport, state }
	}

	test("a pass is kept for ten minutes, then the machine is asked again", async () => {
		const time = clock()
		const cache = new AttestationCache(undefined, time.now)
		const { transport, state } = counting(() => LOCAL)
		expect(await attestMachine({ machine: "box", local: LOCAL, transport, cache })).toEqual({ attested: true, cached: false })
		time.advance(10 * 60_000 - 1)
		expect(await attestMachine({ machine: "box", local: LOCAL, transport, cache })).toEqual({ attested: true, cached: true })
		time.advance(1)
		expect(await attestMachine({ machine: "box", local: LOCAL, transport, cache })).toEqual({ attested: true, cached: false })
		expect(state.asked).toBe(2)
	})

	test("a label remapped to another host is probed again, at the new host", async () => {
		const cache = new AttestationCache()
		const { transport, state } = counting(() => LOCAL)
		let host = "one.example"
		const resolve: MachineResolver = async (machine) => ({ ok: true, resolved: { machine, identity: `herdr:${host}`, target: host } })
		await attestMachine({ machine: "box", local: LOCAL, transport, cache, resolve })
		host = "two.example"
		expect(await attestMachine({ machine: "box", local: LOCAL, transport, cache, resolve })).toEqual({ attested: true, cached: false })
		expect(state.targets).toEqual(["one.example", "two.example"])
	})

	test("a selector the resolver refuses is not probed", async () => {
		const { transport, state } = counting(() => LOCAL)
		const resolve: MachineResolver = async () => ({ ok: false, reason: "machine 'box' is a Rex SSH host, which child-gates does not attest" })
		expect(await attestMachine({ machine: "box", local: LOCAL, transport, cache: new AttestationCache(), resolve })).toEqual({
			attested: false,
			reason: "machine 'box' is a Rex SSH host, which child-gates does not attest",
		})
		expect(state.asked).toBe(0)
	})

	test("resolving the host counts against the same deadline, and a slow resolver is stopped", async () => {
		const { transport, state } = counting(() => LOCAL)
		let aborted = false
		const resolve: MachineResolver = (_machine, signal) =>
			new Promise((done) => {
				signal.addEventListener("abort", () => {
					aborted = true
					done({ ok: false, reason: "aborted" })
				})
			})
		const result = await attestMachine({ machine: "box", local: LOCAL, transport, cache: new AttestationCache(), resolve, timeoutMs: 20 })
		expect(result).toEqual({ attested: false, reason: "machine 'box' did not report its gate plan within 1 s" })
		expect(aborted).toBe(true)
		expect(state.asked).toBe(0)
	})

	test("a change to the local plan drops the pass", async () => {
		const cache = new AttestationCache()
		const { transport, state } = counting(() => LOCAL)
		await attestMachine({ machine: "box", local: LOCAL, transport, cache })
		const changed = plan([{ ...SAFETY, version: "3.2.0" }, NET])
		const result = await attestMachine({ machine: "box", local: changed, transport, cache })
		expect(result).toEqual({
			attested: false,
			reason:
				"machine 'box' does not match this machine's gates: @srobroek/pi-safety: older there (here 3.2.0, there 3.1.0). To fix it, run `remote-workers doctor box --fix` or `pi update --extensions` on that host",
		})
		expect(state.asked).toBe(2)
	})

	test("a failure is not cached", async () => {
		const cache = new AttestationCache()
		let answer = plan([SAFETY])
		const { transport } = counting(() => answer)
		expect((await attestMachine({ machine: "box", local: LOCAL, transport, cache })).attested).toBe(false)
		answer = LOCAL
		expect(await attestMachine({ machine: "box", local: LOCAL, transport, cache })).toEqual({ attested: true, cached: false })
	})

	test("a machine without child-gates gets the remote hint", async () => {
		const result = await attestMachine({ machine: "box", local: LOCAL, transport: answering("", CHILD_GATES_MISSING_EXIT), cache: new AttestationCache() })
		expect(result).toEqual({ attested: false, reason: "child-gates is not installed on machine 'box'; run `remote-workers doctor box --fix` or `pi update --extensions` on that host" })
	})

	test("each machine has its own entry", () => {
		const cache = new AttestationCache()
		cache.set("one", "digest")
		expect(cache.has("one", "digest")).toBe(true)
		expect(cache.has("two", "digest")).toBe(false)
	})
})
