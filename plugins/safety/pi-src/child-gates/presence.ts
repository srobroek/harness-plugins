/**
 * Whether child-gates runs in this session, as the safety extension asks it. child-gates answers a probe on pi's event
 * bus; pi calls a listener synchronously, so the answer is in before `emit` returns. The safety extension warns when a
 * top-level session has pi-subagents' launch tools and no child-gates answers: its children would then inherit no gates.
 */

import { FANOUT_CHILD_SOURCE, LAUNCH_TOOLS, type ToolInfo } from "./discovery.ts"

/** The channel of the probe. */
export const PRESENCE_EVENT = "srobroek.child-gates.presence.v1"

type Events = { on?: (channel: string, handler: (data: unknown) => unknown) => unknown; emit?: (channel: string, data: unknown) => void }

/** What the safety extension says when a top-level session starts children with no child-gates. */
export const NO_CHILD_GATES =
	"safety: child-gates is not running in this session, so the subagents it starts inherit no safety gates, and neither do theirs. Load child-gates in the top-level session."

/** child-gates' side: answers every probe. */
export function answerPresence(events: Events | undefined): void {
	events?.on?.(PRESENCE_EVENT, (probe) => {
		if (probe !== null && typeof probe === "object" && typeof (probe as { answer?: unknown }).answer === "function") (probe as { answer: () => void }).answer()
	})
}

/** Whether a child-gates on `events` answers the probe. */
export function childGatesAnswers(events: Events | undefined): boolean {
	let answered = false
	events?.emit?.(PRESENCE_EVENT, {
		answer: () => {
			answered = true
		},
	})
	return answered
}

/**
 * The warning for a session, or undefined. It applies to a top-level session: one whose launch tools are not all from
 * pi-subagents' child factory. A child session cannot fix its parent, and no launch tools means no children.
 */
export function noChildGatesWarning(tools: readonly ToolInfo[], childGatesPresent: boolean): string | undefined {
	if (childGatesPresent) return undefined
	const launchTools = tools.filter((tool) => LAUNCH_TOOLS.includes(tool.name))
	const topLevel = launchTools.some((tool) => tool.sourceInfo?.path !== FANOUT_CHILD_SOURCE)
	return topLevel ? NO_CHILD_GATES : undefined
}
