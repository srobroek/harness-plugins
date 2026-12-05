/** Plugin-internal `bd` runs and store resolution shared by the lifecycle modules. */

import { randomUUID } from "node:crypto"
import { existsSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { type BdInvocation, bdInvocations, flagEnabled, globalValue, invocationFromArgv } from "@srobroek/opencode-lib/bd-actor-gate"
import { withEmbeddedWriteLock, writesStore } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { EMBEDDED_PIN_ENV } from "@srobroek/opencode-lib/beads-pin"
import { ambientStore, sessionPinFor } from "@srobroek/opencode-lib/beads-store"
import { supervise } from "@srobroek/opencode-lib/subprocess"

/** The fixed ceiling on one internal `bd` command. Cold embedded reads run 30-50 seconds. */
const BD_COMMAND_CEILING_MS = 120_000

export { EMBEDDED_PIN_ENV }

/** The environment for a plugin-internal `bd` read from `cwd`. */
export function lifecycleBdEnvironment(cwd: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  if (env.BEADS_DIR === undefined || env.BEADS_DIR === "") {
    delete env.BEADS_DIR
    const resolved = ambientStore(cwd, env)
    if (resolved !== undefined) env.BEADS_DIR = resolved
  }
  return boundedBdEnvironment(env)
}

function boundedBdEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    ...EMBEDDED_PIN_ENV,
    BD_NO_PAGER: "1",
    BD_NON_INTERACTIVE: "1",
    BD_DOLT_AUTO_START: "false",
    NO_COLOR: "1",
  }
}

/** The directory's own `.beads`, when it exists. */
function ownBeads(cwd: string): string | undefined {
  const dir = join(cwd, ".beads")
  try {
    return statSync(dir).isDirectory() ? dir : undefined
  } catch {
    return undefined
  }
}

/** The store directory bd would open from `cwd` under `env`: `BEADS_DIR`, then `./.beads`, then `BEADS_DB`. */
export function bdStoreDir(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const dir = ambientStore(cwd, env, ownBeads)
  if (dir === undefined) return undefined
  try {
    return statSync(dir).isDirectory() ? resolve(dir) : undefined
  } catch {
    return undefined
  }
}

export function boundedFailure(reason: string): string {
  const oneLine = reason.replace(/\s+/g, " ").trim()
  return oneLine.length > 160 ? `${oneLine.slice(0, 157)}...` : oneLine
}

/**
 * The JSON bd printed, ignoring the human summary it prints first.
 *
 * `bd gate check --json` writes its progress lines and then the envelope, so the
 * payload is the last block that parses to the end of the output.
 */
export function parseTrailingJson(stdout: string): unknown {
  const text = stdout.trim()
  if (!text) return undefined
  if (text === "null") return null
  const starts: number[] = []
  if (text[0] === "{" || text[0] === "[") starts.push(0)
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === "\n" && (text[i + 1] === "{" || text[i + 1] === "[")) starts.push(i + 1)
  }
  for (let i = starts.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(text.slice(starts[i]))
    } catch {
      // An earlier candidate may still parse: bd's own summary can contain braces.
    }
  }
  return undefined
}

/** Unwrap `BD_JSON_ENVELOPE=1` output; bare `--json` passes through. */
export function envelopeData(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if ("schema_version" in record && "data" in record) return record.data
  return value
}

/**
 * The stale-skip warning, from either shape bd reports it in. Only a real import
 * produces it: `--dry-run` reports every row as `created` and never compares.
 */
export function staleSkipNotice(output: string): string | undefined {
  let stale: string | undefined
  const data = envelopeData(parseTrailingJson(output))
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const ids = (data as Record<string, unknown>).stale_skipped_ids
    if (Array.isArray(ids) && ids.length > 0) stale = ids.map(String).join(", ")
  }
  if (stale === undefined) {
    const plain = output.match(/\((\d+) stale skipped/)
    if (plain && Number(plain[1]) > 0) stale = `${plain[1]} row(s)`
  }
  if (stale === undefined) return undefined
  return [
    `\`bd import\` skipped stale rows (${stale}): the JSONL export is BEHIND this database and local state was kept.`,
    "A stale skip alone needs no remote operation. Use `bd dolt pull` to take peer changes (and `bd dolt push` to share yours) only when a Dolt remote is configured. Do not stage or commit `.beads/issues.jsonl`: it is an optional export, not the sync channel.",
  ].join(" ")
}

export type BdRunResult = { output: string } | { failure: string }

/** How the plugin runs `bd` itself. Replaceable in tests. */
export type BdRun = (cwd: string, args: string[], deadline: number, env: NodeJS.ProcessEnv) => Promise<BdRunResult>

/**
 * The lock owner of one independent plugin-internal write.
 *
 * The owner id is what separates a nested writer, which joins a hold, from a concurrent
 * one, which waits. The hold registry is shared by every plugin version in the process,
 * so an id from a per-module counter and the process id could repeat across two loaded
 * versions and turn an independent write into a "nested" one that skips the lock. A
 * random id cannot repeat across modules. Its `v2` prefix keeps it from ever equalling
 * the earlier `beads-plugin-run-<pid>-<n>` form an already-running older version emits;
 * two older versions still share that counter space, as before this change.
 */
