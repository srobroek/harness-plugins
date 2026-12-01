/**
 * pi-herdr-core: registers the hc inspector with pi-subagents.
 *
 * Registration goes through pi-subagents' synchronous `pi-subagents:inspector-register:v1` event, so this package
 * needs no runtime dependency on pi-subagents. It registers on every session start, after every extension has loaded,
 * and disposes on shutdown. Without pi-subagents, or outside an hc terminal, it does nothing.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { createHcInspector, type Deps, defaultStateDir, execHc, type InspectorPlugin } from "./inspector.ts"

export const INSPECTOR_REGISTER_EVENT = "pi-subagents:inspector-register:v1"

type Registration = { dispose(): void }
type RegistrationRequest = {
  version: 1
  plugin: InspectorPlugin
  result?: { ok: true; registration: Registration } | { ok: false; error: Error }
}

/** Emits one registration request; returns the registration, or why there is none. */
export function registerInspector(events: Pick<ExtensionAPI["events"], "emit">, plugin: InspectorPlugin): Registration | string {
  const request: RegistrationRequest = { version: 1, plugin }
  events.emit(INSPECTOR_REGISTER_EVENT, request)
  if (!request.result) return "pi-subagents is not loaded or does not accept inspector registrations"
  if (!request.result.ok) return request.result.error.message
  return request.result.registration
}

export function createHerdrCoreExtension(overrides: Partial<Deps> = {}) {
  return (pi: ExtensionAPI): void => {
    const plugin = createHcInspector({ hc: overrides.hc ?? execHc(), stateDir: overrides.stateDir ?? defaultStateDir(process.env) })
    let registration: Registration | undefined
    pi.on("session_start", () => {
      registration?.dispose()
      registration = undefined
      const outcome = registerInspector(pi.events, plugin)
      if (typeof outcome !== "string") registration = outcome
    })
    pi.on("session_shutdown", () => {
      registration?.dispose()
      registration = undefined
    })
  }
}

export default createHerdrCoreExtension()
