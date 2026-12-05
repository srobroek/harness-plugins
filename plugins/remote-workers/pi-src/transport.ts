/**
 * How remote-workers reaches a machine. A machine is an `hc` (Herdr Core) machine: its name or id must be
 * in `hc machine ls --json`, which is the host allowlist. A raw ssh target is never accepted. Scripts run
 * through `hc exec --on <machine>`: argv only, no local shell, no terminal, exact stdout, stderr and exit
 * code, and a fixed PATH on the far side instead of the login profiles. The only herdr call left is
 * {@link listHerdrMachines}: pi-subagents places leaves on Herdr saved machines, so the doctor checks that too.
 */

import { spawn } from "node:child_process"

/** What one command returned. `code` is null when it could not start, timed out or was killed. */
/** `cleanupWarning` says a cleanup step of a finished long step could not be confirmed; the step's result stands. */
export type RunResult = { code: number | null; stdout: string; stderr: string; error?: string; cleanupWarning?: string }

/** `long` marks a step that may outlast `hc exec`'s 600 s cap: hcTransport then runs it with `hc run --bg` and polls. */
export type RunOptions = { timeoutMs: number; signal?: AbortSignal; long?: boolean }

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
/** How often a long step is polled with `hc get`, and how many polls in a row may fail before it is given up. */
export const POLL_INTERVAL_MS = 2_000
const POLL_FAILURES = 5
const HC_CALL_TIMEOUT_MS = 30_000
/** Lines of history `hc read` returns for a long step. */
const READ_LINES = 20_000
let terminalCounter = 0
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

/** A unique terminal name: 1-32 of a-z 0-9 - _. */
export function terminalName(): string {
  terminalCounter += 1
  return `rw-${process.pid.toString(36)}-${Date.now().toString(36)}-${terminalCounter.toString(36)}`.slice(0, 32)
}

/**
 * The script of a background step. A terminal screen turns tabs into spaces and merges stdout with stderr, so the
 * script runs in a subshell with both streams in files, and the files are printed base64-encoded between markers.
 * The shell exits with the script's own code, which `hc get` reports.
 */
export function wrapLong(script: string): string {
  return remoteScript(
    [
      'rw_d=$(mktemp -d) || exit 125',
      '(',
      script,
      ') >"$rw_d/out" 2>"$rw_d/err"',
      "rw_rc=$?",
      "echo RW-OUT; base64 <\"$rw_d/out\"; echo RW-ERR; base64 <\"$rw_d/err\"; echo RW-END",
      'rm -rf "$rw_d"',
      "exit $rw_rc",
    ].join("\n"),
  )
}

/** The `hc run` arguments for a background step: argv only, the script is one `sh -c` word. */
export function hcRunArgs(machine: string, name: string, script: string, args: readonly string[]): string[] {
  return ["run", "--on", machine, "--bg", "--json", "--name", name, "--", "sh", "-c", wrapLong(script), "remote-workers", ...args]
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })
}

/** What cleaning up a terminal could confirm. */
type Cleanup = { stop: "killed" | "exited" | "stopped" | "unconfirmed"; removed: boolean; notes: string[] }

/**
 * Runs a long step on a machine with `hc run --bg`, which has no 600 s cap: starts it, polls `hc get --json`
 * until it finishes, reads its screen with `hc read --json` and removes the terminal. One deadline covers the
 * launch, every poll and the final check; at the deadline, or on abort, it kills the terminal, confirms that it
 * stopped and removes it. A terminal whose launch reply was lost is found again by its name. The output is the
 * terminal's, so stdout and stderr are merged. Cleanup it could not confirm is said in the result, never assumed.
 */
