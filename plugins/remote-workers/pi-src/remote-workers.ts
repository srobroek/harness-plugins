/**
 * pi-remote-workers: tools for running leaf agents on hc machines.
 *
 * `remote_workers_pick`, `remote_workers_provision`, `remote_workers_doctor` and `remote_workers_cleanup` each resolve machines
 * through the hc catalog (`hc machine ls --json`), run idempotent scripts there with `hc exec --on`, and
 * return JSON. The doctor also reads `herdr machine list --json`, because pi-subagents places leaves on Herdr saved machines. The `remote-workers` skill says when to use each one. The only setting remote-workers touches is
 * pi-subagents' own `subagents.machines.<label>.cwd`, which a provision writes when it is missing.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { cleanup, PROBE_SCRIPT, PROBE_TIMEOUT_MS, type ProvisionParams, provision, type Updater } from "./commands.ts"
import { doctor, type GateStep, gateStep, type MachineFacts, PROBE_DEFAULTS_DOC, readProbe } from "./doctor.ts"
import { pickMachine } from "./pick.ts"
import { cwdSuggestion, placementCwd, projectSettingsPath, userSettingsPath } from "./settings.ts"
import {
  type Exec,
  execBounded,
  findMachine,
  hcTransport,
  listHerdrMachines,
  listMachines,
  localTransport,
  type Machine,
  type Transport,
} from "./transport.ts"
import { twinLaunchProblem } from "./twin-gate.ts"

/** Test seams; pi never passes these. */
export type Overrides = {
  exec?: Exec
  env?: NodeJS.ProcessEnv
  /** Replaces `hc machine ls --json`. */
  machines?: () => Promise<Machine[] | string>
  /** Replaces `herdr machine list --json`: the Herdr saved labels and ids, or why they could not be read. */
  herdrMachines?: () => Promise<string[] | string>
  /** Replaces `hc exec --on`: the transport for a machine. */
  transport?: (machine: Machine) => Transport
  /** Replaces the home side of the comparisons. */
  home?: (cwd: string) => Transport
  /** Replaces `pi update` on the machine. */
  update?: Updater
  /** Replaces pi's user settings file. */
  userSettings?: string
}

const machine = Type.String({ description: "hc machine name or id (hc machine ls)" })
const minFreeGiB = Type.Optional(Type.Number({ description: "Free disk the disk check needs, GiB; default 5" }))
const maxLoadPerCpu = Type.Optional(Type.Number({ description: "Highest load per CPU, lanes included; default 0.8" }))
const cpusPerLane = Type.Optional(Type.Number({ description: "CPUs one placed lane counts as; default 2" }))

const pickParameters = Type.Object({
  machines: Type.Optional(Type.Array(Type.String(), { description: "Labels to consider; default every connected hc machine" })),
  lanes: Type.Optional(Type.Record(Type.String(), Type.Number(), { description: "Lanes already placed, by label" })),
  arch: Type.Optional(Type.String({ description: "Only hosts of this architecture, e.g. x86_64 or aarch64 (amd64 and arm64 are accepted); omit when the task names none" })),
  minFreeGiB,
  maxLoadPerCpu,
  cpusPerLane,
})

const provisionParameters = Type.Object({
  machine,
  repoUrl: Type.String({ description: "Repository URL to clone; prefer https" }),
  path: Type.Optional(Type.String({ description: "Clone path on the machine, absolute or ~/...; default ~/remote-workers/<repo>" })),
})

const doctorParameters = Type.Object({
  machine,
  path: Type.Optional(Type.String({ description: "Clone path on the machine; omit for the capacity probe only" })),
  fix: Type.Optional(Type.Boolean({ description: "Run pi update on the machine when the gates differ, then compare again" })),
  lanes: Type.Optional(Type.Number({ description: "Lanes already placed on the machine" })),
  minFreeGiB,
  maxLoadPerCpu,
  cpusPerLane,
})

const cleanupParameters = Type.Object({
  machine,
  worktree: Type.String({ description: "Linked worktree path on the machine, absolute or ~/..." }),
})

function json<T extends object>(value: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value }
}

