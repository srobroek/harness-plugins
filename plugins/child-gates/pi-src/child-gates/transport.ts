/**
 * The transport child-gates uses to ask a Herdr saved machine for its gate plan. It follows pi-subagents' own
 * saved-machine transport: `herdr machine list --json` names the machine's ssh target, and ssh runs one bounded
 * command there in batch mode with no forwarding, under the machine's own account and packages.
 *
 * The command runs the plan command (`child-gates-plan.js --json`) that the machine's `@srobroek/pi-safety` install
 * ships, which prints that machine's gate plan as JSON.
 */

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import type { MachineResolver, MachineTransport, TransportResult } from "./attestation.ts"

/** The ssh options pi-subagents passes for saved-machine commands (`HERDR_SSH_BASE` in pi-subagents 0.90.0). */
/** The `-o IdentityAgent` pair. The fixed value `SSH_AUTH_SOCK` makes ssh read the path from its environment, so spaces, `%` and `$` in the path are never parsed. Empty without a socket. */
export function identityAgentArgs(sock: string | undefined): string[] {
	return sock ? ["-o", "IdentityAgent=SSH_AUTH_SOCK"] : []
}

export const SSH_OPTIONS = [
	"-T",
	"-o",
	"BatchMode=yes",
	"-o",
	"NumberOfPasswordPrompts=0",
	"-o",
	"StrictHostKeyChecking=yes",
	"-o",
	"ConnectTimeout=10",
	"-o",
	"ConnectionAttempts=1",
	"-o",
	"ForwardAgent=no",
	"-o",
	"SendEnv=-*",
] as const

const MAX_OUTPUT_BYTES = 1024 * 1024

/**
 * The remote shell command that prints the machine's gate plan. It exits with `CHILD_GATES_MISSING_EXIT` (3) when
 * the machine's safety package ships no plan command, so that case reads as "child-gates is not installed".
 */
export const REMOTE_PLAN_COMMAND = [
	'PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"',
	"export PATH",
	// The remote shell expands this, not JavaScript.
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion
	'plan="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/npm/node_modules/@srobroek/pi-child-gates/child-gates-plan.js"',
	'[ -f "$plan" ] || exit 3',
	'exec node "$plan" --json "$@"',
].join("; ")

/** The child's cwd as the plan command's `--cwd-b64` argument: base64url, so it passes the remote shell unchanged. */
export function cwdArgument(cwd: string | undefined): string[] {
	return cwd === undefined ? [] : ["--cwd-b64", Buffer.from(cwd, "utf8").toString("base64url")]
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** Runs `file` with `args`, bounded in output and stopped by `signal`; never rejects. */
export function runBounded(file: string, args: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<TransportResult> {
	return new Promise((resolve) => {
		let stdout = ""
		let bytes = 0
		let settled = false
		const finish = (result: TransportResult) => {
			if (settled) return
			settled = true
			resolve(result)
		}
		let child: ReturnType<typeof spawn>
		try {
			child = spawn(file, [...args], { env, signal, stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
		} catch (error) {
			finish({ exitCode: null, stdout: "", error: error instanceof Error ? error.message : String(error) })
			return
		}
		child.stdout?.setEncoding("utf8")
		child.stdout?.on("data", (chunk: string) => {
			bytes += Buffer.byteLength(chunk)
			if (bytes > MAX_OUTPUT_BYTES) {
				child.kill("SIGKILL")
				finish({ exitCode: null, stdout: "", error: "output exceeded the limit" })
				return
			}
			stdout += chunk
		})
		child.on("error", (error) => finish({ exitCode: null, stdout: "", error: error.message }))
		child.on("close", (code) => finish({ exitCode: code, stdout }))
	})
}

type CatalogEntry = { id: string; label?: string; target: string; enabled: boolean }

/** The saved machines in `herdr machine list --json` output, in either of the shapes Herdr prints. */
export function parseMachineCatalog(json: string): CatalogEntry[] {
	const parsed: unknown = JSON.parse(json)
	const entries = Array.isArray(parsed) ? parsed : (parsed as { machines?: unknown } | null)?.machines
	if (!Array.isArray(entries)) throw new Error("herdr machine list --json returned no machine list")
	return entries.flatMap((entry: unknown) => {
		if (entry === null || typeof entry !== "object") return []
		const record = entry as Record<string, unknown>
		if (typeof record.id !== "string" || !record.id.trim() || typeof record.target !== "string") return []
		const label = typeof record.label === "string" && record.label.trim() ? record.label.trim() : undefined
		return [{ id: record.id.trim(), ...(label ? { label } : {}), target: record.target.trim(), enabled: record.enabled !== false }]
	})
}

/** The ssh target of the enabled saved machine whose id or label is `machine`; throws when there is none or it is unsafe. */
export function machineTarget(catalog: readonly CatalogEntry[], machine: string): string {
	const found = catalog.find((entry) => entry.id === machine) ?? catalog.find((entry) => entry.label === machine)
	if (!found) throw new Error(`'${machine}' is not a saved Herdr machine`)
	if (!found.enabled) throw new Error(`saved Herdr machine '${machine}' is disabled`)
	// biome-ignore lint/suspicious/noControlCharactersInRegex: an ssh target must not carry control characters
	if (!found.target || found.target.startsWith("-") || /[\s\u0000-\u001f\u007f]/u.test(found.target)) {
		throw new Error(`saved Herdr machine '${machine}' has an ssh target that cannot be passed safely`)
	}
	return found.target
}

/** The ssh environment: a fixed PATH and the agent socket, nothing else from this process. */
function sshEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...(source.HOME ? { HOME: source.HOME } : {}), ...(source.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: source.SSH_AUTH_SOCK } : {}) }
}

/**
 * Whether the user settings give `machine` a Rex SSH host (`subagents.machines.<machine>.rex`). pi-subagents
 * resolves such a name to Rex before it looks at Herdr (`resolveMachinePlacement`), so the Herdr catalog would name
 * a different host.
 */
export function isRexMachine(agentDir: string, machine: string): boolean | undefined {
	let settings: unknown
	try {
		settings = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8").replace(/^\uFEFF/, ""))
	} catch (error) {
		return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT" ? false : undefined
	}
	const record = (value: unknown) => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined)
	const machines = record(record(record(settings)?.subagents)?.machines)
	const entry = machines === undefined ? undefined : record(machines[machine])
	return entry?.rex !== undefined
}

