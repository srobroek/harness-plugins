// The pi extension of delivery's landing: one tool, `delivery_land`. It runs the OpenCode plugin's
// `landPullRequest` (`opencode/src/land.ts`) with its refusals, its at-most-once merge bound to the
// head, its proof and its receipt. The input contract, the shared description and the output come
// from `opencode/src/land-tool.ts`, which the OpenCode tool uses too. The receipt goes to the
// directory `delivery_cleanup` reads (`$DELIVERY_RECEIPTS_DIR`, then `~/.omp/receipts`), and the
// `delivery` key of the user settings file names further GitLab hosts, as for `delivery_cleanup`.
//
// Before a write to the forge (a merge, or the deletion-on-merge setting) it asks the user to
// confirm, naming the request, the head and the method. A session without a UI (a subagent, print
// mode) cannot be asked, so that write is refused instead, with nothing merged or written. The user
// settings' `"delivery": {"confirm": false}` turns both off: every write goes ahead unasked. Proving
// an already MERGED request writes only the local receipt and asks nothing. No cleanup runs after a
// land: the result's `next` names `delivery_cleanup`. OMP's approval mode may ask before the call too.

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { type AuthorizeEvents, autopilotDecision } from "@srobroek/opencode-lib/autopilot-authorize"
import { metadataOf } from "../opencode/src/cleanup-tool.ts"
import { type CliRunner, runCli } from "../opencode/src/forge-adapter.ts"
import { type LandAuthorization, type LandDeps, type LandOutcome, type LandParams, landPullRequest } from "../opencode/src/land.ts"
import { LAND_ACTION, LAND_INPUT, LAND_OUTPUT, landDescription, landOutput } from "../opencode/src/land-tool.ts"
import { type ApprovalStore, type Grant, processApprovals } from "./approvals.ts"
import { approveTool } from "./delivery-approve.ts"
import { callSettings, type NeutralToolResult, schema, toToolResult } from "./host.ts"

export const DESCRIPTION = landDescription(
  "On pi a merge or setupAutoDelete asks the user first (unless the delivery setting confirm is false) and is refused in a session without a UI; proving an already MERGED request asks nothing. " +
    "No cleanup runs after the land: call delivery_cleanup once next lists it; for a landing of another repository pass the repo and repoPath it names, and cleanup runs in that clone.",
)

/** Test seams; a host passes none. */
export type PiLandDeps = {
  /** Further deps for `landPullRequest` (a runner, a clock, the environment); never the session, the signal or the authorization. */
  land?: Omit<LandDeps, "cwd" | "signal" | "authorize" | "gitlabHosts">
  /** The user settings file whose `delivery` key may name GitLab hosts; a host passes none, so the default path is read. */
  settingsPath?: string
  /** The grant store `delivery_approve` fills; a host passes none, so the process's store is used. */
  approvals?: ApprovalStore
  /** This pi process's event bus, where a running autopilot answers before the merge dialog. */
  events?: AuthorizeEvents
}

/** A forge write the user did not confirm; the call refuses with `reason` and nothing written. */
export class LandUnconfirmed extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

/** What a landing would write to the forge, in words, or null when it only proves a MERGED request. */
export function forgeWrites(request: LandAuthorization): string | null {
  const writes = [
    ...(request.merge === null ? [] : [`merge ${request.resource} with ${request.merge} at head ${request.head}`]),
    ...(request.setupAutoDelete ? [`enable deletion-on-merge for ${request.resource.replace(/#[^#]*$/, "")}`] : []),
  ]
  return writes.length === 0 ? null : writes.join(" and ")
}

/** The confirmation a forge write asks for. */
export function confirmation(request: LandAuthorization, writes: string): { title: string; message: string } {
  return {
    title: `Land ${request.resource}?`,
    message: `delivery_land will ${writes} on ${request.forge}, then prove the landing and write a landing receipt.`,
  }
}

/**
 * The autopilot question of one call. The bus is the pi process's own: a subagent runs in its own process and
 * cannot answer here, and no file or environment variable takes part. Whether the landing verified an approval
 * and green checks comes from the landing's own forge reads (`LandAuthorization`), never from the call's flags.
 */
export type AutopilotAsk = { events: AuthorizeEvents | undefined; sessionID: string }

/**
 * The authorization of one call. A running autopilot answers first, on the event bus: it allows a merge the run
 * started from this session's terminal with `--allow merge` covers, and denies anything else in a run, with no
 * dialog either way. Inside a run that comes before both exemptions below, so neither `confirm: false` nor a
 * `delivery_approve` grant gets a write past the run's policy. With no run, a grant from `delivery_approve` that
 * covers the write lets it go ahead unasked, and is used up. Otherwise the user must confirm in pi's terminal UI:
 * a dialog answered over RPC (how a subagent runs) cannot be proven to be a person, so it is refused like a
 * session without a UI, as is a decline or a stop while asking. With `confirm` off (`"delivery": {"confirm": false}`
 * in the user settings) every write outside a run goes ahead unasked.
 */
