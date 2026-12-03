# Proposal: a placement admission hook for required child extensions

This proposal for pi-subagents adds a placement admission hook. With it, child-gates could admit a
child on a machine whose gates it has checked.

> Status: child-gates now registers with `requireForAllRunners: false`. A machine child runs with
> the gates installed on its host, and the remote-workers doctor keeps hosts in step. The sections
> below describe the earlier `requireForAllRunners: true` design. Turning it back on waits on
> [nicobailon/pi-subagents#3427](https://github.com/nicobailon/pi-subagents/issues/3427).

## What child-gates does in 3.x

child-gates in the safety plugin registers its gates with `registerRequiredChildExtensions` and
`requireForAllRunners: true`. pi-subagents then refuses, in
`assertRequiredChildExtensionsAdmitted`, every child on a machine or under an external runner.
The refusal holds on every route that starts a child:

- a tool call;
- a schedule tick;
- a slash command, or the slash and prompt-template bridges;
- the RPC bridge;
- auto-resume.

Local native children load every gate.

child-gates' own `tool_call` hook on `subagent` and `subagent_launch` refuses the same children
early, with a reason a model can act on. It also refuses `machine: local`, which runs a new pane
without the snapshot, and any placement it cannot work out.

## Why a tool call is not enough

A hook in a tool call cannot replace `requireForAllRunners`. No tool call stands in front of some
routes that start children. pi-subagents 0.90.0 offers no way to switch them all off:

| Route | Seen by `tool_call` | Off switch in 0.90.0 |
| --- | --- | --- |
| `subagent` tool | yes | none needed |
| `subagent_launch` from a workflow script | yes, without the step's `machine` | none needed |
| `subagent_launch` when the workflow runtime has no `executeTool` | no; the launch is approved | none |
| schedule ticks and `run` / `run-due` | no | `scheduledRuns.enabled: false` |
| `/run` and `/subagents` slash commands | no; commands skip the `input` event | `enableSlashCommands: false` |
| slash-subagent bridge over `pi.events` | no; listeners cannot veto | none; registered on its own |
| prompt-template delegation bridge over `pi.events` | no; listeners cannot veto | none; registered on its own |
| workflow auto-resume | no | `autoResume: false` |
| RPC `spawn` over `pi.events` | no; listeners cannot veto | none |

So child-gates must keep `requireForAllRunners`. It can admit a machine only through a hook that
pi-subagents calls on every route, at the point where it already refuses.

## Proposed API

pi-subagents already resolves each child's placement in `assertRequiredChildExtensionsAdmitted` in
`src/shared/required-child-extensions.js`. It calls that for every foreground child, every async
step and every single async launch. The proposal adds an async callback there, before the
`requireForAllRunners` refusal:

```ts
export const requiredChildExtensionFeatures: readonly string[] // includes "admitPlacement"

export type PlacementAdmissionRequest = {
  agent: string
  runnerType: "pi" | "external-cli" | "external-job"
  /** The machine as resolved, or undefined for a local child. */
  machine?: string
  /** The agent's effective tools after overrides. */
  tools?: readonly string[]
  /** The child's cwd on that machine. */
  cwd?: string
  signal: AbortSignal
}
export type PlacementAdmission = { admitted: true } | { admitted: false; reason: string }

registerRequiredChildExtensions({
  sessionId,
  extensions,
  requireForAllRunners: true,
  admitPlacement?: (request: PlacementAdmissionRequest) => Promise<PlacementAdmission>,
})
```

## Semantics

- pi-subagents calls `admitPlacement` once per child, before it starts the child or connects to a
  machine. An admitted machine child on a native pi runner skips the `requireForAllRunners`
  refusal for that registration. Any other answer, a rejection or a timeout refuses the child
  with `reason`.
- Without `admitPlacement`, or for an external runner, `requireForAllRunners` refuses as in 0.90.0.
- A nested, resumed or appended run calls the callback of the registration that its snapshot came
  from. A run whose registration is gone fails closed.
- `requiredChildExtensionFeatures` tells a host whether the callback is supported. child-gates
  passes it only when the feature is listed. Its `tool_call` hook stays as the early refusal.

## What child-gates does with it

`child-gates/admission.ts` detects the feature. `child-gates.ts` already builds the callback:

1. It refuses these without a probe:
   - a non-`pi` runner;
   - `machine: local`;
   - a delegating agent;
   - a machine child without a cwd.
2. It attests the machine (`child-gates/attestation.ts`). First it resolves the selector to the
   host pi-subagents would use. Then it asks that machine's own plan command over ssh.

Tests cover the callback, so it is ready when an installed pi-subagents lists the feature.
