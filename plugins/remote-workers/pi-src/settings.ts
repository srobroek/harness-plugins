/**
 * pi-subagents' own machine settings: `subagents.machines.<key>.cwd`, the repository root a
 * machine-placed child starts in. remote-workers keeps no settings of its own and never writes these: provision
 * returns the entry for the user to add, and doctor and cleanup read it the way pi-subagents' placement
 * does (`resolveHerdrMachinePlacement` in `src/runs/shared/herdr-machine.js`), so all three agree on the
 * configured clone.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

/** pi's user settings file; `PI_CODING_AGENT_DIR` moves the agent directory, as in pi. */
export function userSettingsPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent"), "settings.json")
}

/**
 * The project settings file placement reads: `.pi/settings.json` in the nearest directory at or above
 * `cwd` that has one, else in `cwd` itself (pi-subagents' `findProjectRootForSettings`).
 */
export function projectSettingsPath(cwd: string): string {
  let current = resolve(cwd)
  while (true) {
    const candidate = join(current, ".pi", "settings.json")
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current) return join(resolve(cwd), ".pi", "settings.json")
    current = parent
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A settings file as an object; `{}` when missing. Throws on a file that is not JSON, as placement does. */
function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return isRecord(parsed) ? parsed : {}
}

/** The `machines` object of one settings file; throws when it is malformed. */
function machinesOf(settings: Record<string, unknown>, path: string): Record<string, unknown> | undefined {
  const subagents = settings.subagents
  if (!isRecord(subagents) || subagents.machines === undefined) return undefined
  if (!isRecord(subagents.machines)) throw new Error(`${path}: subagents.machines is not an object`)
  return subagents.machines
}

/** The cwd of the first key present in one file's `machines`, as placement selects it; throws on a bad entry. */
function cwdFrom(machines: Record<string, unknown> | undefined, keys: readonly string[], path: string): string | undefined {
  if (machines === undefined) return undefined
  const key = keys.find((candidate) => Object.hasOwn(machines, candidate))
  if (key === undefined) return undefined
  const entry = machines[key]
  if (!isRecord(entry)) throw new Error(`${path}: subagents.machines.${key} is not an object`)
  if (entry.cwd === undefined) return undefined
  if (typeof entry.cwd !== "string" || entry.cwd.trim() === "") throw new Error(`${path}: subagents.machines.${key}.cwd is not a non-empty string`)
  return entry.cwd
}

export type Placement = {
  /** The configured cwd, project settings winning over user settings; undefined when neither sets one. */
  cwd?: string
  /** Why the settings could not be read; a placement lookup would fail the same way. */
  error?: string
  /** `subagents.machines` keys of both files, for the doctor's orphan flag. */
  keys: string[]
}

/**
 * The machine's configured cwd as pi-subagents' placement resolves it: keys `[requested, label, id]`,
 * the first present key in each file, project settings over user settings.
 */
export function placementCwd(paths: { user: string; project: string }, keys: readonly string[]): Placement {
  const unique = [...new Set(keys)]
  try {
    const user = readJsonObject(paths.user)
    const project = paths.project === paths.user ? {} : readJsonObject(paths.project)
    const userMachines = machinesOf(user, paths.user)
    const projectMachines = paths.project === paths.user ? undefined : machinesOf(project, paths.project)
    const cwd = cwdFrom(projectMachines, unique, paths.project) ?? cwdFrom(userMachines, unique, paths.user)
    const all = [...new Set([...Object.keys(userMachines ?? {}), ...Object.keys(projectMachines ?? {})])]
    return { ...(cwd === undefined ? {} : { cwd }), keys: all }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), keys: [] }
  }
}

/** The settings entry the user adds so placement, doctor and cleanup find the clone. remote-workers never writes it. */
export function cwdSuggestion(label: string, cwd: string): { subagents: { machines: Record<string, { cwd: string }> } } {
  return { subagents: { machines: { [label]: { cwd } } } }
}
