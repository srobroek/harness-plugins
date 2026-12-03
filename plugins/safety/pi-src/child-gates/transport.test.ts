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
			expect(REMOTE_PLAN_COMMAND).toContain("@srobroek/pi-safety/child-gates-plan.js")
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
test("quotes a path with spaces", () => {
	expect(identityAgentArgs("/tmp/a b/agent.sock")).toEqual(["-o", 'IdentityAgent="/tmp/a b/agent.sock"'])
})
test("refuses quote, backslash, newline and absent sockets", () => {
	expect(identityAgentArgs('/tmp/a"b')).toEqual([])
	expect(identityAgentArgs("/tmp/a\\b")).toEqual([])
	expect(identityAgentArgs("/tmp/a\nb")).toEqual([])
	expect(identityAgentArgs(undefined)).toEqual([])
	expect(identityAgentArgs("")).toEqual([])
})
test.skipIf(!Bun.which("ssh"))("ssh accepts the quoted value", () => {
	const sock = "/tmp/a b/agent.sock"
	const out = Bun.spawnSync(["ssh", "-G", ...identityAgentArgs(sock), "localhost"]).stdout.toString()
	expect(out).toContain(`identityagent ${sock}`)
})
})
