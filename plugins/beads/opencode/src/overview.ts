/**
 * `beads_overview`: run the read-only ledger overview script (`skills/beads-guide/overview.py`)
 * and return its Markdown. OpenCode and pi register the same handler; Claude Code runs the
 * script from its `/beads-overview` command.
 */

import { execFile } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const OVERVIEW_TOOL = "beads_overview"

export const OVERVIEW_DESCRIPTION =
  "Read-only overview of the Beads ledger: needs-you gates, agents at work, blocked beads, a Mermaid map and feature cards.\n" +
  "Scope: current (default; the epic of this session's claim or branch), epics, all, or a bead id; type or label filters give a flat list. " +
  "Returns Markdown. A call you make for your own orientation stays in the transcript: post the overview to the Plannotator Inbox " +
  "only when the user asked for it or ran /beads-overview."

export const OVERVIEW_INPUT = {
  type: "object",
  properties: {
    scope: { type: "string", description: "current (default), epics, all, or a bead id" },
    type: { type: "array", items: { type: "string" }, description: "Only beads of these types, as a flat list" },
    label: { type: "array", items: { type: "string" }, description: "Only beads with all these labels, as a flat list" },
    steps: { type: "boolean", description: "Draw molecule steps as map nodes" },
    closed: { type: "boolean", description: "Keep closed beads in the tables and the map" },
    stale_hours: { type: "number", description: "Hours without an update before a claim with no local lease is stale (default 2)" },
    max_nodes: { type: "integer", description: "Largest map before tasks are left out (default 60)" },
    prs: { type: "boolean", description: "Look up open PRs with gh or glab (default true)" },
    json: { type: "boolean", description: "Return the overview as JSON instead of Markdown" },
  },
  additionalProperties: false,
} as const

/** The shipped script: `opencode/src/`, `opencode/dist/` and `pi/extensions/` all sit one level below `skills/`. */
export const OVERVIEW_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "beads-guide", "overview.py")

/** A cold embedded store takes 30-50 s to open; the script's own bd timeout is 120 s. */
export const OVERVIEW_TIMEOUT_MS = 150_000
const MAX_BUFFER = 8 * 1024 * 1024
/** The script's exit code when no current epic is found; its stdout lists the open epics. */
export const NO_CURRENT_EPIC = 3

export type OverviewParams = {
  scope?: string
  type?: string[]
  label?: string[]
  steps?: boolean
  closed?: boolean
  stale_hours?: number
  max_nodes?: number
  prs?: boolean
  json?: boolean
}

const BEAD_OR_SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u
const WORD = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u

function strings(value: unknown, name: string): string[] | string {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !WORD.test(item)))
    return `${name} must be a list of plain words`
  return value as string[]
}

/** Check the tool input; a string is the refusal. */
export function readOverviewParams(input: unknown): OverviewParams | string {
  if (input === undefined || input === null) return {}
  if (typeof input !== "object" || Array.isArray(input)) return "input must be an object"
  const value = input as Record<string, unknown>
  const known = new Set(Object.keys(OVERVIEW_INPUT.properties))
  const unknown = Object.keys(value).filter((key) => !known.has(key))
  if (unknown.length > 0) return `unknown field ${unknown.join(", ")}`
  const params: OverviewParams = {}
  if (value.scope !== undefined) {
    if (typeof value.scope !== "string" || !BEAD_OR_SCOPE.test(value.scope)) return "scope must be current, epics, all or a bead id"
    params.scope = value.scope
  }
  for (const name of ["type", "label"] as const) {
    if (value[name] === undefined) continue
    const list = strings(value[name], name)
    if (typeof list === "string") return list
    params[name] = list
  }
  for (const name of ["steps", "closed", "prs", "json"] as const) {
    if (value[name] === undefined) continue
    if (typeof value[name] !== "boolean") return `${name} must be true or false`
    params[name] = value[name] as boolean
  }
  if (value.stale_hours !== undefined) {
    if (typeof value.stale_hours !== "number" || !Number.isFinite(value.stale_hours) || value.stale_hours <= 0)
      return "stale_hours must be a positive number"
    params.stale_hours = value.stale_hours
  }
  if (value.max_nodes !== undefined) {
    if (typeof value.max_nodes !== "number" || !Number.isSafeInteger(value.max_nodes) || value.max_nodes < 1)
      return "max_nodes must be a positive integer"
    params.max_nodes = value.max_nodes
  }
  return params
}

