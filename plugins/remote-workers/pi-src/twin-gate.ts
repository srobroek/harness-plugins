// Steers `subagent` launches between an agent and its remote twin (lib/src/remote-twins.ts):
// a launch with a `machine` names the twin, and a launch without one names the agent.
// Reads the tool input only; a workflow script's `runs.run` calls are not visible here (accepted gap).

import { twinFor, twinOf } from "@srobroek/opencode-lib/remote-twins"

const NO_WORKAROUND =
  "Do not work around this refusal with a wrapper, another tool or a subagent; use the named agent, or ask the user for permission."

type Launch = { agent: string; machine: string | undefined }

/** A launch's machine: `machine` or `options.machine`, when it names one. `false` clears an inherited one. */
function machineOf(record: Record<string, unknown>, inherited: string | undefined): string | undefined {
  const options = record.options !== null && typeof record.options === "object" ? (record.options as Record<string, unknown>) : {}
  for (const value of [record.machine, options.machine]) {
    if (value === false) return undefined
    if (typeof value === "string" && value.trim() !== "") return value
  }
  return inherited
}

/** Every agent launch in a `subagent` tool input, with the machine it runs on: a single launch, `tasks`, `chain`, workflow `args`. */
export function launchesOf(input: unknown, inherited?: string): Launch[] {
  if (Array.isArray(input)) return input.flatMap((item) => launchesOf(item, inherited))
  if (input === null || typeof input !== "object") return []
  const record = input as Record<string, unknown>
  const machine = machineOf(record, inherited)
  const own = typeof record.agent === "string" ? [{ agent: record.agent, machine }] : []
  const nested = Object.entries(record)
    .filter(([key]) => key !== "options" && key !== "agent")
    .flatMap(([, value]) => launchesOf(value, machine))
  return [...own, ...nested]
}

/** Why the launch names the wrong one of an agent and its twin, or undefined. */
export function twinLaunchProblem(input: unknown): string | undefined {
  for (const { agent, machine } of launchesOf(input)) {
    const twin = twinFor(agent)
    if (machine !== undefined && twin !== undefined)
      return `Launch ${twin} instead of ${agent} on machine ${machine}: pi-subagents refuses to place ${agent}, because it cannot copy its subagentOnlyExtensions to the machine, and ${twin} takes them from the machine's own packages. ${NO_WORKAROUND}`
    const base = twinOf(agent)
    if (machine === undefined && base !== undefined)
      return `Launch ${base} instead of ${agent} when the launch sets no machine: ${agent} loads none of ${base}'s extensions, so locally it runs without them. ${NO_WORKAROUND}`
  }
  return undefined
}
