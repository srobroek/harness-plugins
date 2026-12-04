/**
 * pi-ratchet: pi adapter stub. The tools, commands and loop driver arrive in later changes.
 * Decision logic lives in `./engine/` as pure functions with no pi imports.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

export type RatchetDeps = Record<string, unknown>

export function createRatchet(_pi: ExtensionAPI, _deps: RatchetDeps = {}): void {}

export default function ratchet(pi: ExtensionAPI): void {
  createRatchet(pi)
}
