/**
 * Placement admission: the pi-subagents hook that would let child-gates admit a machine child.
 *
 * pi-subagents 0.90.0 has no such hook. child-gates registers its gates with `requireForAllRunners`, so pi-subagents
 * refuses every machine and external-runner child on every launch route. When an installed pi-subagents lists
 * `admitPlacement` in `requiredChildExtensionFeatures` (docs/pi-subagents-admit-machine.md), child-gates passes
 * `admitPlacement` with its registration, and pi-subagents asks it about each child before the child starts.
 */

export const ADMIT_PLACEMENT_FEATURE = "admitPlacement"

/** What pi-subagents would pass for one child, with the placement it resolved. */
export type PlacementAdmissionRequest = {
	agent: string
	runnerType: string
	/** The machine as resolved, or undefined for a local native child. */
	machine?: string
	/** The agent's effective tools after overrides. */
	tools?: readonly string[]
	/** The child's cwd on that machine. */
	cwd?: string
	signal?: AbortSignal
}
export type PlacementAdmission = { admitted: true } | { admitted: false; reason: string }
export type AdmitPlacement = (request: PlacementAdmissionRequest) => Promise<PlacementAdmission>

/** Whether the required-child-extensions module `api` takes an `admitPlacement` callback. */
export function supportsPlacementAdmission(api: unknown): boolean {
	if (api === null || typeof api !== "object") return false
	const features = (api as { requiredChildExtensionFeatures?: unknown }).requiredChildExtensionFeatures
	return Array.isArray(features) && features.includes(ADMIT_PLACEMENT_FEATURE)
}
