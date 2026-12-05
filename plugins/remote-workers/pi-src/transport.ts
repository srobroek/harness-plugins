/**
 * How remote-workers reaches a machine. A machine is an `hc` (Herdr Core) machine: its name or id must be
 * in `hc machine ls --json`, which is the host allowlist. A raw ssh target is never accepted. Scripts run
 * through `hc exec --on <machine>`: argv only, no local shell, no terminal, exact stdout, stderr and exit
 * code, and a fixed PATH on the far side instead of the login profiles. The only herdr call left is
 * {@link listHerdrMachines}: pi-subagents places leaves on Herdr saved machines, so the doctor checks that too.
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

/** One `hc` machine. `label` is its name, the `--on` value; `enabled` is true when hc reports it connected. */
export type Machine = { id: string; label: string; target: string; enabled: boolean; state?: string }

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const KILL_GRACE_MS = 1_000
export const LIST_TIMEOUT_MS = 15_000
/** `hc exec` ends a program after at most this many seconds. */
export const HC_MAX_TIMEOUT_S = 600
/** Extra time the outer process gets, so hc reports its own timeout first. */
const HC_GRACE_MS = 10_000

/** The PATH a remote script runs with: user bins, mise shims and the system directories. */
export const REMOTE_PATH =
  "$HOME/.local/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

/** One POSIX single-quoted word. */
export function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** The script a machine runs: the fixed PATH, then the script. Its arguments reach it as $1, $2, ... */
export function remoteScript(script: string): string {
  return `PATH="${REMOTE_PATH}"; export PATH\n${script}`
}

/** The `hc exec` arguments for one script on one machine: argv only, the script is one `sh -c` word. */
export function hcExecArgs(machine: string, script: string, args: readonly string[], timeoutMs: number): string[] {
  const seconds = Math.max(1, Math.min(HC_MAX_TIMEOUT_S, Math.ceil(timeoutMs / 1000)))
  return ["exec", "--json", "--on", machine, "--timeout", String(seconds), "--", "sh", "-c", remoteScript(script), "remote-workers", ...args]
}

/** Decodes the `hc exec --json` result: `{ code, stdout, stderr }` with base64 streams, plus `timed_out` and `truncated`. */
export function parseExecResult(text: string): RunResult {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { code: null, stdout: "", stderr: "", error: "hc exec returned no JSON" }
  }
  if (!isRecord(data) || typeof data.stdout !== "string" || typeof data.stderr !== "string")
    return { code: null, stdout: "", stderr: "", error: "hc exec returned an unexpected result" }
  const stdout = Buffer.from(data.stdout, "base64").toString("utf8")
  const stderr = Buffer.from(data.stderr, "base64").toString("utf8")
  if (data.timed_out === true) return { code: null, stdout, stderr, error: "timed out on the machine" }
  if (data.truncated === true) return { code: null, stdout, stderr, error: "the output exceeded hc's limit" }
  if (typeof data.code !== "number")
    return { code: null, stdout, stderr, error: `the program did not exit${typeof data.signal === "string" ? ` (signal ${data.signal})` : ""}` }
  return { code: data.code, stdout, stderr }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Parses `hc machine ls --json`: `{ machines: [{ name, id, target, state }] }` or the bare list. Throws on any other shape. */
export function parseMachines(text: string): Machine[] {
  const data: unknown = JSON.parse(text)
  const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.machines) ? data.machines : undefined
  if (list === undefined) throw new Error("hc machine ls --json returned no machine list")
  return list.map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.id !== "string" ||
      typeof entry.target !== "string" ||
      typeof entry.state !== "string"
    )
      throw new Error(`hc machine ls --json entry ${index} is not { name, id, target, state }`)
    return { id: entry.id, label: entry.name, target: entry.target, enabled: entry.state === "connected", state: entry.state }
  })
}

/** The labels and ids of `herdr machine list --json`, for the doctor's pi-subagents placement check. */
export function parseHerdrMachines(text: string): string[] {
  const data: unknown = JSON.parse(text)
  const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.machines) ? data.machines : undefined
  if (list === undefined) throw new Error("herdr machine list --json returned no machine list")
  return list.flatMap((entry, index) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.label !== "string")
      throw new Error(`herdr machine list --json entry ${index} is not { id, label }`)
    return [entry.label, entry.id]
  })
}

