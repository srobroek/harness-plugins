/**
 * An hc inspector for pi-subagents.
 *
 * pi-subagents opens its inspector through a host plugin: Herdr's TUI, Ghostty or tmux. Under Herdr desktop the pi
 * session runs in an hc (herdr-core) terminal instead, which sets only `HC_TERMINAL_ID`, so none of those applies.
 * This provider gives that session one side terminal: an hc terminal carrying the parent's `herdr.space` and
 * `herdr.tab` labels, which Herdr desktop shows as a pane in the parent's tab. hc talks to its own machine's core, so
 * the same calls work for a pi session on a remote hc machine.
 *
 * The side terminal runs {@link HOST_SOURCE}, a small loop that runs the inspector named in a target file. Opening
 * another inspector rewrites that file, and the loop swaps the runner in place, so the pane stays where it is.
 */

import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { homedir } from "node:os"
import * as path from "node:path"

/** The pi-subagents inspector types this provider uses (pi-subagents/inspectors, registration protocol v1). */
export interface InspectorTarget {
  runId: string
  asyncDir: string
  index?: number
  status: { cwd?: string; state: string; steps?: unknown[] }
}
export interface InspectorContext {
  cwd: string
  signal?: AbortSignal
  env: NodeJS.ProcessEnv
  now?: () => Date
  target: InspectorTarget
}
export interface InspectorLaunch {
  executable: string
  argv: string[]
  displayCommand: string
  allowSteer: boolean
  allowStop: boolean
  sessionRoots: string[]
}
export interface InspectorParams {
  focus?: boolean
}
export interface InspectorResult {
  content: { type: "text"; text: string }[]
  isError?: true
  details: { mode: "management"; results: [] }
}
export interface InspectorPlugin {
  readonly name: string
  available(context: InspectorContext): Promise<boolean> | boolean
  owns(context: InspectorContext): boolean
  open(context: InspectorContext, launch: InspectorLaunch, params: InspectorParams): Promise<InspectorResult>
  status?(context: InspectorContext): Promise<InspectorResult>
  close?(context: InspectorContext): Promise<InspectorResult>
}

export const PLUGIN_NAME = "hc"
export const LABEL_SPACE = "herdr.space"
export const LABEL_TAB = "herdr.tab"
/** Marks the side terminal, with the parent terminal's address as its value. */
export const LABEL_INSPECTOR = "pi.inspector"

/** What an hc call returned. `code` is null when hc could not be started or was killed. */
export type HcResult = { code: number | null; stdout: string; stderr: string }
export type Hc = (args: string[], signal?: AbortSignal) => Promise<HcResult>

export type Deps = {
  hc: Hc
  /** Holds the target files; default `$XDG_STATE_HOME/pi-herdr-core` or `~/.local/state/pi-herdr-core`. */
  stateDir: string
}

/** The target file the side terminal's loop watches. `seq` changes on every open, so reopening restarts it. */
export type HostTarget = {
  seq: string
  runId: string
  index?: number
  cwd: string
  executable: string
  argv: string[]
}

/** Written to `<asyncDir>/inspectors/hc[-<index>].json`; `owns`, `status` and `close` read it. */
export type Binding = {
  schemaVersion: 1
  kind: "hc-inspector"
  runId: string
  asyncDir: string
  childIndex?: number
  terminal: string
  name: string
  targetFile: string
  seq: string
  openedAt: string
  command: string
}

function result(text: string, isError = false): InspectorResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true as const } : {}), details: { mode: "management", results: [] } }
}

function label(target: InspectorTarget): string {
  return `async run ${target.runId}${target.index === undefined ? "" : ` child ${target.index}`}`
}

/** The parent's hc terminal address, or undefined outside hc. */
export function parentTerminal(env: NodeJS.ProcessEnv): string | undefined {
  const id = env.HC_TERMINAL_ID?.trim()
  return id ? id : undefined
}

/** hc names are 1-32 of a-z 0-9 - _ and unique among live terminals: one side terminal per parent. */
export function sideTerminalName(parent: string): string {
  return `pi-inspect-${parent.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`.slice(0, 32)
}

