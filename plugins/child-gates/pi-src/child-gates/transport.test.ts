import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { TransportResult } from "./attestation.ts"
import { createHerdrTransport, cwdArgument, identityAgentArgs, machineTarget, parseMachineCatalog, REMOTE_PLAN_COMMAND } from "./transport.ts"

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


/** An agent directory whose settings.json holds `settings`, removed after `body`. */
async function withAgentDir(settings: unknown, body: (agentDir: string) => Promise<void>) {
	const agentDir = mkdtempSync(path.join(tmpdir(), "child-gates-transport-"))
	try {
		if (settings !== undefined) writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings))
		await body(agentDir)
	} finally {
		rmSync(agentDir, { recursive: true, force: true })
	}
}

describe("the Herdr transport", () => {
	test("resolves a label to its Herdr host, then runs the plan command there over batch-mode ssh", async () => {
		await withAgentDir(undefined, async (agentDir) => {
			const calls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = []
			const run = async (file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<TransportResult> => {
				calls.push({ file, args, env })
				return file === "herdr" ? { exitCode: 0, stdout: CATALOG } : { exitCode: 0, stdout: "{}" }
			}
			const { resolve, transport } = createHerdrTransport({ agentDir, herdrBin: "herdr", env: { PATH: "/x", SECRET_TOKEN: "s", HOME: "/home/u" }, run })
			const resolution = await resolve("box", new AbortController().signal)
			expect(resolution).toEqual({ ok: true, resolved: { machine: "box", identity: "herdr:m-1:user@box.example", target: "user@box.example" } })
			if (!resolution.ok) return
			expect(await transport({ ...resolution.resolved, cwd: "/work/it's" }, new AbortController().signal)).toEqual({ exitCode: 0, stdout: "{}" })
			expect(calls[0]?.args).toEqual(["machine", "list", "--json"])
			const ssh = calls[1]
			expect(ssh?.file).toBe("ssh")
			expect(ssh?.args).toContain("BatchMode=yes")
			expect(ssh?.args).toContain("user@box.example")
			// The cwd travels base64url-encoded, so no quote or space reaches the remote shell.
			expect(ssh?.args.at(-1)?.endsWith(` sh ${cwdArgument("/work/it's").join(" ")}`)).toBe(true)
			expect(cwdArgument("/work/it's")[1]).toMatch(/^[A-Za-z0-9_-]+$/)
			expect(ssh?.env).toEqual({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/home/u" })
			expect(REMOTE_PLAN_COMMAND).toContain("@srobroek/pi-child-gates/child-gates-plan.js")
		})
	})

	test("an unknown machine is refused without ssh", async () => {
		await withAgentDir(undefined, async (agentDir) => {
			const run = async (): Promise<TransportResult> => ({ exitCode: 0, stdout: CATALOG })
			expect(await createHerdrTransport({ agentDir, env: {}, run }).resolve("nope", new AbortController().signal)).toEqual({ ok: false, reason: "'nope' is not a saved Herdr machine" })
		})
	})

	test("a Rex SSH host in the user settings is refused before Herdr is asked, as pi-subagents picks Rex first", async () => {
		await withAgentDir({ subagents: { machines: { box: { rex: { ssh: "user@other.example" } } } } }, async (agentDir) => {
			let runs = 0
			const run = async (): Promise<TransportResult> => {
				runs++
				return { exitCode: 0, stdout: CATALOG }
			}
			const resolution = await createHerdrTransport({ agentDir, env: {}, run }).resolve("box", new AbortController().signal)
			expect(resolution).toEqual({ ok: false, reason: "machine 'box' is a Rex SSH host, which child-gates does not attest" })
			expect(runs).toBe(0)
		})
	})

	test("machine 'local' and unreadable user settings are refused", async () => {
		await withAgentDir(undefined, async (agentDir) => {
			const run = async (): Promise<TransportResult> => ({ exitCode: 0, stdout: CATALOG })
			expect((await createHerdrTransport({ agentDir, env: {}, run }).resolve("local", new AbortController().signal)).ok).toBe(false)
			writeFileSync(path.join(agentDir, "settings.json"), "{")
			expect((await createHerdrTransport({ agentDir, env: {}, run }).resolve("box", new AbortController().signal)).ok).toBe(false)
		})
	})
})

describe("identityAgentArgs", () => {
	const sock = '/tmp/a b/%h$X"q\\z.sock'
	test("passes a fixed option and keeps the literal path in the environment", async () => {
		expect(identityAgentArgs(sock)).toEqual(["-o", "IdentityAgent=SSH_AUTH_SOCK"])
		await withAgentDir(undefined, async (agentDir) => {
		const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = []
		const run = async (file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<TransportResult> => {
			calls.push({ args, env })
			return file === "herdr" ? { exitCode: 0, stdout: CATALOG } : { exitCode: 0, stdout: "{}" }
		}
		const { resolve, transport } = createHerdrTransport({ agentDir, herdrBin: "herdr", env: { PATH: "/x", SSH_AUTH_SOCK: sock }, run })
		const resolution = await resolve("box", new AbortController().signal)
		if (!resolution.ok) throw new Error("resolve failed")
		await transport({ ...resolution.resolved, cwd: "/w" }, new AbortController().signal)
		expect(calls[1]?.env.SSH_AUTH_SOCK).toBe(sock)
		expect(calls[1]?.args.join(" ")).not.toContain("a b")
		expect(calls[1]?.args).toContain("IdentityAgent=SSH_AUTH_SOCK")
	})
		expect(identityAgentArgs(undefined)).toEqual([])
		expect(identityAgentArgs("")).toEqual([])
	})
	test.skipIf(!Bun.which("ssh"))("ssh reads the socket name from the environment", () => {
		const r = Bun.spawnSync(["ssh", "-F", "/dev/null", "-G", ...identityAgentArgs(sock), "localhost"], { env: { PATH: process.env.PATH ?? "", SSH_AUTH_SOCK: sock } })
		expect(r.exitCode).toBe(0)
		expect(r.stdout.toString().split("\n")).toContain("identityagent SSH_AUTH_SOCK")
	})
})
