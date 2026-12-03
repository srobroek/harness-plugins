/**
 * The machine a pi session runs on, for the epic host check (`remote_workers_host`). It is independent
 * of the actor: actors do not name a host.
 */

import { hostname as osHostname } from "node:os"

/**
 * This machine's label: `BEADS_NODE_ID` when set (bd's per-machine replica id), else the short
 * hostname. `undefined` when neither is known, so a reserved epic refuses rather than matching a
 * made-up label.
 */
export function hostIdentity(
  env: Readonly<Record<string, string | undefined>> = process.env,
  hostname: () => string = osHostname,
): string | undefined {
  const node = (env.BEADS_NODE_ID ?? "").trim()
  if (node !== "") return node
  let name = ""
  try {
    name = hostname()
  } catch {
    return undefined
  }
  const short = (name.split(".", 1)[0] ?? "").trim()
  return short === "" ? undefined : short
}
