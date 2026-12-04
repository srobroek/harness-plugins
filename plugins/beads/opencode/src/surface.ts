/** Whether a session directory gets the Beads tools and skills: only where a Beads store is in reach. */

import { lstatSync } from "node:fs"
import { join } from "node:path"
import { sessionPinFor } from "@srobroek/opencode-lib/beads-store"
import { withoutInheritedPin } from "./store-pin.ts"

/** What the plugin exposes to the model in a directory. The shell gates run everywhere regardless. */
export type BeadsSurface = { tools: boolean; skill: boolean }

/**
 * Whether `store` carries a regular-file `RETIRED` marker, the opt-out the delivery plugin's
 * ledger check also reads. A symlink or any read error is not a marker.
 */
export function storeRetired(store: string): boolean {
  try {
    return lstatSync(join(store, "RETIRED")).isFile()
  } catch {
    return false
  }
}

/**
 * The Beads surface for `dir`: on when the user pinned a store with `BEADS_DIR` (an inherited pin
 * this plugin set does not count), or when the checkout resolves a `.beads` (`pinFor`, the same
 * lookup the shell pin uses) that is not retired. Without a store the tools and skills are noise.
 */
export function beadsSurfaceFor(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  pinFor: (cwd: string) => string | undefined = sessionPinFor,
): BeadsSurface {
  const pinned = withoutInheritedPin({ ...env }).BEADS_DIR
  const found = pinned !== undefined && pinned !== "" ? true : storeFound(dir, pinFor)
  return { tools: found, skill: found }
}

function storeFound(dir: string, pinFor: (cwd: string) => string | undefined): boolean {
  const store = pinFor(dir)
  return store !== undefined && !storeRetired(store)
}
