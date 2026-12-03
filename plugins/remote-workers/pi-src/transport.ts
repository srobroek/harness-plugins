/**
 * How remote-workers reaches a machine. A machine is a Herdr saved machine: its label or id must be in
 * `herdr machine list --json`, which is the host allowlist, as for pi-subagents placement. A raw ssh
 * target is never accepted. Commands run over ssh with the same hardening pi-subagents uses for its
 * bounded probes: no prompts, strict host keys, no agent forwarding, no environment sent, and a fixed
 * PATH on the far side instead of the login profiles.
 */

import { spawn } from "node:child_process"

/** What one command returned. `code` is null when it could not start, timed out or was killed. */
export type RunResult = { code: number | null; stdout: string; stderr: string; error?: string }

export type RunOptions = { timeoutMs: number; signal?: AbortSignal }

/** Runs a POSIX sh script with positional arguments on one machine. */
export interface Transport {
  readonly machine: string
  run(script: string, args: readonly string[], options: RunOptions): Promise<RunResult>
}

export type ExecOptions = RunOptions & { env: NodeJS.ProcessEnv; maxBytes?: number }
export type Exec = (file: string, args: readonly string[], options: ExecOptions) => Promise<RunResult>

export type Machine = { id: string; label: string; target: string; enabled: boolean }

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const KILL_GRACE_MS = 1_000
export const HERDR_LIST_TIMEOUT_MS = 15_000

/** The PATH a remote script runs with: user bins, mise shims and the system directories. */
export const REMOTE_PATH =
  "$HOME/.local/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

export const SSH_OPTIONS: readonly string[] = [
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
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
  "-o",
  "SendEnv=-*",
]

/** One POSIX single-quoted word. */
export function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** `sh -c '<script>' remote-workers '<arg>'...`: the arguments reach the script as $1, $2, ... */
export function shellScriptCommand(script: string, args: readonly string[]): string {
  return ["sh", "-c", shQuote(script), "remote-workers", ...args.map(shQuote)].join(" ")
}

/** The command line ssh sends: the fixed PATH, then the script. */
export function remoteCommand(script: string, args: readonly string[]): string {
  return shellScriptCommand(`PATH="${REMOTE_PATH}"; export PATH\n${script}`, args)
}

/** The `-o IdentityAgent` pair. The fixed value `SSH_AUTH_SOCK` makes ssh read the path from its environment, so spaces, `%` and `$` in the path are never parsed. Empty without a socket. */
export function identityAgentArgs(sock: string | undefined): string[] {
  return sock ? ["-o", "IdentityAgent=SSH_AUTH_SOCK"] : []
}

/** The ssh arguments for one remote command. */
export function sshArgs(target: string, command: string, env: NodeJS.ProcessEnv): string[] {
  const agent = identityAgentArgs(env.SSH_AUTH_SOCK)
  return [...SSH_OPTIONS, ...agent, "--", target, command]
}

/** The environment ssh runs with: system PATH, HOME and the agent socket, so no other local setting reaches the far side. */
export function sshEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...(env.HOME ? { HOME: env.HOME } : {}), ...(env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK } : {}) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Parses `herdr machine list --json`: a list of `{ id, label, target, enabled }`. Throws on any other shape. */
export function parseMachines(text: string): Machine[] {
  const data: unknown = JSON.parse(text)
  const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.machines) ? data.machines : undefined
  if (list === undefined) throw new Error("herdr machine list --json returned no machine list")
  return list.map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.label !== "string" ||
      typeof entry.target !== "string" ||
      typeof entry.enabled !== "boolean"
    )
      throw new Error(`herdr machine list --json entry ${index} is not { id, label, target, enabled }`)
    return { id: entry.id, label: entry.label, target: entry.target, enabled: entry.enabled }
  })
}

/** The saved machine a label or id names, or why there is none. */
/** Selects a saved machine with pi-subagents' and Herdr's rules: profile id first, then a unique label. */
export function findMachine(machines: readonly Machine[], name: string): Machine | string {
  if (name === "local") return 'machine "local" is this machine; remote-workers works on Herdr saved machines only'
  const byId = machines.find((entry) => entry.id === name)
  const matches = byId === undefined ? machines.filter((entry) => entry.label === name) : [byId]
  if (matches.length > 1) return `machine label ${JSON.stringify(name)} is ambiguous in Herdr; use its profile id`
  const machine = matches[0]
  if (machine === undefined) return `machine ${JSON.stringify(name)} is not a Herdr saved machine (herdr machine list)`
  if (!machine.enabled) return `machine ${JSON.stringify(name)} is disabled in Herdr (herdr machine enable)`
  if (machine.target.trim() === "" || machine.target.startsWith("-"))
    return `machine ${JSON.stringify(name)} has no usable ssh target in Herdr`
  return machine
}