export function authorizer(
  ctx: Pick<ExtensionContext, "hasUI" | "ui" | "mode">,
  signal: AbortSignal | undefined,
  confirm = true,
  approvals: ApprovalStore = processApprovals,
  /** Receives the grant a call redeemed, so the caller can put it back when nothing was written. */
  redeemed?: (grant: Grant) => void,
  /** Where to ask a running autopilot before the dialog: this process's event bus, the session, and what the land verified. */
  autopilot?: AutopilotAsk,
) {
  return async (request: LandAuthorization): Promise<void> => {
    const writes = forgeWrites(request)
    if (writes === null) return
    if (autopilot !== undefined) {
      const decision = await autopilotDecision(autopilot.events, {
        sessionID: autopilot.sessionID,
        host: request.host,
        resource: request.resource,
        head: request.head,
        merge: request.merge,
        setupAutoDelete: request.setupAutoDelete,
        approvalVerified: request.approvalVerified,
        checksVerified: request.checksVerified,
      })
      if (decision.effect === "allow") return
      if (decision.effect === "deny") throw new LandUnconfirmed(`autopilot: ${decision.message}; nothing was merged or written`)
    }
    if (!confirm) return
    const grant = approvals.redeem(request)
    if (grant !== undefined) {
      redeemed?.(grant)
      return
    }
    if (!ctx.hasUI || ctx.mode !== "tui") {
      const observed = ctx.hasUI ? `pi's ${ctx.mode} mode, whose dialogs a program may answer` : "no UI"
      throw new LandUnconfirmed(
        `confirmation: observed ${observed} to ask whether to ${writes}, and no delivery_approve grant for ${request.resource} at ${request.head} on ${request.host}; expected an interactive pi session, or a grant from delivery_approve issued in one; nothing was merged or written`,
      )
    }
    const { title, message } = confirmation(request, writes)
    const confirmed = await ctx.ui.confirm(title, message, { signal })
    if (signal?.aborted === true) {
      throw new LandUnconfirmed("signal: observed an abort while asking the user to confirm; nothing was merged or written")
    }
    if (!confirmed) {
      throw new LandUnconfirmed(`confirmation: observed the user declined to ${writes}, expected a confirmation; nothing was merged or written`)
    }
  }
}

/**
 * Whether a forge CLI call may write: `gh pr merge`, `glab mr merge`, an API call with a method other
 * than GET, or a GraphQL mutation. It errs toward a write, which only keeps a grant spent.
 */
export function isForgeWrite(argv: readonly string[]): boolean {
  const [cli, noun, verb] = argv
  if (cli !== "gh" && cli !== "glab") return false
  if ((noun === "pr" || noun === "mr") && verb === "merge") return true
  if (noun !== "api") return false
  const graphql = argv[2] === "graphql"
  return argv.some((word, index) => {
    const method = word === "-X" || word === "--method" ? argv[index + 1] : /^--method=/.test(word) ? word.slice(9) : undefined
    return (method !== undefined && method.toUpperCase() !== "GET") || (graphql && /^query=\s*mutation\b/.test(word))
  })
}

/** One land in the session at `ctx.cwd`, in the host-neutral result form. */
export async function runLand(
  params: LandParams,
  ctx: Pick<ExtensionContext, "cwd" | "hasUI" | "ui" | "mode"> & { sessionManager?: { getSessionId(): string } },
  signal: AbortSignal | undefined,
  deps: PiLandDeps = {},
  gitlabHosts: readonly string[] = [],
  confirm = true,
): Promise<NeutralToolResult> {
  let outcome: LandOutcome
  const approvals = deps.approvals ?? processApprovals
  let grant: Grant | undefined
  const sessionID = ctx.sessionManager?.getSessionId()
  const autopilot: AutopilotAsk | undefined = sessionID === undefined ? undefined : { events: deps.events, sessionID }
  const authorize = authorizer(
    ctx,
    signal,
    confirm,
    approvals,
    (redeemed) => {
      grant = redeemed
    },
    autopilot,
  )
  // Every forge write a land issues passes this runner, so a grant is put back only when none was sent.
  let wrote = false
  const baseRun = deps.land?.run ?? runCli
  const run: CliRunner = (argv, options) => {
    if (isForgeWrite(argv)) wrote = true
    return baseRun(argv, options)
  }
  try {
    outcome = await landPullRequest(params, { ...deps.land, run, cwd: ctx.cwd, gitlabHosts, signal, authorize })
  } catch (error) {
    if (!(error instanceof LandUnconfirmed)) throw error
    outcome = { ok: false, reason: error.reason, text: `delivery_land refused: ${error.reason}` }
  }
  if (grant !== undefined && !outcome.ok && !wrote) approvals.restore(grant)
  const output = landOutput(outcome)
  return { output, content: outcome.text, metadata: metadataOf(output) }
}

/** OMP's approval tier for a tool (omp://approval-mode.md); pi ignores the key. */
export type LandTool = ToolDefinition & { approval: "exec" }

export function landTool(deps: PiLandDeps = {}): LandTool {
  return {
    name: LAND_ACTION,
    label: "Delivery: land a reviewed PR",
    description: DESCRIPTION,
    parameters: schema(LAND_INPUT),
    outputSchema: schema(LAND_OUTPUT),
    // It runs git, gh and glab and may merge a pull request, so OMP's approval mode governs it as exec.
    approval: "exec",
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const settings = callSettings(ctx, deps.settingsPath)
      return toToolResult(await runLand(params as LandParams, ctx, signal, deps, settings.gitlabHosts, settings.confirm))
    },
  }
}

export default function deliveryLand(pi: ExtensionAPI): void {
  pi.registerTool(landTool({ events: pi.events }))
  // Both tools share this bundle's grant store; a grant issued here is redeemed only here.
  pi.registerTool(approveTool())
}