export function defaultStateDir(env: NodeJS.ProcessEnv, home = homedir()): string {
  const base = env.XDG_STATE_HOME?.trim() || path.join(home, ".local", "state")
  return path.join(base, "pi-herdr-core")
}

export function targetFilePath(stateDir: string, parent: string): string {
  return path.join(stateDir, `inspect-${sideTerminalName(parent)}.json`)
}

export function bindingPath(asyncDir: string, index?: number): string {
  return path.join(asyncDir, "inspectors", `hc${index === undefined ? "" : `-${index}`}.json`)
}

function writeAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temp, file)
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

function parseJsonText(text: string | undefined): object | undefined {
  if (text === undefined) return undefined
  try {
    const value: object | null = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function readHostTarget(file: string): HostTarget | undefined {
  return parseHostTarget(parseJsonText(readText(file)))
}

export function parseBinding(value: object | undefined): Binding | undefined {
  if (!value) return undefined
  const b = value as Record<string, unknown>
  if (b.schemaVersion !== 1 || b.kind !== "hc-inspector") return undefined
  for (const key of ["runId", "asyncDir", "terminal", "name", "targetFile", "seq", "openedAt", "command"]) {
    if (typeof b[key] !== "string") return undefined
  }
  if (b.childIndex !== undefined && (!Number.isInteger(b.childIndex) || (b.childIndex as number) < 0)) return undefined
  return value as Binding
}

/** The binding for exactly this target: same run, same child, same run directory. */
export function readBindingForTarget(target: InspectorTarget): Binding | undefined {
  const binding = parseBinding(parseJsonText(readText(bindingPath(target.asyncDir, target.index))))
  if (!binding || binding.runId !== target.runId || binding.childIndex !== target.index) return undefined
  try {
    if (fs.realpathSync(binding.asyncDir) !== fs.realpathSync(target.asyncDir)) return undefined
  } catch {
    return undefined
  }
  return binding
}

export function parseHostTarget(value: object | undefined): HostTarget | undefined {
  if (!value) return undefined
  const t = value as Record<string, unknown>
  if (typeof t.seq !== "string" || typeof t.runId !== "string" || typeof t.cwd !== "string" || typeof t.executable !== "string") return undefined
  if (!Array.isArray(t.argv) || !t.argv.every((a) => typeof a === "string")) return undefined
  return value as HostTarget
}

type TerminalInfo = { address: string; state: string; labels: Record<string, string> }

function parseTerminal(stdout: string): TerminalInfo | undefined {
  const d = parseJsonText(stdout) as Record<string, unknown> | undefined
  if (!d || typeof d.address !== "string" || typeof d.state !== "string") return undefined
  const labels = d.labels && typeof d.labels === "object" && !Array.isArray(d.labels) ? (d.labels as Record<string, string>) : {}
  return { address: d.address, state: d.state, labels }
}

async function getTerminal(hc: Hc, address: string, signal?: AbortSignal): Promise<TerminalInfo | undefined> {
  const r = await hc(["get", address, "--json"], signal)
  return r.code === 0 ? parseTerminal(r.stdout) : undefined
}

function hcError(what: string, r: HcResult): string {
  const detail = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")
  return `hc inspector error: ${what} failed${r.code === null ? " (hc did not run)" : ` (exit ${r.code})`}${detail ? `: ${detail}` : ""}`
}

/**
 * The argv that starts a side terminal: hc places it in the parent's Herdr tab when the parent carries both labels.
 * Without them (plain hc, no Herdr window) it stays a child terminal, which `hc attach` shows.
 */
export function sideTerminalRunArgs(input: {
  name: string
  parent: string
  parentLabels: Record<string, string>
  cwd: string
  executable: string
  targetFile: string
}): string[] {
  const space = input.parentLabels[LABEL_SPACE]
  const tab = input.parentLabels[LABEL_TAB]
  const placement = space && tab ? ["--label", `${LABEL_SPACE}=${space}`, "--label", `${LABEL_TAB}=${tab}`] : []
  return [
    "run", "--bg", "--json", "--no-notify",
    "--name", input.name,
    "--cwd", input.cwd,
    "--label", `${LABEL_INSPECTOR}=${input.parent}`,
    ...placement,
    "--", input.executable, "--input-type=module", "-e", HOST_SOURCE, input.targetFile,
  ]
}

export function createHcInspector(deps: Deps): InspectorPlugin {
  const { hc, stateDir } = deps
  return {
    name: PLUGIN_NAME,
    available: (context) => parentTerminal(context.env) !== undefined,
    owns: (context) => readBindingForTarget(context.target) !== undefined,

    async open(context, launch, params) {
      const parent = parentTerminal(context.env)
      if (!parent) return result("hc inspector error: this pi session is not in an hc terminal (HC_TERMINAL_ID is unset).", true)
      const name = sideTerminalName(parent)
      const targetFile = targetFilePath(stateDir, parent)
      const cwd = context.target.status.cwd ?? context.cwd
      const seq = randomUUID()
      const hostTarget: HostTarget = {
        seq,
        runId: context.target.runId,
        ...(context.target.index === undefined ? {} : { index: context.target.index }),
        cwd,
        executable: launch.executable,
        argv: launch.argv,
      }
      writeAtomic(targetFile, hostTarget)

      let terminal: string
      let reused = false
      const existing = await getTerminal(hc, name, context.signal)
      if (existing?.state === "live") {
        terminal = existing.address
        reused = true
      } else {
        const parentInfo = await getTerminal(hc, parent, context.signal)
        const r = await hc(sideTerminalRunArgs({ name, parent, parentLabels: parentInfo?.labels ?? {}, cwd, executable: launch.executable, targetFile }), context.signal)
        const started = r.code === 0 ? parseTerminal(r.stdout) : undefined
        if (!started) return result(hcError("starting the side terminal", r), true)
        terminal = started.address
      }

      const binding: Binding = {
        schemaVersion: 1,
        kind: "hc-inspector",
        runId: context.target.runId,
        asyncDir: context.target.asyncDir,
        ...(context.target.index === undefined ? {} : { childIndex: context.target.index }),
        terminal,
        name,
        targetFile,
        seq,
        openedAt: (context.now?.() ?? new Date()).toISOString(),
        command: launch.displayCommand,
      }
      writeAtomic(bindingPath(context.target.asyncDir, context.target.index), binding)
      const controls = [launch.allowSteer ? "steer <message>" : undefined, launch.allowStop ? "stop" : undefined, "status"].filter(Boolean).join(", ")
      const focus = params.focus ? " hc cannot move focus; click the pane to type in it." : ""
      return result(
        `${reused ? "Switched" : "Opened"} the hc side terminal ${terminal} to the inspector for ${label(context.target)}. ` +
          `Closing it does not stop the run.\nControls inside the pane: ${controls}.${focus}`,
      )
    },

    status: (context) => inspectorStatus(hc, context),
    close: (context) => closeInspector(hc, context),
  }
}

async function inspectorStatus(hc: Hc, context: InspectorContext): Promise<InspectorResult> {
  const binding = readBindingForTarget(context.target)
  if (!binding) return result(`No hc inspector binding exists for ${label(context.target)}.`)
  const live = await getTerminal(hc, binding.terminal, context.signal)
  const current = readHostTarget(binding.targetFile)
  const run = `Run state: ${context.target.status.state}`
  if (live?.state !== "live") return result(`The hc side terminal ${binding.terminal} for ${label(context.target)} is closed.\n${run}`)
  if (current?.seq !== binding.seq) {
    return result(`The hc side terminal ${binding.terminal} now shows async run ${current?.runId ?? "unknown"}, not ${label(context.target)}.\n${run}`)
  }
  return result(`The hc side terminal ${binding.terminal} shows the inspector for ${label(context.target)}.\n${run}\nBinding: ${bindingPath(context.target.asyncDir, context.target.index)}`)
}

async function closeInspector(hc: Hc, context: InspectorContext): Promise<InspectorResult> {
  const binding = readBindingForTarget(context.target)
  if (!binding) return result(`No hc inspector binding exists for ${label(context.target)}.`)
  const shows = () => readHostTarget(binding.targetFile)?.seq === binding.seq
  let showing = shows()
  if (showing) {
    const live = await getTerminal(hc, binding.terminal, context.signal)
    // An open for another run may have retargeted the pane during that lookup: check again before the kill.
    showing = shows()
    if (showing && live?.state === "live") {
      const r = await hc(["kill", binding.terminal], context.signal)
      if (r.code !== 0) return result(hcError(`closing ${binding.terminal}`, r), true)
    }
  }
  fs.rmSync(bindingPath(context.target.asyncDir, context.target.index), { force: true })
  return result(
    showing
      ? `Closed the hc side terminal ${binding.terminal} for ${label(context.target)}. The subagent run was not stopped.`
      : `The hc side terminal ${binding.terminal} shows another run, so it stays open; removed the binding for ${label(context.target)}.`,
  )
}

/** The stderr of an hc run; when hc printed nothing but the run failed (missing binary, timeout), the error's own message. */
export function execHcStderr(stderr: string, error: Error | null): string {
  if (stderr || !error) return stderr
  return error.message.slice(0, 1000)
}

/** Runs hc with no shell, bounded so a stuck core cannot hang the inspector action. */
export function execHc(bin = "hc", timeoutMs = 15_000): Hc {
  return (args, signal) =>
    new Promise((resolve) => {
      execFile(bin, args, { timeout: timeoutMs, signal, maxBuffer: 4 * 1024 * 1024, env: process.env }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0
        resolve({ code, stdout: String(stdout ?? ""), stderr: execHcStderr(String(stderr ?? ""), error) })
      })
    })
}

/**
 * The side terminal's program, run as `node --input-type=module -e HOST_SOURCE <target-file>`.
 *
 * It runs the inspector named in the target file with the terminal's stdio, and polls the file: a new `seq` stops the
 * running inspector (SIGTERM, then SIGKILL after two seconds) and starts the new one. When an inspector exits on its
 * own the loop waits for the next open. Ctrl+C ends the loop and closes the pane.
 */
export const HOST_SOURCE = String.raw`
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
const file = process.argv[1];
let child = null, seq = null, pending = null;
const read = () => { try { const t = JSON.parse(readFileSync(file, "utf8")); return t && typeof t.seq === "string" && typeof t.executable === "string" && Array.isArray(t.argv) ? t : null; } catch { return null; } };
const banner = (t) => process.stdout.write("\x1b[2J\x1b[3J\x1b[H\x1b[2mpi-herdr-core inspector: async run " + t.runId + (t.index === undefined ? "" : " child " + t.index) + "\x1b[0m\n");
const start = (t) => {
  seq = t.seq; banner(t);
  const c = spawn(t.executable, t.argv, { cwd: t.cwd, stdio: "inherit" });
  child = c;
  const settle = (how) => {
    if (child !== c) return;
    child = null;
    if (pending) { const next = pending; pending = null; start(next); return; }
    process.stdout.write("\n\x1b[2mInspector ended (" + how + "). Waiting for the next inspect; Ctrl+C closes this pane.\x1b[0m\n");
  };
  c.on("error", (e) => {
    process.stdout.write("Inspector failed to start: " + e.message + "\n");
    if (c.pid === undefined) settle("did not start");
  });
  c.on("exit", (code, signal) => settle(signal ?? "exit " + code));
};
const tick = () => {
  const t = read();
  if (!t || t.seq === seq || (pending && pending.seq === t.seq)) return;
  if (!child) { start(t); return; }
  pending = t;
  const c = child;
  c.kill("SIGTERM");
  setTimeout(() => { if (child === c) c.kill("SIGKILL"); }, 2000).unref();
};
process.on("SIGINT", () => { if (child) child.kill("SIGTERM"); process.exit(130); });
process.on("SIGTERM", () => { if (child) child.kill("SIGTERM"); process.exit(143); });
tick();
if (!seq) process.stdout.write("Waiting for an inspector target in " + file + "\n");
setInterval(tick, 300);
`
