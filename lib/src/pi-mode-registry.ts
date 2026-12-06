/**
 * The contract by which a pi package adds a mode to the `modes` extension's `/mode` and its cycle
 * shortcut. A mode is plain data: its tools, its OpenCode-style permission rules, and the text the
 * main session is told. The `modes` extension enforces the rules, so the package that owns the mode
 * never imports `modes` and `modes` never imports it.
 *
 * Load order between packages is not fixed, so both sides announce themselves: `offerPiMode` emits
 * the mode at once and again whenever `modes` asks with `MODE_DISCOVER_EVENT`, which `modes` emits
 * when it loads. Either order ends with the mode registered.
 */

import type { AgentPermission } from "./agent-files.ts"

export const MODE_REGISTER_EVENT = "srobroek.modes:register"
export const MODE_DISCOVER_EVENT = "srobroek.modes:discover"

/** A mode another package offers. */
export type OfferedMode = {
  /** The `/mode <id>` argument: lowercase letters, digits and `-`. */
  id: string
  /** The display name, as in "<name> mode". */
  name: string
  /** Completes "You are in <name> mode: …". */
  purpose: string
  /** Completes "You may edit files only in: …". */
  allowed: string
  /** Completes "If the user asks for work outside it, … tell them to …". */
  next: string
  /** The tools the mode may call; the main session's active tools while it is on. */
  tools: readonly string[]
  /**
   * The `read`, `edit`, `external_directory`, `shell`, `webfetch` and `subagent` rules, evaluated as
   * OpenCode does: the last match wins and no match means ask. `~/` patterns name the home directory.
   */
  rules: readonly AgentPermission[]
  /** The role instructions the main session receives on entering the mode. */
  role: string
}

/** The part of pi's event bus the contract uses. */
export type EventBus = {
  on: (event: string, handler: (data: unknown) => void) => unknown
  emit: (event: string, data: unknown) => void
}

const ID = /^[a-z][a-z0-9-]*$/
const EFFECTS: ReadonlySet<string> = new Set(["allow", "ask", "deny"])
const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== ""

/** `data` as an `OfferedMode`, or undefined when any field is missing or malformed. */
export function readOfferedMode(data: unknown): OfferedMode | undefined {
  if (data === null || typeof data !== "object") return undefined
  const mode = data as Record<string, unknown>
  if (typeof mode.id !== "string" || !ID.test(mode.id)) return undefined
  if (![mode.name, mode.purpose, mode.allowed, mode.next, mode.role].every(isText)) return undefined
  if (!Array.isArray(mode.tools) || !mode.tools.every(isText)) return undefined
  const rulesValid =
    Array.isArray(mode.rules) &&
    mode.rules.every(
      (rule) =>
        rule !== null &&
        typeof rule === "object" &&
        isText((rule as AgentPermission).action) &&
        isText((rule as AgentPermission).resource) &&
        EFFECTS.has((rule as AgentPermission).effect),
    )
  if (!rulesValid) return undefined
  const text = (value: unknown) => value as string
  return {
    id: mode.id,
    name: text(mode.name),
    purpose: text(mode.purpose),
    allowed: text(mode.allowed),
    next: text(mode.next),
    role: text(mode.role),
    tools: (mode.tools as string[]).map(text),
    rules: (mode.rules as AgentPermission[]).map(({ action, resource, effect }) => ({ action, resource, effect })),
  }
}

/** Whether `events` is a usable bus; a host without one (a test double, another harness) gets no modes. */
function usable(events: EventBus | undefined): events is EventBus {
  return typeof events?.on === "function" && typeof events?.emit === "function"
}

/** Offer `mode` to the `modes` extension, now and each time it asks. */
export function offerPiMode(events: EventBus | undefined, mode: OfferedMode): void {
  if (!usable(events)) return
  events.on(MODE_DISCOVER_EVENT, () => events.emit(MODE_REGISTER_EVENT, mode))
  events.emit(MODE_REGISTER_EVENT, mode)
}

/** Receive offered modes: `accept` gets each valid offer, then `modes` asks the packages already loaded. */
export function receivePiModes(events: EventBus | undefined, accept: (mode: OfferedMode) => void): void {
  if (!usable(events)) return
  events.on(MODE_REGISTER_EVENT, (data) => {
    const mode = readOfferedMode(data)
    if (mode !== undefined) accept(mode)
  })
  events.emit(MODE_DISCOVER_EVENT, undefined)
}
