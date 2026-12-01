/**
 * The file a pi `edit` or `write` call opens, resolved the way pi resolves it.
 *
 * pi 1.6.1 and 1.7.0 resolve both tools' `path` with `resolveToCwd` from
 * `dist/core/tools/path-utils.js`, which calls `resolvePath` in `dist/utils/paths.js` with
 * Unicode-space normalization and `@` stripping. The package does not export that function, so this
 * module copies it. `tool-path.test.ts` checks the copy against the real tool definitions. Neither
 * tool uses the read tool's fallbacks (NFD, curly quotes, the AM/PM narrow space).
 */

import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** The characters pi turns into a plain space in a tool path. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/** pi's `normalizeWindowsShellPath`: a Git Bash, MSYS, Cygwin or WSL drive path as a Windows path. */
function windowsShellPath(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return path
  const match = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i)
  if (!match) return path
  return `${(match[1] as string).toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`
}

/** pi's `normalizePath` with tilde expansion on, as both tools and the base directory use it. */
function normalize(input: string, toolInput: boolean): string {
  let path = input
  if (toolInput) path = path.replace(UNICODE_SPACES, " ")
  if (toolInput && path.startsWith("@")) path = path.slice(1)
  if (process.platform === "win32") path = windowsShellPath(path)
  const home = homedir()
  if (path === "~") return home
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) return join(home, path.slice(2))
  if (/^file:\/\//.test(path)) return fileURLToPath(path)
  return path
}

/**
 * The absolute path pi's `edit` and `write` open for `path` in a session at `cwd`. Throws where pi
 * throws, for example on a `file://` URL with a remote host, so the caller can refuse what it
 * cannot place.
 */
export function piToolPath(path: string, cwd: string): string {
  const normalized = normalize(path, true)
  return isAbsolute(normalized) ? resolve(normalized) : resolve(normalize(cwd, false), normalized)
}
