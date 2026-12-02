/**
 * pi-offload: tools for running leaf agents on Herdr saved machines.
 *
 * `offload_pick`, `offload_provision`, `offload_doctor` and `offload_cleanup` each resolve machines
 * through the Herdr catalog (`herdr machine list --json`), run idempotent scripts there over ssh, and
 * return JSON. The `offload` skill says when to use each one. The only setting offload touches is
 * pi-subagents' own `subagents.machines.<label>.cwd`, which a provision writes when it is missing.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { cleanup, PROBE_SCRIPT, PROBE_TIMEOUT_MS, type ProvisionParams, provision, type UpdateResult } from "./commands.ts"
import { doctor, type GateStep, gateStep, type MachineFacts, PROBE_DEFAULTS_DOC, parseProbe } from "./doctor.ts"
import { pickMachine } from "./pick.ts"
import { type CwdWrite, projectSettingsPath, readMachineSettings, userSettingsPath, writeMachineCwd } from "./settings.ts"
import {
  type Exec,
  execBounded,
  findMachine,
  listMachines,
  localTransport,
  type Machine,
  sshTransport,
  type Transport,
} from "./transport.ts"

/** Test seams; pi never passes these. */
export type Overrides = {
  exec?: Exec
  env?: NodeJS.ProcessEnv
  /** Replaces `herdr machine list --json`. */
  machines?: () => Promise<Machine[] | string>
  /** Replaces ssh: the transport for a saved machine. */
  transport?: (machine: Machine) => Transport
  /** Replaces the home side of the comparisons. */
  home?: (cwd: string) => Transport
  /** Replaces `pi update` on the machine. */
  update?: (transport: Transport, self: boolean, signal?: AbortSignal) => Promise<UpdateResult>
  /** Replaces pi's user settings file. */
  userSettings?: string
}

const machine = Type.String({ description: "Herdr saved machine label or id (herdr machine list)" })
const minFreeGiB = Type.Optional(Type.Number({ description: "Free disk the disk check needs, GiB; default 5" }))
const maxLoadPerCpu = Type.Optional(Type.Number({ description: "Highest load per CPU, lanes included; default 0.8" }))
const cpusPerLane = Type.Optional(Type.Number({ description: "CPUs one placed lane counts as; default 2" }))

const pickParameters = Type.Object({
  machines: Type.Optional(Type.Array(Type.String(), { description: "Labels to consider; default every enabled saved machine" })),
  lanes: Type.Optional(Type.Record(Type.String(), Type.Number(), { description: "Lanes already placed, by label" })),
  minFreeGiB,
  maxLoadPerCpu,
  cpusPerLane,
})

const provisionParameters = Type.Object({
  machine,
  repoUrl: Type.String({ description: "Repository URL to clone; prefer https" }),
  path: Type.Optional(Type.String({ description: "Clone path on the machine, absolute or ~/...; default ~/offload/<repo>" })),
  worktreeRoot: Type.Optional(Type.String({ description: "Worktree root on the machine; default <path>.worktrees" })),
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
  worktreeRoot: Type.Optional(Type.String({ description: "Worktree root the path must sit under; default <clone>.worktrees" })),
})

function json<T extends object>(value: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value }
}