export function internalWriteOwner(): string {
  return `beads-plugin-run-v2-${randomUUID()}`
}

/** Run bd, under the embedded write lock when the verb writes. */
export const runBdResult: BdRun = (cwd, args, deadline, env) => runBdAs(internalWriteOwner(), cwd, args, deadline, env)

/**
 * Hold the embedded write lock of the store `env` names while `task` runs; the runner `task` gets joins
 * that hold, so its writes run back to back. Returns why the hold could not be taken.
 */
export async function holdStoreWrites(
  cwd: string,
  env: NodeJS.ProcessEnv,
  deadline: number,
  task: (run: BdRun) => Promise<void>,
): Promise<string | undefined> {
  const owner = internalWriteOwner()
  const held = await withEmbeddedWriteLock(cwd, owner, () => task((runCwd, args, runDeadline, runEnv) => runBdAs(owner, runCwd, args, runDeadline, runEnv)), env, deadline)
  return held.kind === "failed" ? boundedFailure(held.reason) : undefined
}

/**
 * {@link runBdResult} with a caller-chosen lock owner. A write under an owner that already holds
 * the store (inside `withEmbeddedWriteLock` with the same owner) joins that hold instead of
 * waiting behind it, so one caller can keep the store across a read and several writes.
 */
export async function runBdAs(
  owner: string,
  cwd: string,
  args: string[],
  deadline: number,
  env: NodeJS.ProcessEnv,
): Promise<BdRunResult> {
  const execute = (): Promise<BdRunResult> => spawnBd(cwd, args, deadline, env)
  let result: BdRunResult
  if (writesStore(invocationFromArgv(args))) {
    const locked = await withEmbeddedWriteLock(cwd, owner, execute, env, deadline)
    result = locked.kind === "failed" ? { failure: boundedFailure(locked.reason) } : locked.value
  } else {
    result = await execute()
  }
  return Date.now() >= deadline ? { failure: "bd command timed out" } : result
}

async function spawnBd(cwd: string, args: string[], deadline: number, env: NodeJS.ProcessEnv): Promise<BdRunResult> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return { failure: "bd command timed out" }
  const started = Date.now()
  try {
    const proc = Bun.spawn(["bd", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...env, BD_NO_PAGER: "1", BD_NON_INTERACTIVE: "1", BD_JSON_ENVELOPE: "1" },
    })
    // A read is unreferenced so a slow one cannot hold the host open. A write runs inside
    // the embedded write lock this process holds and must not be cut off mid-journal.
    const read = !writesStore(invocationFromArgv(args))
    if (read) proc.unref()
    const run = await supervise(proc, { timeoutMs: Math.min(BD_COMMAND_CEILING_MS, remaining), unref: read })
    if (run.kind === "timeout") return { failure: "bd command timed out" }
    if (run.kind !== "exited") return { failure: "bd ended without reporting an exit status" }
    const { exitCode: code, stdout: out, stderr } = run
    if (code === 0) return { output: out }
    if (Date.now() >= deadline || Date.now() - started >= remaining) return { failure: "bd command timed out" }
    const detail = stderr.replace(/\s+/g, " ").trim()
    return { failure: boundedFailure(`bd exited with code ${code}${detail ? `: ${detail}` : ""}`) }
  } catch (error) {
    if (Date.now() >= deadline || Date.now() - started >= remaining) return { failure: "bd command timed out" }
    return { failure: boundedFailure(`bd could not run: ${error instanceof Error ? error.message : String(error)}`) }
  }
}

function canonicalStore(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** The store one `bd` invocation opens, when it is a local one. */
export function bdStoreForInvocation(
  invocation: BdInvocation,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (flagEnabled(invocation.globals, ["--global"]) || globalValue(invocation.globals, ["--database"]) !== undefined)
    return undefined
  const directory = globalValue(invocation.globals, ["-C", "--directory"])
  const db = globalValue(invocation.globals, ["--db"])
  const base = directory === undefined ? cwd : resolve(cwd, directory)
  if (db !== undefined) {
    const target = resolve(base, db)
    if (!existsSync(target)) return undefined
    return canonicalStore(statSync(target).isDirectory() ? target : dirname(target))
  }
  if (directory !== undefined) return canonicalStore(sessionPinFor(base) ?? join(base, ".beads"))
  const local = invocation.prefix.findLast((token) => token.startsWith("BEADS_DIR="))?.slice("BEADS_DIR=".length)
  const named = local === undefined ? env : { ...env, BEADS_DIR: local }
  return canonicalStore(ambientStore(cwd, named) ?? join(cwd, ".beads"))
}

/** Command-local `BEADS_DIR=` assignments on bd invocations override the ambient one. */
export function environmentForCommand(command: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const invocation of bdInvocations(command)) {
    const assignment = invocation.prefix.findLast((token) => token.startsWith("BEADS_DIR="))
    if (assignment !== undefined) env.BEADS_DIR = assignment.slice("BEADS_DIR=".length)
  }
  return env
}
