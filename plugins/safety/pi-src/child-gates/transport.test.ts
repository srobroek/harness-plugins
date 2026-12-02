import { describe, expect, test } from "bun:test"
import type { TransportResult } from "./attestation.ts"
import { createHerdrTransport, machineTarget, parseMachineCatalog, REMOTE_PLAN_COMMAND } from "./transport.ts"

const CATALOG = JSON.stringify({
	machines: [
		{ id: "m-1", label: "box", target: "user@box.example", enabled: true },
		{ id: "m-2", label: "off", target: "user@off.example", enabled: false },
		{ id: "m-3", label: "bad", target: "-oProxyCommand=x" },
	],
})

describe("the Herdr catalog", () => {
	test("finds a machine by label or id", () => {
		const catalog = parseMachineCatalog(CATALOG)
		expect(machineTarget(catalog, "box")).toBe("user@box.example")
		expect(machineTarget(catalog, "m-1")).toBe("user@box.example")
	})

	test("refuses an unknown, disabled or unsafe machine", () => {
		const catalog = parseMachineCatalog(CATALOG)
		expect(() => machineTarget(catalog, "nope")).toThrow("'nope' is not a saved Herdr machine")
		expect(() => machineTarget(catalog, "off")).toThrow("is disabled")
		expect(() => machineTarget(catalog, "bad")).toThrow("cannot be passed safely")
	})
})

describe("the Herdr transport", () => {
	test("lists the machines, then runs the plan command over batch-mode ssh", async () => {
		const calls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = []
		const run = async (file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<TransportResult> => {
			calls.push({ file, args, env })
			return file === "herdr" ? { exitCode: 0, stdout: CATALOG } : { exitCode: 0, stdout: "{}" }
		}
		const transport = createHerdrTransport({ herdrBin: "herdr", env: { PATH: "/x", SECRET_TOKEN: "s", HOME: "/home/u" }, run })
		expect(await transport("box", new AbortController().signal)).toEqual({ exitCode: 0, stdout: "{}" })
		expect(calls[0]?.args).toEqual(["machine", "list", "--json"])
		const ssh = calls[1]
		expect(ssh?.file).toBe("ssh")
		expect(ssh?.args).toContain("BatchMode=yes")
		expect(ssh?.args).toContain("user@box.example")
		expect(ssh?.args.at(-1)).toContain("--json")
		expect(ssh?.env).toEqual({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/home/u" })
		expect(REMOTE_PLAN_COMMAND).toContain("@srobroek/pi-safety/child-gates-plan.js")
	})

	test("an unknown machine reports a safe reason and runs no ssh", async () => {
		let sshRuns = 0
		const run = async (file: string): Promise<TransportResult> => {
			if (file !== "herdr") sshRuns++
			return { exitCode: 0, stdout: CATALOG }
		}
		const result = await createHerdrTransport({ herdrBin: "herdr", env: {}, run })("nope", new AbortController().signal)
		expect(result.reason).toBe("'nope' is not a saved Herdr machine")
		expect(sshRuns).toBe(0)
	})
})
