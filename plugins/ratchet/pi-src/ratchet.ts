/**
 * pi-ratchet: pi adapter stub. The tools, commands and loop driver arrive in later changes.
 * Decision logic lives in `./engine/` as pure functions with no pi imports.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

export default function ratchet(_pi: ExtensionAPI): void {}