async function runLong(
  machine: string,
  script: string,
  args: readonly string[],
  options: RunOptions,
  exec: Exec,
  env: NodeJS.ProcessEnv,
  pollMs: number,
): Promise<RunResult> {
  const bin = hcBin(env)
  const deadline = Date.now() + options.timeoutMs
  const remaining = () => deadline - Date.now()
  const call = (argv: string[]) => exec(bin, argv, { env, timeoutMs: HC_CALL_TIMEOUT_MS, maxBytes: 2 * MAX_OUTPUT_BYTES })
  // Launch and polls are bound by what is left of the deadline and by the abort signal; cleanup is not.
  const bounded = (argv: string[]) =>
    exec(bin, argv, {
      env,
      timeoutMs: Math.max(1, Math.min(HC_CALL_TIMEOUT_MS, remaining())),
      signal: options.signal,
      maxBytes: 2 * MAX_OUTPUT_BYTES,
    })
  const fail = (error: string, stderr = ""): RunResult => ({ code: null, stdout: "", stderr, error })
  const timedOut = () => `timed out after ${options.timeoutMs} ms`
  const name = terminalName()
  const started = await bounded(hcRunArgs(machine, name, script, args))
  const launched = started.error === undefined && started.code === 0 ? parseAddress(started.stdout) : undefined
  if (launched === undefined) {
    const why = launchFailure(started, remaining() <= 0 && options.signal?.aborted !== true ? timedOut() : undefined)
    // The terminal may exist although its reply did not arrive: find it by its name and remove it.
    const found = await findTerminal(call, machine, name)
    if (typeof found === "string") {
      const note = found === "absent" ? "" : `; whether a terminal named ${name} was left on ${machine} could not be checked`
      return fail(`${why}${note}`, started.stderr)
    }
    const cleanup = await cleanUp(call, found.address)
    return fail(`${why}; ${describeCleanup(found.address, cleanup)}`, started.stderr)
  }
  const address = launched
  const finish = async (result: RunResult, kill: boolean): Promise<RunResult> => {
    const cleanup: Cleanup = { stop: kill ? "unconfirmed" : "exited", removed: false, notes: [] }
    let screen = ""
    let complete = false
    if (kill) Object.assign(cleanup, await cleanUp(call, address, { remove: false }))
    const read = await call(["read", "--json", "--lines", String(READ_LINES), address])
    const data = read.code === 0 && read.error === undefined ? parseJson(read.stdout) : undefined
    // Only CRLF line endings are normalized; a lone \r stays and fails the validation.
    if (typeof data?.text === "string") screen = data.text.replaceAll("\r\n", "\n")
    complete = data?.complete === true
    const removal = await cleanUp(call, address, { kill: false, stopped: kill ? cleanup.stop !== "unconfirmed" : true })
    cleanup.removed = removal.removed
    cleanup.notes.push(...removal.notes)
    let merged: RunResult = result
    if (result.error === undefined) {
      const decoded = complete ? decodeScreen(screen) : { stdout: "", stderr: screen, error: "hc read did not return the whole screen" }
      merged =
        decoded.error === undefined
          ? { ...result, stdout: decoded.stdout, stderr: decoded.stderr }
          : { code: null, stdout: "", stderr: decoded.stderr, error: `unreadable output of terminal ${address}: ${decoded.error}` }
    } else {
      merged = { ...result, stderr: screen }
    }
    if (kill) merged = { ...merged, error: `${merged.error}; ${describeCleanup(address, cleanup)}` }
    else if (cleanup.notes.length > 0 || !cleanup.removed) merged = { ...merged, cleanupWarning: describeCleanup(address, cleanup) }
    return merged
  }
  let failures = 0
  for (;;) {
    if (options.signal?.aborted) return finish(fail("aborted"), true)
    if (remaining() <= 0) return finish(fail(timedOut()), true)
    const got = await bounded(["get", "--json", address])
    // A deadline or an abort that passed during the poll beats whatever the poll said, even `finished`.
    if (options.signal?.aborted) return finish(fail("aborted"), true)
    if (remaining() <= 0) return finish(fail(timedOut()), true)
    const info = got.code === 0 && got.error === undefined ? parseJson(got.stdout) : undefined
    if (info === undefined) {
      failures += 1
      if (failures >= POLL_FAILURES) return finish(fail(`hc get failed ${failures} times: ${hcError(got)}`), true)
    } else {
      failures = 0
      if (info.state === "finished") {
        if (typeof info.exit_code === "number") return finish({ code: info.exit_code, stdout: "", stderr: "" }, false)
        const why = typeof info.reason === "string" ? ` (${info.reason})` : ""
        return finish(fail(`the program did not exit${why}`), false)
      }
    }
    await sleep(Math.min(pollMs, Math.max(0, remaining())), options.signal)
  }
}