export function remoteAgentsTools(overrides: Overrides = {}): ToolDefinition[] {
  const exec = overrides.exec ?? execBounded
  const env = overrides.env ?? process.env
  const catalog = (signal?: AbortSignal) => overrides.machines?.() ?? listMachines({ exec, env, signal })
  const transportOf = (entry: Machine) => overrides.transport?.(entry) ?? hcTransport(entry, exec, env)
  const homeFor = (cwd: string) => overrides.home?.(cwd) ?? localTransport(exec, env, cwd)
  const herdrCatalog = (signal?: AbortSignal) => overrides.herdrMachines?.() ?? listHerdrMachines({ exec, env, signal })
  const userSettings = () => overrides.userSettings ?? userSettingsPath(env)

  /** The saved machine a name resolves to, with the catalog, or why there is none. */
  const resolve = async (name: string, signal?: AbortSignal) => {
    const machines = await catalog(signal)
    if (typeof machines === "string") return machines
    const found = findMachine(machines, name)
    return typeof found === "string" ? found : { machine: found }
  }

  const facts = (requested: string, entry: Machine, herdr: string[] | string, cwd: string): MachineFacts => ({
    label: entry.label,
    id: entry.id,
    ...(typeof herdr === "string" ? { herdrError: herdr } : { saved: herdr }),
    placement: placementCwd({ user: userSettings(), project: projectSettingsPath(cwd) }, [requested, entry.label, entry.id]),
  })

  const pickTool: ToolDefinition<typeof pickParameters> = {
    name: "remote_workers_pick",
    label: "Remote workers: choose a machine",
    description:
      "Probe hc machines and pick the one with the most spare CPU after load and placed lanes.\n" +
      "Read-only. Rejects machines of another `arch`, below the free-disk limit or that one more lane would push over the load limit. Returns JSON { machine, ranked[], rejected[] }.",
    promptSnippet: "Choose which hc machine gets the next remote lane",
    parameters: pickParameters,
    async execute(_id, params, signal) {
      const machines = await catalog(signal)
      if (typeof machines === "string") return json({ ok: false, error: `machine: ${machines}` })
      const names = params.machines ?? machines.filter((entry) => entry.enabled).map((entry) => entry.label)
      const candidates = await Promise.all(
        names.map(async (name) => {
          const found = findMachine(machines, name)
          if (typeof found === "string") return { machine: name, error: found }
          const result = await transportOf(found).run(PROBE_SCRIPT, ["", "capacity"], { timeoutMs: PROBE_TIMEOUT_MS, signal })
          const read = readProbe(result)
          return "error" in read
            ? { machine: found.label, error: `the probe did not run: ${read.error}` }
            : { machine: found.label, probe: read.probe }
        }),
      )
      const pick = pickMachine(candidates, params)
      return json({ ok: pick.machine !== undefined, ...pick })
    },
  }

  const provisionTool: ToolDefinition<typeof provisionParameters> = {
    name: "remote_workers_provision",
    label: "Remote workers: provision a machine",
    description:
      "Clone or update a repo on an hc machine, run its setup and bd bootstrap, then bring its pi gates up to date.\n" +
      "Idempotent. Runs the repository's own setup there (mise, uv, pnpm, bun, else .remote-workers/setup), so use it for trusted repositories only. Never writes settings: when the machine has no subagents.machines cwd, settings.suggestion is the entry to add. Returns JSON { ok, path, worktreeRoot, actions, setup, beads, warnings, gates, settings } or { ok: false, error }.",
    promptSnippet: "Provision an hc machine with a repository clone before placing leaf agents to it",
    parameters: provisionParameters,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const resolved = await resolve(params.machine, signal)
      if (typeof resolved === "string") return json({ ok: false, machine: params.machine, error: `machine: ${resolved}` })
      const transport = transportOf(resolved.machine)
      const result = await provision(params as ProvisionParams, transport, signal)
      if (!result.ok) return json(result)
      const gates: GateStep = await gateStep(transport, homeFor(ctx.cwd), result.path, signal, overrides.update)
      const placement = facts(params.machine, resolved.machine, [], ctx.cwd).placement
      const settings =
        placement.cwd === result.path
          ? { status: "configured", cwd: placement.cwd }
          : {
              status: placement.cwd === undefined ? "missing" : "different",
              ...(placement.cwd === undefined ? {} : { cwd: placement.cwd }),
              ...(placement.error === undefined ? {} : { error: placement.error }),
              suggestion: cwdSuggestion(resolved.machine.label, result.path),
              note: "remote-workers never writes settings; add this entry to pi's user settings or the project's .pi/settings.json",
            }
      return json({ ...result, ok: gates.ok, gates, settings })
    },
  }

  const doctorTool: ToolDefinition<typeof doctorParameters> = {
    name: "remote_workers_doctor",
    label: "Remote workers: check a machine",
    description:
      "Compare an hc machine with home: pi, packages, gate plan, clone, disk, load, settings; JSON pass/fail per check.\n" +
      `Read-only unless fix is set: fix runs pi update --extensions there (and --self when its pi is older), then compares again. Never updates home. ${PROBE_DEFAULTS_DOC} Returns JSON { ok, machine, path, checks[{ name, status, detail }], fix }.`,
    promptSnippet: "Check, and with fix update, an hc machine before launching remote leaves on it",
    parameters: doctorParameters,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const resolved = await resolve(params.machine, signal)
      const remote = typeof resolved === "string" ? resolved : transportOf(resolved.machine)
      const known = typeof resolved === "string" ? undefined : facts(params.machine, resolved.machine, await herdrCatalog(signal), ctx.cwd)
      return json(await doctor(params, remote, homeFor(ctx.cwd), { facts: known, update: overrides.update, signal }))
    },
  }

  const cleanupTool: ToolDefinition<typeof cleanupParameters> = {
    name: "remote_workers_cleanup",
    label: "Remote workers: remove a remote worktree",
    description:
      "Remove a landed lane's linked worktree of the machine's configured clone; never forces or drops unpushed work.\n" +
      "The clone is subagents.machines.<label>.cwd, read as placement reads it; the worktree must share its git directory and sit under <clone>.worktrees with symlinks resolved. Idempotent: a worktree that is already gone reports state absent. Returns JSON { ok, path, state, branch } or { ok: false, error }.",
    promptSnippet: "Remove a remote lane worktree after its PR has landed",
    parameters: cleanupParameters,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const resolved = await resolve(params.machine, signal)
      if (typeof resolved === "string") return json({ ok: false, machine: params.machine, error: `machine: ${resolved}` })
      const placement = facts(params.machine, resolved.machine, [], ctx.cwd).placement
      if (placement.error !== undefined) return json({ ok: false, machine: resolved.machine.label, error: `confine.clone: ${placement.error}` })
      return json(await cleanup(params, placement.cwd, transportOf(resolved.machine), signal))
    },
  }

  return [pickTool, provisionTool, doctorTool, cleanupTool] as ToolDefinition[]
}

export function createExtension(overrides: Overrides = {}): (pi: ExtensionAPI) => void {
  return (pi) => {
    for (const tool of remoteAgentsTools(overrides)) pi.registerTool(tool)
    pi.on("tool_call", (event) => {
      if (event.toolName !== "subagent") return
      const reason = twinLaunchProblem(event.input)
      return reason ? { block: true, reason } : undefined
    })
  }
}

export default createExtension()