/** Selects an hc machine: id first, then a unique name. */
export function findMachine(machines: readonly Machine[], name: string): Machine | string {
  if (name === "local") return 'machine "local" is this machine; remote-workers works on hc machines only'
  const byId = machines.find((entry) => entry.id === name)
  const matches = byId === undefined ? machines.filter((entry) => entry.label === name) : [byId]
  if (matches.length > 1) return `machine name ${JSON.stringify(name)} is ambiguous in hc; use its id`
  const machine = matches[0]
  if (machine === undefined) return `machine ${JSON.stringify(name)} is not an hc machine (hc machine ls)`
  if (!machine.enabled) return `machine ${JSON.stringify(name)} is not connected in hc (state ${machine.state ?? "unknown"}; hc machine ls)`
  if (machine.label.trim() === "" || machine.label.startsWith("-")) return `machine ${JSON.stringify(name)} has no usable hc name`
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

function hcBin(env: NodeJS.ProcessEnv): string {
  return env.HC_BIN?.trim() || "hc"
}

/** Runs scripts on one hc machine through `hc exec --on`. */
export function hcTransport(machine: Machine, exec: Exec = execBounded, env: NodeJS.ProcessEnv = process.env): Transport {
  return {
    machine: machine.label,
    async run(script, args, options) {
      const raw = await exec(hcBin(env), hcExecArgs(machine.label, script, args, options.timeoutMs), {
        ...options,
        timeoutMs: Math.min(HC_MAX_TIMEOUT_S * 1000, options.timeoutMs) + HC_GRACE_MS,
        env,
        maxBytes: 2 * MAX_OUTPUT_BYTES,
      })
      // hc exits nonzero itself when it cannot reach the machine; the program's own code is inside the JSON.
      if (raw.error !== undefined || raw.code !== 0)
        return { ...raw, code: null, error: raw.error ?? `hc exec failed: ${lastLine(raw.stderr) ?? `exit ${raw.code}`}` }
      return parseExecResult(raw.stdout)
    },
  }
}

export type MachineDeps = { exec?: Exec; env?: NodeJS.ProcessEnv; signal?: AbortSignal }

/** The hc catalog, or why it could not be read. */
export async function listMachines(deps: MachineDeps = {}): Promise<Machine[] | string> {
  const exec = deps.exec ?? execBounded
  const env = deps.env ?? process.env
  const listed = await exec(hcBin(env), ["machine", "ls", "--json"], { env, timeoutMs: LIST_TIMEOUT_MS, signal: deps.signal })
  if (listed.code !== 0) return `hc machine ls failed: ${listed.error ?? lastLine(listed.stderr) ?? `exit ${listed.code}`}`
  try {
    return parseMachines(listed.stdout)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * The Herdr saved machines' labels and ids, or why they could not be read. Only the doctor's placement
 * check uses it: pi-subagents places leaves on Herdr saved machines, not on hc machines.
 */
export async function listHerdrMachines(deps: MachineDeps = {}): Promise<string[] | string> {
  const exec = deps.exec ?? execBounded
  const env = deps.env ?? process.env
  const herdr = env.HERDR_BIN?.trim() || "herdr"
  const listed = await exec(herdr, ["machine", "list", "--json"], { env, timeoutMs: LIST_TIMEOUT_MS, signal: deps.signal })
  if (listed.code !== 0) return `herdr machine list failed: ${listed.error ?? lastLine(listed.stderr) ?? `exit ${listed.code}`}`
  try {
    return parseHerdrMachines(listed.stdout)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** The transport for an hc machine, or why there is none. */
export async function machineTransport(name: string, deps: MachineDeps = {}): Promise<Transport | string> {
  const machines = await listMachines(deps)
  if (typeof machines === "string") return machines
  const machine = findMachine(machines, name)
  return typeof machine === "string" ? machine : hcTransport(machine, deps.exec ?? execBounded, deps.env ?? process.env)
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