export function offloadTools(overrides: Overrides = {}): ToolDefinition[] {
  const exec = overrides.exec ?? execBounded
  const env = overrides.env ?? process.env
  const catalog = (signal?: AbortSignal) => overrides.machines?.() ?? listMachines({ exec, env, signal })
  const transportOf = (entry: Machine) => overrides.transport?.(entry) ?? sshTransport(entry, exec, env)
  const homeFor = (cwd: string) => overrides.home?.(cwd) ?? localTransport(exec, env, cwd)
  const userSettings = () => overrides.userSettings ?? userSettingsPath(env)

  /** The saved machine a name resolves to, with the catalog, or why there is none. */
  const resolve = async (name: string, signal?: AbortSignal) => {
    const machines = await catalog(signal)
    if (typeof machines === "string") return machines
    const found = findMachine(machines, name)
    return typeof found === "string" ? found : { machine: found, machines }
  }

  const facts = (entry: Machine, machines: readonly Machine[], cwd: string): MachineFacts => {
    const settings = readMachineSettings([userSettings(), projectSettingsPath(cwd)])
    return {
      label: entry.label,
      id: entry.id,
      saved: machines.flatMap((saved) => [saved.label, saved.id]),
      entries: settings.entries,
      errors: settings.errors,
    }
  }

  const pickTool: ToolDefinition<typeof pickParameters> = {
    name: "offload_pick",
    label: "Offload: choose a machine",
    description:
      "Probe Herdr saved machines and pick the one with the most spare CPU after load and placed lanes.\n" +
      "Read-only. Rejects machines below the free-disk limit or that one more lane would push over the load limit. Returns JSON { machine, ranked[], rejected[] }.",
    promptSnippet: "Choose which Herdr machine gets the next remote lane",
    parameters: pickParameters,
    async execute(_id, params, signal) {
      const machines = await catalog(signal)
      if (typeof machines === "string") return json({ ok: false, error: `machine: ${machines}` })
      const names = params.machines ?? machines.filter((entry) => entry.enabled).map((entry) => entry.label)
      const candidates = await Promise.all(
        names.map(async (name) => {
          const found = findMachine(machines, name)
          if (typeof found === "string") return { machine: name, error: found }
          const result = await transportOf(found).run(PROBE_SCRIPT, [""], { timeoutMs: PROBE_TIMEOUT_MS, signal })
          const probe = parseProbe(result.stdout)
          return probe === undefined
            ? { machine: found.label, error: `the probe did not run: ${result.error ?? `exit ${result.code}`}` }
            : { machine: found.label, probe }
        }),
      )
      const pick = pickMachine(candidates, params)
      return json({ ok: pick.machine !== undefined, ...pick })
    },
  }

  const provisionTool: ToolDefinition<typeof provisionParameters> = {
    name: "offload_provision",
    label: "Offload: provision a machine",
    description:
      "Clone or update a repo on a Herdr machine, run its setup and bd bootstrap, then bring its pi gates up to date.\n" +
      "Idempotent. Runs the repository's own setup there (mise, uv, pnpm, bun, else .offload/setup), so use it for trusted repositories only. Writes subagents.machines.<label>.cwd when missing. Returns JSON { ok, path, worktreeRoot, actions, setup, beads, warnings, gates, settings } or { ok: false, error }.",
    promptSnippet: "Provision a Herdr machine with a repository clone before offloading leaf agents to it",
    parameters: provisionParameters,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const resolved = await resolve(params.machine, signal)
      if (typeof resolved === "string") return json({ ok: false, machine: params.machine, error: `machine: ${resolved}` })
      const transport = transportOf(resolved.machine)
      const result = await provision(params as ProvisionParams, transport, signal)
      if (!result.ok) return json(result)
      const gates: GateStep = await gateStep(transport, homeFor(ctx.cwd), result.path, signal, overrides.update)
      const settings: CwdWrite = writeMachineCwd(userSettings(), resolved.machine.label, result.path)
      return json({ ...result, ok: gates.ok, gates, settings })
    },
  }

  const doctorTool: ToolDefinition<typeof doctorParameters> = {
    name: "offload_doctor",
    label: "Offload: check a machine",
    description:
      "Compare a Herdr machine with home: pi, packages, gate plan, clone, disk, load, settings; JSON pass/fail per check.\n" +
      `Read-only unless fix is set: fix runs pi update --extensions there (and --self when its pi is older), then compares again. Never updates home. ${PROBE_DEFAULTS_DOC} Returns JSON { ok, machine, path, checks[{ name, status, detail }], fix }.`,
    promptSnippet: "Check, and with fix update, a Herdr machine before launching remote leaves on it",
    parameters: doctorParameters,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const resolved = await resolve(params.machine, signal)
      const remote = typeof resolved === "string" ? resolved : transportOf(resolved.machine)
      const known = typeof resolved === "string" ? undefined : facts(resolved.machine, resolved.machines, ctx.cwd)
      return json(await doctor(params, remote, homeFor(ctx.cwd), { facts: known, update: overrides.update, signal }))
    },
  }

  const cleanupTool: ToolDefinition<typeof cleanupParameters> = {
    name: "offload_cleanup",
    label: "Offload: remove a remote worktree",
    description:
      "Remove a landed lane's linked worktree of the machine's configured clone; never forces or drops unpushed work.\n" +
      "The clone is subagents.machines.<label>.cwd; the worktree must share its git directory and sit under the worktree root (default <clone>.worktrees) with symlinks resolved. Idempotent: a worktree that is already gone reports state absent. Returns JSON { ok, path, state, branch } or { ok: false, error }.",
    promptSnippet: "Remove a remote lane worktree after its PR has landed",
    parameters: cleanupParameters,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const resolved = await resolve(params.machine, signal)
      if (typeof resolved === "string") return json({ ok: false, machine: params.machine, error: `machine: ${resolved}` })
      const known = facts(resolved.machine, resolved.machines, ctx.cwd)
      if (known.errors.length > 0)
        return json({ ok: false, machine: resolved.machine.label, error: `confine.clone: ${known.errors.join("; ")}` })
      const clone = known.entries.get(resolved.machine.label) ?? known.entries.get(resolved.machine.id)
      return json(await cleanup(params, clone, transportOf(resolved.machine), signal))
    },
  }

  return [pickTool, provisionTool, doctorTool, cleanupTool] as ToolDefinition[]
}

export function createExtension(overrides: Overrides = {}): (pi: ExtensionAPI) => void {
  return (pi) => {
    for (const tool of offloadTools(overrides)) pi.registerTool(tool)
  }
}

export default createExtension()
