/**
 * Autopilot's answer to another extension's approval, on pi's event bus. pi has no permission rules, so a tool that
 * would open its own confirmation dialog (delivery_land's merge) first asks autopilot. The bus lives in one pi
 * process: a subagent runs as its own process and can neither ask nor answer here, and nothing is read from a file
 * or the environment. pi calls a listener synchronously, so a loaded autopilot hands its answer over before `emit`
 * returns:
 *
 * - `allow`: the run armed in this process covers the request; the tool goes ahead without a dialog.
 * - `deny`: a run is armed and does not cover it; the tool refuses with the message, which autopilot has journaled
 *   as a blocker, and opens no dialog nobody would answer.
 * - `none`: no run is armed for the session, or autopilot is not loaded; the tool asks the user as before.
 */

/** The channel of the request. */
export const AUTOPILOT_AUTHORIZE_EVENT = "srobroek.autopilot.authorize.v1"

export type AutopilotDecision = { effect: "allow" } | { effect: "deny"; message: string } | { effect: "none" }

/** A `delivery_land` write, after every read of the landing passed. */
export type AutopilotLandRequest = {
  /** The pi session that runs the tool. */
  sessionID: string
  /** The canonical forge API host, such as `github.com`. */
  host: string
  /** `owner/name#number`. */
  resource: string
  /** The PR head the landing verified and binds its merge to. */
  head: string
  /** The merge method, or null when the request is already MERGED. */
  merge: string | null
  setupAutoDelete: boolean
  /** Whether the landing required, and so verified, an approval for `head`. */
  approvalVerified: boolean
  /** Whether the landing required, and so verified, green checks on `head`. */
  checksVerified: boolean
}

/** The part of pi's event bus this needs. */
export type AuthorizeEvents = { on?: (channel: string, handler: (data: unknown) => unknown) => unknown; emit?: (channel: string, data: unknown) => void }

type Envelope = AutopilotLandRequest & { answer: (decision: Promise<AutopilotDecision>) => void }

const NONE: AutopilotDecision = { effect: "none" }

/** The caller's side: autopilot's decision for `request`, or `none` when nothing answers. */
export async function autopilotDecision(events: AuthorizeEvents | undefined, request: AutopilotLandRequest): Promise<AutopilotDecision> {
  let answered: Promise<AutopilotDecision> | undefined
  events?.emit?.(AUTOPILOT_AUTHORIZE_EVENT, {
    ...request,
    answer: (decision: Promise<AutopilotDecision>) => {
      answered ??= decision
    },
  } satisfies Envelope)
  if (answered === undefined) return NONE
  try {
    const decision = await answered
    if (decision?.effect === "allow" || decision?.effect === "none") return { effect: decision.effect }
    if (decision?.effect === "deny") return { effect: "deny", message: String(decision.message) }
    return { effect: "deny", message: "autopilot gave no decision for delivery_land" }
  } catch (error) {
    // An armed run that cannot decide must not fall back to a dialog nobody answers.
    return { effect: "deny", message: `autopilot could not decide delivery_land: ${error instanceof Error ? error.message : String(error)}` }
  }
}

const isRequest = (data: unknown): data is Envelope => {
  if (data === null || typeof data !== "object") return false
  const probe = data as Partial<Envelope>
  return (
    typeof probe.answer === "function" &&
    typeof probe.sessionID === "string" &&
    typeof probe.host === "string" &&
    typeof probe.resource === "string" &&
    typeof probe.head === "string" &&
    (probe.merge === null || typeof probe.merge === "string") &&
    typeof probe.setupAutoDelete === "boolean" &&
    typeof probe.approvalVerified === "boolean" &&
    typeof probe.checksVerified === "boolean"
  )
}

/** Autopilot's side: answers every well-formed request with `decide`. */
export function answerAutopilotAuthorize(events: AuthorizeEvents | undefined, decide: (request: AutopilotLandRequest) => Promise<AutopilotDecision>): void {
  events?.on?.(AUTOPILOT_AUTHORIZE_EVENT, (data) => {
    if (!isRequest(data)) return
    const { sessionID, host, resource, head, merge, setupAutoDelete, approvalVerified, checksVerified } = data
    data.answer(decide({ sessionID, host, resource, head, merge, setupAutoDelete, approvalVerified, checksVerified }))
  })
}