type CallFn = (argv: string[]) => Promise<RunResult>

/**
 * The terminal called `name` on `machine`, "absent" when `hc ls --all` lists none by that name, or "unknown" when it
 * could not tell: the listing failed, has no `terminals` array, or shows the machine not connected.
 */
async function findTerminal(call: CallFn, machine: string, name: string): Promise<string | { address: string }> {
  const got = await call(["get", "--json", name])
  const direct = got.code === 0 && got.error === undefined ? parseAddress(got.stdout) : undefined
  if (direct !== undefined) return { address: direct }
  const listed = await call(["ls", "--all", "--json"])
  if (listed.code !== 0 || listed.error !== undefined) return "unknown"
  const data = parseJson(listed.stdout)
  if (data === undefined || !Array.isArray(data.terminals)) return "unknown"
  if (Array.isArray(data.machines)) {
    const entry = data.machines.find((row) => isRecord(row) && row.name === machine)
    if (isRecord(entry) && entry.state !== "connected") return "unknown"
  }
  for (const row of data.terminals) {
    if (!isRecord(row) || typeof row.address !== "string") continue
    if (row.name === name || row.address === name || row.address.endsWith(`/${name}`)) return { address: row.address }
  }
  return "absent"
}

/** Whether hc's reply names this terminal: the same address, with or without a `machine/` prefix. */
function sameTerminal(reply: unknown, address: string): boolean {
  return typeof reply === "string" && reply !== "" && (reply === address || address.endsWith(`/${reply}`) || reply.endsWith(`/${address}`))
}

/**
 * Kills a terminal, confirms with `hc get` that it finished, then removes it and checks the result. A terminal
 * that is not confirmed stopped is not removed. Every step that cannot be confirmed is a note.
 */
async function cleanUp(
  call: CallFn,
  address: string,
  options: { kill?: boolean; remove?: boolean; stopped?: boolean } = {},
): Promise<Cleanup> {
  const notes: string[] = []
  const reply = (result: RunResult) => (result.code === 0 && result.error === undefined ? parseJson(result.stdout) : undefined)
  let stop: Cleanup["stop"] = options.stopped === true ? "exited" : "unconfirmed"
  if (options.kill !== false) {
    // hc answers `kill` with the terminal's record; only a reply that names this terminal acknowledges it.
    const killed = await call(["kill", "--json", address])
    const killReply = reply(killed)
    const acknowledged = sameTerminal(killReply?.address, address)
    if (!acknowledged) notes.push(`kill failed: ${killReply !== undefined ? "hc did not acknowledge it" : hcError(killed)}`)
    for (let attempt = 0; attempt < 5 && stop === "unconfirmed"; attempt++) {
      const info = reply(await call(["get", "--json", address]))
      // hc's reason says killed, but without an acknowledged kill it is only known to have stopped.
      if (info?.state === "finished") stop = info.reason === "killed" ? (acknowledged ? "killed" : "stopped") : "exited"
      else if (attempt < 4) await sleep(200)
    }
    if (stop === "unconfirmed") notes.push("it was not confirmed stopped")
  }
  if (options.remove === false) return { stop, removed: false, notes }
  if (stop === "unconfirmed") {
    notes.push("it was not removed because it was not confirmed stopped")
    return { stop, removed: false, notes }
  }
  // hc answers `rm` with {"removed": <address>}; any other reply, even a JSON object, confirms nothing.
  const gone = await call(["rm", "--json", address])
  const goneReply = reply(gone)
  const removedOk = sameTerminal(goneReply?.removed, address)
  if (!removedOk) notes.push(`rm failed: ${goneReply !== undefined ? "hc did not acknowledge the removal" : hcError(gone)}`)
  return { stop, removed: removedOk, notes }
}