/** Spawns one process with bounded output and a SIGTERM-then-SIGKILL timeout. Never rejects. */
export const execBounded: Exec = (file, args, options) =>
  new Promise((resolve) => {
    const max = options.maxBytes ?? MAX_OUTPUT_BYTES
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let failure: string | undefined
    let settled = false
    let escalation: ReturnType<typeof setTimeout> | undefined
    const child = spawn(file, [...args], { env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true })
    // The child leads its own process group, so a stop also ends what it started:
    // dash runs `sh -c yes` as a forked grandchild that would outlive its shell.
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch {
        child.kill(signal)
      }
    }
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (escalation) clearTimeout(escalation)
      options.signal?.removeEventListener("abort", onAbort)
      if (failure !== undefined) signalGroup("SIGKILL")
      child.stdout.destroy()
      child.stderr.destroy()
      resolve({
        code: failure === undefined ? code : null,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        ...(failure === undefined ? {} : { error: failure }),
      })
    }
    const stop = (reason: string) => {
      failure ??= reason
      signalGroup("SIGTERM")
      escalation ??= setTimeout(() => {
        signalGroup("SIGKILL")
        finish(null)
      }, KILL_GRACE_MS)
      escalation.unref?.()
    }
    const onAbort = () => stop("aborted")
    const timer = setTimeout(() => stop(`timed out after ${options.timeoutMs} ms`), options.timeoutMs)
    timer.unref?.()
    if (options.signal?.aborted) stop("aborted")
    else options.signal?.addEventListener("abort", onAbort, { once: true })
    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.byteLength
      if (outBytes > max) stop("stdout exceeded the output limit")
      else out.push(chunk)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      errBytes += chunk.byteLength
      if (errBytes <= max) err.push(chunk)
    })
    child.on("error", (error) => {
      failure ??= error.message
      finish(null)
    })
    child.on("close", (code) => finish(code))
  })

/** Runs scripts on this machine; doctor uses it for the home side of each comparison. */
export function localTransport(exec: Exec = execBounded, env: NodeJS.ProcessEnv = process.env, cwd?: string): Transport {
  return {
    machine: "home",
    run: (script, args, options) =>
      exec("sh", ["-c", cwd === undefined ? script : `cd ${shQuote(cwd)} || exit 125\n${script}`, "remote-workers", ...args], {
        ...options,
        env,
      }),
  }
}

/** Runs scripts on one saved machine over ssh. */
export function sshTransport(machine: Machine, exec: Exec = execBounded, env: NodeJS.ProcessEnv = process.env): Transport {
  return {
    machine: machine.label,
    run: (script, args, options) =>
      exec("ssh", sshArgs(machine.target, remoteCommand(script, args), env), { ...options, env: sshEnv(env) }),
  }
}

export type MachineDeps = { exec?: Exec; env?: NodeJS.ProcessEnv; signal?: AbortSignal }

/** The Herdr catalog, or why it could not be read. */
export async function listMachines(deps: MachineDeps = {}): Promise<Machine[] | string> {
  const exec = deps.exec ?? execBounded
  const env = deps.env ?? process.env
  const herdr = env.HERDR_BIN?.trim() || "herdr"
  const listed = await exec(herdr, ["machine", "list", "--json"], {
    env,
    timeoutMs: HERDR_LIST_TIMEOUT_MS,
    signal: deps.signal,
  })
  if (listed.code !== 0) return `herdr machine list failed: ${listed.error ?? lastLine(listed.stderr) ?? `exit ${listed.code}`}`
  try {
    return parseMachines(listed.stdout)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** The transport for a Herdr saved machine, or why there is none. */
export async function machineTransport(name: string, deps: MachineDeps = {}): Promise<Transport | string> {
  const machines = await listMachines(deps)
  if (typeof machines === "string") return machines
  const machine = findMachine(machines, name)
  return typeof machine === "string" ? machine : sshTransport(machine, deps.exec ?? execBounded, deps.env ?? process.env)
}

/** The last non-blank line of a text, or undefined. */
export function lastLine(text: string): string | undefined {
  const lines = text.split("\n").filter((line) => line.trim() !== "")
  return lines.at(-1)?.trim()
}

/** The last `count` non-blank lines of a text, for a failure report. */
export function tail(text: string, count = 20): string[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-count)
}
