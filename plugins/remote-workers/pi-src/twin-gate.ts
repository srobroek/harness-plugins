// Steers `subagent` launches between an agent and its remote twin (lib/src/remote-twins.ts):
// a launch with a `machine` names the twin, and a launch without one names the agent.
// It reads the launch shapes pi-subagents 0.90 accepts: a single launch, `tasks`, `chain`, and the
// built-in `parallel` workflow's `args.tasks`. A management call (`action`), another named workflow and
// a workflow script pass: their launches are opaque here (accepted gap).

import { twinFor, twinOf } from "@srobroek/opencode-lib/remote-twins"

const NO_WORKAROUND =
  "Do not work around this refusal with a wrapper, another tool or a subagent; use the named agent, or ask the user for permission."

type Launch = { agent: string; machine: string | undefined }

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** pi-subagents drops the string "null", which some models send for an unset field (#3285). */
const present = <T,>(value: T): T | undefined => (value === "null" ? undefined : value)

/** A non-blank string, trimmed. */
function text(value: unknown): string | undefined {
  const given = present(value)
  return typeof given === "string" && given.trim() !== "" ? given.trim() : undefined
}

/** The agent names of `tasks` and `chain` items, including a chain step's `parallel` items. */
function stepAgents(params: Record<string, unknown>): string[] {
  const items = (value: unknown) => (Array.isArray(value) ? value.map(record).filter((item) => item !== undefined) : [])
  const tasks = items(present(params.tasks))
  const chain = items(present(params.chain))
  return [...tasks, ...chain, ...chain.flatMap((step) => items(step.parallel))].flatMap((item) => text(item.agent) ?? [])
}

/** Every agent a `subagent` call launches, with its machine; empty for a management call or a workflow script. */
export function launchesOf(input: unknown): Launch[] {
  const params = record(input)
  if (params === undefined || text(params.action) !== undefined) return []
  const options = record(present(params.options)) ?? {}
  if (text(options.script) !== undefined) return []
  const machine = text(params.machine) ?? text(options.machine)
  const workflow = present(params.workflow)
  let agents: string[]
  if (workflow === undefined || workflow === false || workflow === "false") {
    agents = [...(text(params.agent) ? [text(params.agent) as string] : []), ...stepAgents(params)]
  } else if (typeof workflow === "string" && workflow.trim() === "parallel") {
    // The built-in parallel resource launches args.tasks; every other resource's args are its own data.
    const args = record(present(params.args)) ?? {}
    agents = stepAgents({ tasks: args.tasks })
  } else {
    agents = []
  }
  return agents.map((agent) => ({ agent, machine }))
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
