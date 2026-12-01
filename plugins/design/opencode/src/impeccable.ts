import { join } from "node:path"
import { IMPECCABLE_INSTALL, SCAN_CAVEAT, SCAN_SUMMARY, SCAN_TOOL, type ScanRunner } from "../../shared/impeccable.ts"

export * from "../../shared/impeccable.ts"

/** The launcher's download opt-in; the scan strips it so the vendored launcher can never fetch. */
export const ALLOW_DOWNLOAD_ENV = "IMPECCABLE_ALLOW_DOWNLOAD"

export const SCAN_DESCRIPTION =
  `${SCAN_SUMMARY}\n` +
  "Runs the impeccable on PATH (the design plugin's prerequisite), or the engine already cached in ~/.impeccable, " +
  "under your permission config. With neither it refuses and names the install; it never downloads. " +
  `The boolean option confirmScan: true adds a prompt to every run. ${SCAN_CAVEAT}`

/**
 * The engine files the vendored launcher runs without a download (`scripts/impeccable`): the
 * unversioned `~/.impeccable/bin/impeccable` and the version-pinned cache. `IMPECCABLE_BIN`
 * names an engine the launcher runs as is.
 */
export function cachedEngines(env: Readonly<Record<string, string | undefined>>, engineVersion: string): string[] {
  const home = env.HOME
  const cacheRoot = env.IMPECCABLE_HOME ?? (home ? join(home, ".impeccable") : undefined)
  return [
    ...(env.IMPECCABLE_BIN ? [env.IMPECCABLE_BIN] : []),
    ...(home ? [join(home, ".impeccable", "bin", "impeccable")] : []),
    ...(cacheRoot && engineVersion ? [join(cacheRoot, "bin", engineVersion, "impeccable")] : []),
  ]
}

export type OpenCodeRunnerInput = {
  which: (bin: string) => string | null
  exists: (path: string) => boolean
  env: Readonly<Record<string, string | undefined>>
  platform: string
  /** The vendored `skills/impeccable/scripts/impeccable`, or undefined when the skill is absent. */
  launcher: string | undefined
  /** The engine version the vendored launcher pins (`scripts/VERSION`). */
  engineVersion: string
}

/**
 * OpenCode's runner: the impeccable on PATH, else the vendored launcher over a cached engine, else
 * none. There is no npx fallback, so a scan never fetches code. The POSIX launcher only: on Windows
 * the scan needs impeccable on PATH.
 */
export function openCodeScanRunner(input: OpenCodeRunnerInput): ScanRunner | null {
  const found = input.which("impeccable")
  if (found) return { kind: "path", argv: [found] }
  if (input.platform === "win32" || input.launcher === undefined || !input.exists(input.launcher)) return null
  if (!cachedEngines(input.env, input.engineVersion).some(input.exists)) return null
  return { kind: "launcher", argv: [input.launcher], unsetEnv: [ALLOW_DOWNLOAD_ENV] }
}

/** The tool result when no engine is installed: OpenCode refuses instead of downloading one. */
export const NO_ENGINE_REFUSAL =
  `${SCAN_TOOL}: no impeccable engine: impeccable is not on PATH and no engine is cached in ~/.impeccable. ` +
  `Install it with \`${IMPECCABLE_INSTALL}\` and start a new session. This tool never downloads it.`

type Evaluation = { action: string; resources: ReadonlyArray<string>; effect: string; message?: string }

/** Opt-in (`confirmScan: true`): turn an allowed scan into a prompt. */
export function confirmScan(evaluation: Evaluation): void {
  if (evaluation.effect !== "allow" || evaluation.action !== SCAN_TOOL) return
  evaluation.effect = "ask"
  evaluation.message = `Run impeccable detect on ${evaluation.resources.join(", ")}?`
}