/**
 * The default transport: a resolver that maps a selector to the host pi-subagents would launch on, and a probe that
 * runs the plan command there over ssh. Only Herdr saved machines are attested; `local` (a pane on this machine)
 * and Rex SSH hosts are refused.
 */
export function createHerdrTransport({
	agentDir,
	herdrBin = process.env.HERDR_BIN ?? "herdr",
	sshBin = "ssh",
	env = process.env,
	run = runBounded,
}: {
	agentDir: string
	herdrBin?: string
	sshBin?: string
	env?: NodeJS.ProcessEnv
	run?: typeof runBounded
}): { resolve: MachineResolver; transport: MachineTransport } {
	const resolve: MachineResolver = async (machine, signal) => {
		if (machine === "local") return { ok: false, reason: "machine 'local' runs in a new pane, which loads none of the required gates" }
		const rex = isRexMachine(agentDir, machine)
		if (rex === undefined) return { ok: false, reason: `child-gates cannot read the user settings to tell where machine '${machine}' is` }
		if (rex) return { ok: false, reason: `machine '${machine}' is a Rex SSH host, which child-gates does not attest` }
		const listed = await run(herdrBin, ["machine", "list", "--json"], env, signal)
		if (listed.error !== undefined || listed.exitCode !== 0) return { ok: false, reason: `child-gates could not list Herdr machines to find '${machine}'` }
		try {
			const catalog = parseMachineCatalog(listed.stdout)
			const target = machineTarget(catalog, machine)
			const id = (catalog.find((entry) => entry.id === machine) ?? catalog.find((entry) => entry.label === machine))?.id ?? machine
			return { ok: true, resolved: { machine, identity: `herdr:${id}:${target}`, target } }
		} catch (error) {
			return { ok: false, reason: error instanceof Error ? error.message : String(error) }
		}
	}
	const transport: MachineTransport = (resolved, signal) =>
		run(
			sshBin,
			[
				...SSH_OPTIONS,
				...identityAgentArgs(env.SSH_AUTH_SOCK),
				resolved.target,
				`sh -c ${quote(REMOTE_PLAN_COMMAND)} sh ${cwdArgument(resolved.cwd).join(" ")}`.trimEnd(),
			],
			sshEnv(env),
			signal,
		)
	return { resolve, transport }
}
