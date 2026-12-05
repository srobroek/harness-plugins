/**
 * What a path is, as far as a beads ledger (a `.beads` directory) goes: the directory test, the
 * canonical spelling, whether a directory is a ledger, and the environment that points `bd` at one.
 * A leaf module, so the store resolver, the write lock and the plugins can share it.
 */

import { realpathSync, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { readBounded } from "./bounded-read.ts"

/** Whether `path` is a directory (a symlink to one counts). */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * The canonical spelling of a path: a symlinked or `..`-laden path names the same ledger as its
 * resolved form. A path that does not exist is only resolved lexically.
 */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Whether `path` is an absolute ledger directory: an `embeddeddolt/` directory, or a readable
 * `metadata.json`, `config.yaml` or `redirect` file. A carrier that cannot be read safely (a
 * symlink, a FIFO, an oversized file) does not count.
 */
export function isLedgerDirectory(path: string): boolean {
  if (!isAbsolute(path) || !isDirectory(path)) return false
  if (isDirectory(join(path, "embeddeddolt"))) return true
  return ["metadata.json", "config.yaml", "redirect"].some((file) => readBounded(join(path, file)).kind === "text")
}

/** The environment a `bd` run for `ledger` gets: its ledger, whatever the session inherited. */
export function ledgerEnv(ledger: string): Record<string, string> {
  return { BEADS_DIR: ledger }
}
