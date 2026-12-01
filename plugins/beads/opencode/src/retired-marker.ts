import { spawnSync } from "node:child_process"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { hardenedGitEnv, SAFE_GIT_ARGS } from "@srobroek/opencode-lib/safe-git"

const MARKER_LIMIT = 4096
const GIT_TIMEOUT_MS = 5000

function git(cwd: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", [...SAFE_GIT_ARGS, ...args], {
    cwd,
    encoding: "utf8",
    env: hardenedGitEnv(process.env),
    stdio: ["ignore", "pipe", "ignore"],
    timeout: GIT_TIMEOUT_MS,
  })
  return result.status === 0 && typeof result.stdout === "string" ? result.stdout : undefined
}

/**
 * True only when `store` (a `.beads` directory) carries trusted retirement evidence: a regular, non-symlink,
 * non-empty, bounded text `RETIRED` marker that is also committed at HEAD of the repository holding the store,
 * with identical content. A missing, symlinked, malformed, untracked, modified or unreadable marker is not retired,
 * so a marker planted in the working tree cannot switch the write gate off.
 */
export function storeRetired(store: string): boolean {
  try {
    if (basename(store) !== ".beads" || !lstatSync(store).isDirectory()) return false
    const marker = join(store, "RETIRED")
    const stat = lstatSync(marker)
    if (!stat.isFile() || stat.size === 0 || stat.size > MARKER_LIMIT) return false
    if (readFileSync(marker).includes(0)) return false
    const root = dirname(store)
    const top = git(root, ["rev-parse", "--show-toplevel"])?.trim()
    if (top === undefined || top === "" || realpathSync(top) !== realpathSync(root)) return false
    const tree = git(root, ["ls-tree", "-z", "HEAD", "--", ":(literal).beads/RETIRED"])
    const match = /^100644 blob ([0-9a-f]{40,64})\t\.beads\/RETIRED\0$/.exec(tree ?? "")
    if (match === null) return false
    const hash = git(root, ["hash-object", "--no-filters", "--", marker])?.trim()
    return hash === match[1]
  } catch {
    return false
  }
}