/** The script's argv after `python3`; the actor rides `BD_ACTOR` in the environment. */
export function overviewArgs(params: OverviewParams, script = OVERVIEW_SCRIPT): string[] {
  const args = [script, params.scope ?? "current"]
  for (const type of params.type ?? []) args.push("--type", type)
  for (const label of params.label ?? []) args.push("--label", label)
  if (params.steps) args.push("--steps")
  if (params.closed) args.push("--closed")
  if (params.stale_hours !== undefined) args.push("--stale", String(params.stale_hours))
  if (params.max_nodes !== undefined) args.push("--max-nodes", String(params.max_nodes))
  if (params.prs === false) args.push("--no-prs")
  if (params.json) args.push("--json")
  return args
}

export type OverviewExec = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string; code: number | null; killed: boolean }>

const exec: OverviewExec = (file, args, options) =>
  new Promise((resolve) => {
    execFile(file, args, { ...options, shell: false, encoding: "utf8" }, (error, stdout, stderr) => {
      const failure = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null
      const code = failure === null ? 0 : typeof failure.code === "number" ? failure.code : null
      resolve({ stdout: String(stdout), stderr: failure !== null && code === null ? `${stderr}${failure.message}` : String(stderr), code, killed: failure?.killed === true })
    })
  })

export type OverviewOutcome = { ok: boolean; text: string; exitCode: number | null }

/** Run the script in `cwd` with `env` (the session's store pin and actor). */
export async function runOverview(
  params: OverviewParams,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  run: OverviewExec = exec,
  script = OVERVIEW_SCRIPT,
): Promise<OverviewOutcome> {
  const result = await run("python3", overviewArgs(params, script), { cwd, env, timeout: OVERVIEW_TIMEOUT_MS, maxBuffer: MAX_BUFFER, signal })
  return overviewOutcome(result, signal?.aborted === true)
}

/** Map a script run to the tool result: exit 0 and exit 3 (no current epic) are answers, the rest failures. */
export function overviewOutcome(result: Awaited<ReturnType<OverviewExec>>, aborted = false): OverviewOutcome {
  if (aborted) return { ok: false, text: `${OVERVIEW_TOOL}: cancelled`, exitCode: null }
  // execFile kills a timed-out child with SIGTERM; the script handles it and exits 143, so
  // `killed` marks the timeout whatever the exit code.
  if (result.killed)
    return { ok: false, text: `${OVERVIEW_TOOL}: overview.py did not finish within ${OVERVIEW_TIMEOUT_MS / 1000} s`, exitCode: null }
  if (result.code === 0 || result.code === NO_CURRENT_EPIC) return { ok: result.code === 0, text: result.stdout, exitCode: result.code }
  const detail = (result.stderr || result.stdout).trim() || `overview.py exited ${result.code ?? "without an exit code"}`
  return { ok: false, text: `${OVERVIEW_TOOL}: ${detail}`, exitCode: result.code }
}

export const OVERVIEW_COMMAND = "beads-overview"
export const OVERVIEW_COMMAND_DESCRIPTION = "Beads ledger overview: [scope] [--type T] [--label L] [--steps] [--closed]"

/** How a `/beads-overview` run shows and posts the overview; the pi and Claude Code command files say the same. */
export const OVERVIEW_POSTING = [
  "Show the overview to the user as it is: the Markdown, with its Mermaid blocks, unchanged.",
  "If you have the Plannotator Inbox (a `plannotator_inbox` tool or the `plannotator-inbox` MCP server), also send the overview there with `send_message`, body unchanged:",
  "- when this conversation came from an Inbox thread, reply into that thread (`reply_to` its latest message id);",
  '- otherwise post to the thread named "Beads overview · <repo>", with the repo name from the overview\'s second line.',
  "If the script exits 3, it found no current epic: show its list of open epics and ask which one to use, or suggest `epics` or `all`.",
].join("\n")

/** The prompt `/beads-overview` submits on OpenCode: call the tool with the user's arguments, then show and post. */
export function overviewCommandPrompt(args: string): string {
  const request = args.trim()
  return [
    `Call the \`${OVERVIEW_TOOL}\` tool for a Beads ledger overview.`,
    request
      ? `Map the user's arguments onto its fields. Take the flags and their values first: \`--type X\` and \`--label X\` add to \`type\` and \`label\`; \`--steps\`, \`--closed\` and \`--json\` set those fields; \`--no-prs\` sets \`prs: false\`; \`--stale H\` and \`--max-nodes N\` set \`stale_hours\` and \`max_nodes\`. The word left over that is not a flag or a flag's value is \`scope\`; with none left, use \`current\`. Arguments: ${request}`
      : "The user gave no arguments: use the default scope (current).",
    OVERVIEW_POSTING,
  ].join("\n\n")
}
