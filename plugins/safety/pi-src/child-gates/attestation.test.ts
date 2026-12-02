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
	type MachineTransport,
	parseGatePlan,
	parseSemver,
	probeRemotePlan,
	updateHint,
} from "./attestation.ts"
import type { PackageReader } from "./registration.ts"

const plan = (packages: GatePlan["packages"], extra: Partial<GatePlan> = {}): GatePlan => ({
	version: 2,
	childGates: true,
	packages,
	missingPackages: [],
	brokenPackages: [],
	problemCount: 0,
	...extra,
})

const pkg = (name: string, extra: Partial<GatePlanPackage> = {}): GatePlanPackage => ({ name, extensions: [], filteredOff: false, ...extra })
const SAFETY = pkg("@srobroek/pi-safety", { version: "3.1.0", extensions: [{ id: "cg-a-0", sha256: "aa" }, { id: "cg-a-1", sha256: "bb" }] })
const NET = pkg("cc-safety-net", { version: "2.9.0", extensions: [{ id: "cg-b-0", sha256: "cc" }] })
const GATES = pkg("git:github.com/acme/gates", { commit: "1".repeat(40), extensions: [{ id: "cg-g-0", sha256: "gg" }] })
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
		const registration = { extensions: [{ id: "cg-g-1", path: "/pkg/b.ts" }], registeredPackages: ["gates"], missingPackages: ["other"], brokenPackages: [] }
		const built = buildGatePlan(reader, registration, {
			problemCount: 0,
			hash: (file) => (file === "/pkg/b.ts" ? "b-hash" : "other"),
			filterOf: (_name, extensions) => ({ filter: ["!a.ts"], filteredOff: extensions.includes("./a.ts") }),
		})
		expect(built).toEqual(
			plan([pkg("gates", { version: "1.2.3", extensions: [{ id: "cg-g-1", sha256: "b-hash" }], filter: ["!a.ts"], filteredOff: true })], { missingPackages: ["other"] }),
		)
		expect(JSON.stringify(built)).not.toContain("/pkg")
	})

	test("parses a printed plan and rejects anything else", () => {
		expect(parseGatePlan(JSON.stringify(LOCAL))).toEqual(LOCAL)
		expect(parseGatePlan("not json")).toBeUndefined()
		expect(parseGatePlan(JSON.stringify({ ...LOCAL, version: 1 }))).toBeUndefined()
		expect(parseGatePlan(JSON.stringify({ ...LOCAL, childGates: false }))).toBeUndefined()
		expect(parseGatePlan(JSON.stringify({ ...LOCAL, packages: [{ name: "x", extensions: [{ id: "i" }], filteredOff: false }] }))).toBeUndefined()
	})
})

describe("semver", () => {
	test("orders versions, a pre-release before its release", () => {
		const order = (a: string, b: string) => Math.sign(compareSemver(parseSemver(a) as never, parseSemver(b) as never))
		expect(order("3.1.0", "3.0.9")).toBe(1)
		expect(order("3.1.0-rc.1", "3.1.0")).toBe(-1)
		expect(order("3.1.0", "3.1.0")).toBe(0)
		expect(parseSemver("latest")).toBeUndefined()
	})
})

describe("the plan diff", () => {
	test("an equal plan passes", () => {
		expect(reasons(LOCAL, plan([NET, SAFETY]))).toEqual([])
	})

	test("a remote plan with more packages passes", () => {
		expect(reasons(LOCAL, plan([SAFETY, NET, pkg("@acme/extra")]))).toEqual([])
	})

	test("a newer version within the same major passes, without comparing hashes", () => {
		expect(reasons(LOCAL, plan([{ ...SAFETY, version: "3.2.0", extensions: [{ id: "cg-a-0", sha256: "new" }] }, NET]))).toEqual([])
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
		const remote = plan([{ ...SAFETY, extensions: [{ id: "cg-a-0", sha256: "zz" }] }, NET])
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

	describe("a git package", () => {
		const local = plan([GATES])
		const newer = "2".repeat(40)

		test("the same commit passes, and its hashes count", () => {
			expect(reasons(local, plan([GATES]))).toEqual([])
			expect(reasons(local, plan([{ ...GATES, extensions: [{ id: "cg-g-0", sha256: "xx" }] }]))).toEqual(["git:github.com/acme/gates: extension cg-g-0 sha256 differs at the same version"])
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
		expect(updateHint("box", [{ package: "x", reason: "r", behind: "remote" }])).toBe("run `offload doctor box --fix` or `pi update --extensions` on that host")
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
		const state = { asked: 0 }
		const transport: MachineTransport = async () => {
			state.asked++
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

	test("a change to the local plan drops the pass", async () => {
		const cache = new AttestationCache()
		const { transport, state } = counting(() => LOCAL)
		await attestMachine({ machine: "box", local: LOCAL, transport, cache })
		const changed = plan([{ ...SAFETY, version: "3.2.0" }, NET])
		const result = await attestMachine({ machine: "box", local: changed, transport, cache })
		expect(result).toEqual({
			attested: false,
			reason:
				"machine 'box' does not match this machine's gates: @srobroek/pi-safety: older there (here 3.2.0, there 3.1.0). To fix it, run `offload doctor box --fix` or `pi update --extensions` on that host",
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
		expect(result).toEqual({ attested: false, reason: "child-gates is not installed on machine 'box'; run `offload doctor box --fix` or `pi update --extensions` on that host" })
	})

	test("each machine has its own entry", () => {
		const cache = new AttestationCache()
		cache.set("one", "digest")
		expect(cache.has("one", "digest")).toBe(true)
		expect(cache.has("two", "digest")).toBe(false)
	})
})
