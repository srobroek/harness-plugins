# Proposal: a placement admission hook for required child extensions

This is an optional hardening proposal for pi-subagents. child-gates works without it.

## What child-gates does in 3.x

child-gates in the safety plugin registers its gates with `registerRequiredChildExtensions` and no
`requireForAllRunners`. Local native children load every gate. child-gates' own `tool_call` hook on
`subagent` and `subagent_launch` then works out where each child runs. The hook blocks these:

- external runners;
- delegating agents placed on a machine;
- placements it cannot work out.

A child on a machine starts only after that machine attests its own gates.

## What a hook in a tool call cannot see

child-gates rebuilds pi-subagents' placement from the tool call, the agent files and the settings.
Some resolution paths do not show up in a tool call:

- A `subagent_launch` call for a workflow child does not carry the step's `machine`. The gate blocks
  every fresh workflow child without a `cwd`. Workflow scripts therefore cannot place children.
- A child that starts with no tool call behind it gets no placement check. Only the sentinel meets
  such a child. Such starts include:
  - schedule ticks;
  - auto-resume;
  - RPC and slash-command launches.
- Each pi-subagents release can add a placement source. child-gates pins its tests to one release
  and refuses fields it does not know. A bump therefore fails closed until child-gates catches up.

## Proposed API

pi-subagents already resolves the placement in `assertRequiredChildExtensionsAdmitted` in
`src/shared/required-child-extensions.js`. It does that for every foreground child, every async
step and every single async launch. A callback there would see each child with its resolved
placement:

```ts
export const requiredChildExtensionFeatures: readonly string[] // includes "admitPlacement"

export type PlacementAdmissionRequest = {
  agent: string
  runnerType: "pi" | "external-cli" | "external-job"
  /** The machine as resolved, or undefined for a local child. */
  machine?: string
  /** The agent's effective tools after overrides. */
  tools?: readonly string[]
  signal: AbortSignal
}
export type PlacementAdmission = { admitted: true } | { admitted: false; reason: string }

registerRequiredChildExtensions({
  sessionId,
  extensions,
  admitPlacement?: (request: PlacementAdmissionRequest) => Promise<PlacementAdmission>,
})
```

## Semantics

- pi-subagents calls `admitPlacement` once per child. The call comes before it starts the child or
  connects to a machine. A child whose answer is not admitted is refused with `reason`.
- A nested, resumed or appended run calls the callback of the registration that its snapshot came
  from. A run whose registration is gone fails closed.
- `requiredChildExtensionFeatures` tells a host whether the callback is supported. child-gates
  would then move its decisions into the callback. Its `tool_call` hook would stay as the fallback
  for older releases.