function describeCleanup(address: string, cleanup: Cleanup): string {
  const state = {
    killed: "was killed",
    exited: "had exited on its own",
    stopped: "was confirmed stopped",
    unconfirmed: "could not be confirmed killed",
  }[cleanup.stop]
  const parts = [`the terminal ${address} ${state}`]
  if (cleanup.stop !== "unconfirmed") parts.push(cleanup.removed ? "and removed" : "but could not be confirmed removed")
  const text = parts.join(" ")
  return cleanup.notes.length === 0 ? text : `${text} (${cleanup.notes.join("; ")})`
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const data: unknown = JSON.parse(text)
    return isRecord(data) && !("error" in data) ? data : undefined
  } catch {
    return undefined
  }
}

function parseAddress(text: string): string | undefined {
  const address = parseJson(text)?.address
  return typeof address === "string" && address !== "" ? address : undefined
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Strict base64 of the lines between two markers: no stray line, canonical padding. Undefined when malformed. */
function decodeBase64(lines: readonly string[]): string | undefined {
  // A terminal screen may hold blank lines; they carry no data and cannot form a marker.
  const kept = lines.filter((line) => line !== "")
  if (kept.some((line) => !/^[A-Za-z0-9+/]+={0,2}$/.test(line))) return undefined
  const joined = kept.join("")
  if (!BASE64.test(joined)) return undefined
  const bytes = Buffer.from(joined, "base64")
  return bytes.toString("base64") === joined ? bytes.toString("utf8") : undefined
}

/**
 * The stdout and stderr of {@link wrapLong}'s markers. The screen must hold exactly one `RW-OUT`, one `RW-ERR` and
 * one `RW-END` line, in that order, with strict base64 between them and nothing but blank lines after the end. Any
 * other screen is an `error`, with no stdout and the screen as the stderr.
 */
export function decodeScreen(screen: string): { stdout: string; stderr: string; error?: string } {
  const bad = (error: string) => ({ stdout: "", stderr: screen, error })
  const lines = screen.split("\n")
  const at = (marker: string) => lines.flatMap((line, index) => (line === marker ? [index] : []))
  const [out, err, end] = [at("RW-OUT"), at("RW-ERR"), at("RW-END")]
  if (out.length !== 1 || err.length !== 1 || end.length !== 1)
    return bad(`expected one RW-OUT, RW-ERR and RW-END line, found ${out.length}, ${err.length} and ${end.length}`)
  const [o, e, n] = [out[0] as number, err[0] as number, end[0] as number]
  if (!(o < e && e < n)) return bad("the RW-OUT, RW-ERR and RW-END lines are out of order")
  // The terminal pads the screen with empty lines; anything else after the end marker, even spaces, is output.
  if (lines.slice(n + 1).some((line) => line !== "")) return bad("output after the RW-END line")
  const stdout = decodeBase64(lines.slice(o + 1, e))
  const stderr = decodeBase64(lines.slice(e + 1, n))
  if (stdout === undefined || stderr === undefined) return bad("the output is not valid base64")
  return { stdout, stderr }
}

/**
 * Why a launch gave no terminal address. `deadline` is the run's own timeout message when the launch
 * call timed out because the run's deadline ran out, so the caller sees the deadline, not the slice of
 * it the launch call was given. Any other launch error keeps its own cause.
 */
export function launchFailure(started: RunResult, deadline: string | undefined): string {
  if (started.error !== undefined) return deadline !== undefined && started.error.startsWith("timed out after ") ? deadline : started.error
  if (started.code !== 0) return `hc run failed: ${hcError(started)}`
  return "hc run returned no terminal address"
}

function hcError(raw: RunResult): string {
  return raw.error ?? lastLine(raw.stderr) ?? lastLine(raw.stdout) ?? `exit ${raw.code}`
}

/** Runs scripts on one hc machine: `hc exec --on` for short probes, `hc run --bg` for a `long` step. */
export function hcTransport(
  machine: Machine,
  exec: Exec = execBounded,
  env: NodeJS.ProcessEnv = process.env,
  pollMs: number = POLL_INTERVAL_MS,
): Transport {
  return {
    machine: machine.label,
    async run(script, args, options) {
      if (options.long === true) return runLong(machine.label, script, args, options, exec, env, pollMs)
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
