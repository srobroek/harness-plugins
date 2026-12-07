/**
 * Kiro Crew: Crew runs pi through its gate extension, which asks Crew before every tool call. A pi-subagents child is a
 * new pi agent without that extension, so its tool calls would run with no Crew approval, audit record or dashboard
 * view. Under Crew, child-gates therefore refuses every `subagent` and `subagent_launch` call and names Crew's own
 * children instead. Standalone pi keeps pi-subagents.
 *
 * Signal: Crew's pi launcher sets `KIROCREW_PI_GATE_SESSION` for the pi process it gates (Kiro Crew 0.14.2.6,
 * `kiro_crew/acp/harness/pi.py`). A pi started by hand from a Crew shell inherits it too and is refused as well.
 * shortcut: env var only, no check that the gate extension is loaded; switch if Crew renames the variable.
 */

/** The variable Crew's pi launcher sets for the pi it gates. */
export const CREW_GATE_ENV = "KIROCREW_PI_GATE_SESSION"

/** The refusal a pi-subagents launch gets under Kiro Crew. */
export const CREW_REFUSAL = [
	"child-gates refused this subagent launch: this pi session runs under Kiro Crew, and a pi-subagents child would run outside Crew's approval gate.",
	"Use Crew's own children instead: spawn_run (or spawn_sub_agents) for a subagent, session_create for a separate session, workflow_run for a multi-step workflow.",
	"Do not work around this refusal with another tool, a shell command that starts pi, or a wrapper. If none of Crew's tools fits, ask the user.",
].join("\n")

/** Whether this pi runs under Kiro Crew's gate. */
export function underCrew(env: Readonly<Record<string, string | undefined>>): boolean {
	return (env[CREW_GATE_ENV] ?? "").trim() !== ""
}
