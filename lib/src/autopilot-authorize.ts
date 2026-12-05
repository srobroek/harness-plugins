/**
 * The autopilot's answer to another extension's approval, on pi's event bus. pi has no permission rules, so a tool
 * that would open its own confirmation dialog (delivery_land's merge) first asks autopilot. pi calls a listener
 * synchronously, so a running autopilot hands its answer over before `emit` returns:
 *
 * - `allow`: an armed run's grant covers the request; the tool goes ahead without a dialog.
 * - `deny`: a run is armed and its grants do not cover it; the tool refuses with the message, which autopilot
 *   has journaled as a blocker, and opens no dialog nobody would answer.
 * - `none`: no run is armed for the session, or autopilot is not loaded; the tool asks the user as before.
 */

/** The channel of the request. */
export const AUTOPILOT_AUTHORIZE_EVENT = "srobroek.autopilot.authorize.v1"

export type AutopilotDecision = { effect: "allow" } | { effect: "deny"; message: string } | { effect: "none" }

/** What a tool asks: its permission action, the resources, and the checked facts a grant may rest on. */
export type AutopilotAuthorizeRequest = {
	sessionID: string
	action: string
	resources: readonly string[]
	facts?: Readonly<Record<string, unknown>>
}

type Events = { on?: (channel: string, handler: (data: unknown) => unknown) => unknown; emit?: (channel: string, data: unknown) => void }

type Envelope = AutopilotAuthorizeRequest & { answer: (decision: Promise<AutopilotDecision>) => void }

const NONE: AutopilotDecision = { effect: "none" }

/** The caller's side: autopilot's decision for `request`, or `none` when nothing answers. */
export async function autopilotDecision(events: Events | undefined, request: AutopilotAuthorizeRequest): Promise<AutopilotDecision> {
	let answered: Promise<AutopilotDecision> | undefined
	events?.emit?.(AUTOPILOT_AUTHORIZE_EVENT, {
		...request,
		answer: (decision: Promise<AutopilotDecision>) => {
			answered ??= decision
		},
	} satisfies Envelope)
	if (answered === undefined) return NONE
	try {
		return await answered
	} catch (error) {
		// An armed run that cannot decide must not fall back to a dialog nobody answers.
		return { effect: "deny", message: `autopilot could not decide ${request.action}: ${error instanceof Error ? error.message : String(error)}` }
	}
}

const isRequest = (data: unknown): data is Envelope => {
	if (data === null || typeof data !== "object") return false
	const probe = data as Partial<Envelope>
	return (
		typeof probe.answer === "function" &&
		typeof probe.sessionID === "string" &&
		typeof probe.action === "string" &&
		Array.isArray(probe.resources) &&
		probe.resources.every((resource) => typeof resource === "string")
	)
}

/** Autopilot's side: answers every well-formed request with `decide`. */
export function answerAutopilotAuthorize(events: Events | undefined, decide: (request: AutopilotAuthorizeRequest) => Promise<AutopilotDecision>): void {
	events?.on?.(AUTOPILOT_AUTHORIZE_EVENT, (data) => {
		if (!isRequest(data)) return
		const { sessionID, action, resources, facts } = data
		data.answer(decide({ sessionID, action, resources: [...resources], ...(facts === undefined ? {} : { facts }) }))
	})
}
