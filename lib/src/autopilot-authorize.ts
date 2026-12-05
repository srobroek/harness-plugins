/**
 * Autopilot's answer to another extension's approval, on pi's event bus. pi has no permission rules, so a tool that
 * would open its own confirmation dialog (delivery_land's merge) first asks autopilot. pi calls a listener
 * synchronously, so a loaded autopilot hands its answer over before `emit` returns:
 *
 * - `allow`: the run armed in this process covers the request; the tool goes ahead without a dialog.
 * - `deny`: a run is armed and does not cover it; the tool refuses with the message, which autopilot has journaled
 *   as a blocker, and opens no dialog nobody would answer.
 * - `none`: no run is armed for the session, or autopilot is not loaded; the tool asks the user as before.
 *
 * Threat model. The bus lives in one pi process, and nothing is read from a file or the environment. The threat
 * is out of process: a subagent's shell or an RPC client trying to get a merge without the user. Neither can emit
 * or listen on this bus. Every other listener is an extension the user installed in this process, with the same
 * capability as delivery itself: any of them can already run `gh pr merge`. A spoofed reply from one escalates
 * nothing, so this module builds no authority beyond the bus. It does bind each reply to its request, so a reply
 * meant for another call is never taken as this one's:
 *
 * - each request carries a fresh nonce, and the reply echoes it with the session id and `owner/repo#n@sha`; a reply
 *   that does not match all three exactly denies;
 * - an `allow` reports the id of the run that granted it, and an `allow` without one denies. The caller has no run
 *   id of its own to compare it with, so the id is reported for the record, not matched;
 * - a second reply to one request denies the call, since the caller cannot tell which answerer is autopilot;
 * - a reply after `emit` returned is ignored.
 *
 * Same-user processes are out of scope. An agent shell that drives pi's TUI through Herdr pane controls, or a shell
 * that writes autopilot's run store, runs as the user. Such a process can already run `gh pr merge` with the user's
 * credentials, so neither the TUI check nor the run store is meant to stop it.
 */

import { randomUUID } from "node:crypto"

/** The channel of the request. */
export const AUTOPILOT_AUTHORIZE_EVENT = "srobroek.autopilot.authorize.v1"

/** An `allow` names the run that granted it; a `deny` names the run when there is one. */
export type AutopilotDecision = { effect: "allow"; runId: string } | { effect: "deny"; message: string; runId?: string } | { effect: "none" }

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
  /** Whether the landing read an approval for `head` from the forge. */
  approvalVerified: boolean
  /** Whether the landing read every check on `head` from the forge as passing. */
  checksVerified: boolean
}

/** The part of pi's event bus this needs. */
export type AuthorizeEvents = { on?: (channel: string, handler: (data: unknown) => unknown) => unknown; emit?: (channel: string, data: unknown) => void }

/** What a reply echoes of its request, beside the decision. */
export type AutopilotReply = AutopilotDecision & { nonce: string; sessionID: string; target: string }

type Envelope = AutopilotLandRequest & { nonce: string; answer: (reply: Promise<AutopilotReply>) => void }

const NONE: AutopilotDecision = { effect: "none" }

/** `owner/repo#n@sha`, the target a reply echoes. */
export const targetOf = (request: Pick<AutopilotLandRequest, "resource" | "head">): string => `${request.resource}@${request.head}`

const denied = (message: string): AutopilotDecision => ({ effect: "deny", message })

/** Why `reply` is not the answer to the request with `nonce`, or undefined when it is. */
function mismatch(reply: AutopilotReply | undefined, nonce: string, request: AutopilotLandRequest): string | undefined {
  if (reply === null || typeof reply !== "object") return "no decision"
  if (reply.nonce !== nonce) return "a reply to another request (nonce differs)"
  if (reply.sessionID !== request.sessionID) return `a reply for session ${JSON.stringify(reply.sessionID)}, expected ${JSON.stringify(request.sessionID)}`
  if (reply.target !== targetOf(request)) return `a reply for ${JSON.stringify(reply.target)}, expected ${JSON.stringify(targetOf(request))}`
  if (reply.effect === "allow" && (typeof reply.runId !== "string" || reply.runId === "")) return "an allow that names no run"
  if (reply.effect !== "allow" && reply.effect !== "deny" && reply.effect !== "none") return "no decision"
  return undefined
}

/** The caller's side: autopilot's decision for `request`, or `none` when nothing answers. */
export async function autopilotDecision(events: AuthorizeEvents | undefined, request: AutopilotLandRequest): Promise<AutopilotDecision> {
  const nonce = randomUUID()
  const replies: Promise<AutopilotReply>[] = []
  let open = true
  events?.emit?.(AUTOPILOT_AUTHORIZE_EVENT, {
    ...request,
    nonce,
    answer: (reply: Promise<AutopilotReply>) => {
      if (open) replies.push(reply)
    },
  } satisfies Envelope)
  open = false
  if (replies.length === 0) return NONE
  if (replies.length > 1) return denied(`autopilot gave ${replies.length} replies to one delivery_land request; expected one`)
  try {
    const reply = await replies[0]
    const wrong = mismatch(reply, nonce, request)
    if (wrong !== undefined) return denied(`autopilot gave ${wrong} for delivery_land`)
    const decision = reply as AutopilotReply
    if (decision.effect === "allow") return { effect: "allow", runId: decision.runId }
    if (decision.effect === "none") return NONE
    return { effect: "deny", message: String(decision.message), ...(typeof decision.runId === "string" ? { runId: decision.runId } : {}) }
  } catch (error) {
    // An armed run that cannot decide must not fall back to a dialog nobody answers.
    return denied(`autopilot could not decide delivery_land: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const isRequest = (data: unknown): data is Envelope => {
  if (data === null || typeof data !== "object") return false
  const probe = data as Partial<Envelope>
  return (
    typeof probe.answer === "function" &&
    typeof probe.nonce === "string" &&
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

/** Autopilot's side: answers every well-formed request with `decide`, echoing the request it answers. */
export function answerAutopilotAuthorize(events: AuthorizeEvents | undefined, decide: (request: AutopilotLandRequest) => Promise<AutopilotDecision>): void {
  events?.on?.(AUTOPILOT_AUTHORIZE_EVENT, (data) => {
    if (!isRequest(data)) return
    const { nonce, sessionID, host, resource, head, merge, setupAutoDelete, approvalVerified, checksVerified } = data
    const echo = { nonce, sessionID, target: targetOf({ resource, head }) }
    data.answer(decide({ sessionID, host, resource, head, merge, setupAutoDelete, approvalVerified, checksVerified }).then((decision) => ({ ...decision, ...echo })))
  })
}
