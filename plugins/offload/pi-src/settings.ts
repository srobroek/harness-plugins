/**
 * pi-subagents' own machine settings: `subagents.machines.<label>.cwd`, the repository root a
 * machine-placed child starts in. offload keeps no settings of its own. It reads these entries for the
 * doctor's flags and writes one entry after a successful provision, keeping every other key and the
 * file's formatting (jsonc-parser edits in place).
 */

import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser"

/** pi's user settings file; `PI_CODING_AGENT_DIR` moves the agent directory, as in pi. */
export function userSettingsPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent"), "settings.json")
}

/** A project's pi settings file. */
export function projectSettingsPath(cwd: string): string {
  return join(cwd, ".pi", "settings.json")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

type Read = { ok: true; data: Record<string, unknown>; text: string } | { ok: false; error: string }

function readSettings(path: string): Read {
  if (!existsSync(path)) return { ok: true, data: {}, text: "" }
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    return { ok: false, error: `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const errors: ParseError[] = []
  const data: unknown = text.trim() === "" ? {} : parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isRecord(data)) return { ok: false, error: `${path} is not a JSON object` }
  return { ok: true, data, text }
}

/** `subagents.machines` as label to cwd (undefined when an entry has no string cwd). */
export function machineEntries(data: Record<string, unknown>): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>()
  const subagents = data.subagents
  const machines = isRecord(subagents) ? subagents.machines : undefined
  if (!isRecord(machines)) return out
  for (const [label, entry] of Object.entries(machines))
    out.set(label, isRecord(entry) && typeof entry.cwd === "string" ? entry.cwd : undefined)
  return out
}

export type MachineSettings = { entries: Map<string, string | undefined>; errors: string[] }

/** The machine entries of the user and project settings, project winning as in pi-subagents. */
export function readMachineSettings(paths: readonly string[]): MachineSettings {
  const entries = new Map<string, string | undefined>()
  const errors: string[] = []
  for (const path of paths) {
    const read = readSettings(path)
    if (!read.ok) {
      errors.push(read.error)
      continue
    }
    for (const [label, cwd] of machineEntries(read.data)) if (cwd !== undefined || !entries.has(label)) entries.set(label, cwd)
  }
  return { entries, errors }
}

export type CwdWrite =
  | { status: "written" | "kept"; path: string; cwd: string }
  | { status: "skipped"; path: string; reason: string }

/** proper-lockfile's defaults, which pi's settings manager uses: a `<file>.lock` directory, stale after 10 s. */
const LOCK_STALE_MS = 10_000
const LOCK_ATTEMPTS = 10
const LOCK_DELAY_MS = 20

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Runs `fn` holding pi's settings lock on `path`: the `<path>.lock` directory that proper-lockfile,
 * and so pi's settings manager, creates. A lock older than proper-lockfile's stale limit is taken over,
 * as proper-lockfile does. Retries like pi (10 attempts, 20 ms apart); undefined when the lock stays held.
 */
export function withSettingsLock<T>(path: string, fn: () => T): T | undefined {
  const lock = `${path}.lock`
  mkdirSync(dirname(path), { recursive: true })
  for (let attempt = 1; attempt <= LOCK_ATTEMPTS; attempt += 1) {
    try {
      mkdirSync(lock)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      let stale = false
      try {
        stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS
      } catch {
        // The holder released it between mkdir and stat; retry at once.
        continue
      }
      if (stale) rmSync(lock, { recursive: true, force: true })
      else sleepSync(LOCK_DELAY_MS)
      continue
    }
    try {
      return fn()
    } finally {
      rmSync(lock, { recursive: true, force: true })
    }
  }
  return undefined
}

/**
 * Sets `subagents.machines.<label>.cwd` in the settings file at `path` when the entry has no cwd.
 * An entry with the same cwd is kept; one with another cwd is left alone and reported, since the
 * user chose it. The read, edit and write run under pi's settings lock, so a concurrent pi write is
 * not lost; the file is replaced by rename with its old mode (0600 for a new file), so a reader never
 * sees half a file and the permissions never widen.
 */
export function writeMachineCwd(path: string, label: string, cwd: string): CwdWrite {
  try {
    const result = withSettingsLock(path, () => writeLocked(path, label, cwd))
    return result ?? { status: "skipped", path, reason: `${path} is locked by another writer; try again` }
  } catch (error) {
    return { status: "skipped", path, reason: `cannot lock ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function writeLocked(path: string, label: string, cwd: string): CwdWrite {
  const read = readSettings(path)
  if (!read.ok) return { status: "skipped", path, reason: read.error }
  const current = machineEntries(read.data).get(label)
  if (current === cwd) return { status: "kept", path, cwd }
  if (current !== undefined)
    return { status: "skipped", path, reason: `subagents.machines.${label}.cwd is already ${current}; left as it is` }
  const base = read.text.trim() === "" ? "{}\n" : read.text
  const edits = modify(base, ["subagents", "machines", label, "cwd"], cwd, { formattingOptions: { insertSpaces: true, tabSize: 2 } })
  const next = applyEdits(base, edits)
  const temp = join(dirname(path), `.settings.json.${randomUUID()}.tmp`)
  try {
    const mode = existsSync(path) ? statSync(path).mode & 0o7777 : 0o600
    writeFileSync(temp, next.endsWith("\n") ? next : `${next}\n`, { flag: "wx", mode })
    chmodSync(temp, mode)
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    return { status: "skipped", path, reason: `cannot write ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
  return { status: "written", path, cwd }
}
