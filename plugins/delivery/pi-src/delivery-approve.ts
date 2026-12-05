// `delivery_approve`: the user approves one merge ahead of time, so a later `delivery_land` in this pi
// process can merge it without a person at the terminal (an unattended run, an autopilot tick). The
// tool works only in pi's terminal UI, where the confirmation is a person's: in RPC mode a program may
// answer the dialog. The grant goes to this process's memory ({@link processApprovals}); nothing is
// written to disk, so a subagent, which runs as its own process, cannot mint or replay one.

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { MERGE_METHODS } from "../opencode/src/forge-adapter.ts"
import { approvalTarget, type LandDeps } from "../opencode/src/land.ts"
import { type ApprovalStore, DEFAULT_TTL_MS, MAX_TTL_MS, processApprovals } from "./approvals.ts"
import { callGitlabHosts, type NeutralToolResult, schema, toToolResult } from "./host.ts"

export const APPROVE_ACTION = "delivery_approve"

export const APPROVE_INPUT = {
  type: "object",
  properties: {
    pr: { type: ["integer", "string"], description: "PR or MR number" },
    expectHeadSha: { type: "string", description: "The full 40-character head commit the approval covers" },
    merge_method: { type: "string", enum: [...MERGE_METHODS], description: "default squash" },
    setupAutoDelete: { type: "boolean", description: "Also approve enabling deletion-on-merge" },
    repo: { type: "string", description: '"<owner>/<name>"; defaults to the remote URL path' },
    remote: { type: "string", description: 'Forge remote; default "origin"' },
    ttlMinutes: { type: "integer", minimum: 1, maximum: MAX_TTL_MS / 60_000, description: "How long the approval lasts; default 60" },
  },
  required: ["pr", "expectHeadSha"],
  additionalProperties: false,
} as const

export type ApproveParams = {
  pr: number | string
  expectHeadSha: string
  merge_method?: string
  setupAutoDelete?: boolean
  repo?: string
  remote?: string
  ttlMinutes?: number
}

const FULL_SHA = /^[0-9a-f]{40}$/

export const DESCRIPTION =
  "Approve one later delivery_land merge ahead of time, for a run without a person at the terminal.\n" +
  "Asks the user in pi's terminal UI; refused in RPC, print or JSON mode. The approval binds the forge host, the PR, the exact head and the merge method, is used by one delivery_land in this pi process, lives only in this process's memory and expires after ttlMinutes (default 60, at most 1440)."

/** Test seams; a host passes none. */
export type ApproveDeps = {
  approvals?: ApprovalStore
  land?: Pick<LandDeps, "run" | "env">
  settingsPath?: string
}

const refused = (reason: string): NeutralToolResult => ({
  output: { ok: false, reason },
  content: `delivery_approve refused: ${reason}`,
  metadata: { ok: false },
})

/** One approval in the session at `ctx.cwd`, in the host-neutral result form. */
export async function runApprove(
  params: ApproveParams,
  ctx: Pick<ExtensionContext, "cwd" | "hasUI" | "ui" | "mode">,
  signal: AbortSignal | undefined,
  gitlabHosts: readonly string[],
  deps: ApproveDeps = {},
): Promise<NeutralToolResult> {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    return refused(
      `mode: observed ${ctx.hasUI ? `pi's ${ctx.mode} mode, whose dialogs a program may answer` : "no UI"}, expected pi's terminal UI, where the user confirms; nothing was approved`,
    )
  }
  const number = typeof params.pr === "number" ? String(params.pr) : String(params.pr ?? "").trim()
  if (!/^[1-9][0-9]*$/.test(number)) return refused(`pr: observed ${JSON.stringify(params.pr)}, expected a positive integer`)
  const head = String(params.expectHeadSha ?? "").trim().toLowerCase()
  if (!FULL_SHA.test(head)) return refused(`expectHeadSha: observed ${JSON.stringify(params.expectHeadSha)}, expected a full 40-character commit`)
  const merge = params.merge_method ?? "squash"
  if (!(MERGE_METHODS as readonly string[]).includes(merge)) {
    return refused(`merge_method: observed ${JSON.stringify(params.merge_method)}, expected one of ${MERGE_METHODS.join(", ")}`)
  }
  const target = await approvalTarget({ repo: params.repo, remote: params.remote }, { ...deps.land, cwd: ctx.cwd, gitlabHosts })
  if ("reason" in target) return refused(`${target.reason}; nothing was approved`)
  const resource = `${target.nameWithOwner}#${number}`
  const minutes = params.ttlMinutes ?? DEFAULT_TTL_MS / 60_000
  const autoDelete = params.setupAutoDelete === true
  const what = `${merge}-merge ${resource} on ${target.host} at ${head.slice(0, 12)}${autoDelete ? " and enable deletion-on-merge" : ""}`
  const confirmed = await ctx.ui.confirm(
    "Approve a later merge?",
    `Let delivery_land in this pi session ${what} without asking again, once, within ${minutes} minutes.`,
    { signal },
  )
  if (signal?.aborted === true) return refused("signal: observed an abort while asking the user; nothing was approved")
  if (!confirmed) return refused("confirmation: observed the user declined; nothing was approved")
  const grant = (deps.approvals ?? processApprovals).issue(
    { host: target.host, resource, head, merge, setupAutoDelete: autoDelete },
    minutes * 60_000,
  )
  const output = { ok: true, host: grant.host, resource, head, merge_method: merge, setupAutoDelete: autoDelete, ttlMinutes: minutes }
  return { output, content: `delivery_approve: approved one delivery_land to ${what}, for ${minutes} minutes in this pi process.`, metadata: { ok: true } }
}

export function approveTool(deps: ApproveDeps = {}): ToolDefinition {
  return {
    name: APPROVE_ACTION,
    label: "Delivery: approve a later merge",
    description: DESCRIPTION,
    parameters: schema(APPROVE_INPUT),
    execute: async (_id, params, signal, _onUpdate, ctx) =>
      toToolResult(await runApprove(params as ApproveParams, ctx, signal, callGitlabHosts(ctx, deps.settingsPath), deps)),
  }
}

export function deliveryApprove(pi: ExtensionAPI): void {
  pi.registerTool(approveTool())
}
