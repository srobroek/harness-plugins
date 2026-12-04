/** Whether a session directory gets the Beads tools and skills: only where a Beads store is in reach. */

import { lstatSync } from "node:fs"
import { join } from "node:path"
import { sessionPinFor } from "@srobroek/opencode-lib/beads-store"
import { sessionStore } from "./store-pin.ts"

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
 * The Beads surface for `dir`: on when the session resolves a store the way its shells do
 * ({@link sessionStore}), unless the plugin chose that store and it is retired. A store the user
 * names in `BEADS_DIR` is taken as chosen. Without a store the tools and skills are noise.
 */
export function beadsSurfaceFor(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  pinFor: (cwd: string) => string | undefined = sessionPinFor,
): BeadsSurface {
  const chosen = sessionStore(dir, { ...env }, pinFor)
  const found = chosen !== undefined && (chosen.chosenBy === "user" || !storeRetired(chosen.store))
  return { tools: found, skill: found }
}
