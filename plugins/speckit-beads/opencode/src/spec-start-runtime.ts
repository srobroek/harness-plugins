import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { join } from "node:path"
import type { Readable } from "node:stream"
import { embeddedStoreFor, withEmbeddedWriteLock } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import type { Command, StartOptions, StartResult } from "./spec-start.ts"
import { payload, startSpec } from "./spec-start.ts"

/**
 * The Beads embedded-write lock. The default is the shared `bd-embedded-write-lock` module,
 * bundled into this package: the lock is a file next to the store plus a process-global
 * coordinator, so any other bundle of the module (the beads plugin ships one) takes turns
 * with this one on the same store.
 */
export interface LockModule {
  embeddedStoreFor(cwd: string, env: NodeJS.ProcessEnv): string | undefined
  withEmbeddedWriteLock<T>(
    cwd: string,
    owner: string,
    write: () => Promise<T>,
    env: NodeJS.ProcessEnv,
    deadline?: number,
    signal?: AbortSignal,
  ): Promise<{ kind: "done"; value: T } | { kind: "failed"; reason: string }>
}
export const BEADS_LOCK: LockModule = { embeddedStoreFor, withEmbeddedWriteLock }
export type RuntimeOptions = StartOptions
export type RuntimeTimers = Pick<typeof globalThis, "setTimeout" | "clearTimeout">
/**
 * Each bounded `bd` command gets its own bound, sized for a cold embedded store, where one
 * read alone can take 30-50 s; it matches the Beads runner's bound for one-bead writes.
 * `mol pour`, `mol bond` and `gate resolve` get no timer, because killing them partway leaves a
 * half-built run; only the caller's abort signal stops them.
 */
export const COMMAND_MS = 120_000
const UNBOUNDED = new Set(["mol pour", "mol bond", "gate resolve"])
/** The commands that create a run. */
const CREATES = new Set(["mol pour", "mol bond"])
/** The commands whose JSON output the start reads. */
const READS = new Set(["query", "show", "list", "mol"])
/** How long a stopped `bd` gets after SIGTERM before SIGKILL, as the Beads runner allows. */
const TERMINATION_GRACE_MS = 5_000
export interface IncompleteDetails {
  status: "INCOMPLETE"
  step: string
  elapsedMs: number
  completedSteps: string[]
  root?: string
}
/** A start stopped by its store-lock wait, a command bound, or cancellation: never a half-done success. */
export class IncompleteStart extends Error {
  constructor(
    message: string,
    readonly details: IncompleteDetails,
  ) {
    super(message)
    this.name = "IncompleteStart"
  }
}
/**
 * The root a pour or bond created: a pour names it `new_epic_id`; a bond maps the formula
 * name, its root step, to the new id.
 */
export function createdRootOf(created: unknown, formula: string | undefined): string | undefined {
  if (created === null || typeof created !== "object") return undefined
  const result = created as { new_epic_id?: unknown; id_mapping?: unknown }
  if (typeof result.new_epic_id === "string") return result.new_epic_id
  const mapping = result.id_mapping
  if (formula === undefined || mapping === null || typeof mapping !== "object") return undefined
  const id = (mapping as Record<string, unknown>)[formula]
  return typeof id === "string" ? id : undefined
}

/**
 * Collects a stream as UTF-8 text. The stream's own decoder carries an incomplete character
 * from one chunk to the next, so a character split across chunks stays whole.
 */
export function captureUtf8(stream: Readable): () => string {
  let text = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk: string) => {
    text += chunk
  })
  return () => text
}

export async function runSpecStart(
  options: RuntimeOptions,
  signal?: AbortSignal,
  commandMs = COMMAND_MS,
  module: LockModule = BEADS_LOCK,
  timers: RuntimeTimers = globalThis,
): Promise<StartResult> {
  const started = Date.now()
  const cwd = realpathSync(options.workspace)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BEADS_DIR: realpathSync(join(cwd, ".beads")),
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS: "/usr/bin/false",
    SSH_ASKPASS_REQUIRE: "force",
    PAGER: "cat",
    GIT_PAGER: "cat",
    BD_NON_INTERACTIVE: "1",
    BD_NO_PAGER: "1",
  }
  delete env.BEADS_DOLT_SHARED_SERVER
  if (!module.embeddedStoreFor(cwd, env))
    throw new Error("Canonical embedded store unavailable; no unserialised bd mutation is allowed")
  const completedSteps: string[] = []
  let root = options.root
  const incomplete = (step: string, why: string): IncompleteStart => {
    const details: IncompleteDetails = {
      status: "INCOMPLETE",
      step,
      elapsedMs: Date.now() - started,
      completedSteps: [...completedSteps],
      ...(root === undefined ? {} : { root }),
    }
    if (!completedSteps.length && why === "cancelled before")
      return new IncompleteStart(`Workflow start cancelled before \`${step}\`. No workflow-start command ran.`, details)
    const pour = completedSteps.some((done) => CREATES.has(done))
      ? `the pour completed${root === undefined ? "" : ` (root ${root})`}`
      : CREATES.has(step)
        ? "a pour was issued and may be partial"
        : "no pour was issued"
    const ran = completedSteps.length ? `Completed: ${completedSteps.join(", ")}` : "No earlier command completed"
    return new IncompleteStart(
      `Workflow start incomplete: ${why} \`${step}\`. ${ran}; ${pour}. Inspect the run before retrying.`,
      details,
    )
  }
  const command: Command = (args) => {
    const step = args[0] === "mol" || args[0] === "gate" ? `${args[0]} ${args[1]}` : String(args[0])
    if (signal?.aborted) return Promise.reject(incomplete(step, "cancelled before"))
    const { promise, resolve: resolveResult, reject } = Promise.withResolvers<unknown>()
    const child = spawn("bd", [...args, "--json"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let stopped: string | undefined
    let grace: ReturnType<typeof setTimeout> | undefined
    // The runtime is shared with the CLI, so no handler ctx timers exist here: the raw
    // timers below only ever call kill, which is wrapped because a throw from a timer
    // callback would surface as an uncaughtException in the session.
    const kill = (name: NodeJS.Signals): void => {
      try {
        child.kill(name)
      } catch {
        /* bd already exited; its close event settles the call. */
      }
    }
    const stop = (why: string): void => {
      if (stopped !== undefined) return
      stopped = why
      kill("SIGTERM")
      grace = timers.setTimeout(() => kill("SIGKILL"), TERMINATION_GRACE_MS)
    }
    const bound = UNBOUNDED.has(step)
      ? undefined
      : timers.setTimeout(() => stop(`${commandMs / 1000} s bound reached during`), commandMs)
    const cancel = (): void => stop("cancelled during")
    signal?.addEventListener("abort", cancel, { once: true })
    const settle = (): void => {
      timers.clearTimeout(bound)
      timers.clearTimeout(grace)
      signal?.removeEventListener("abort", cancel)
    }
    const stdout = captureUtf8(child.stdout)
    const stderr = captureUtf8(child.stderr)
    child.on("error", (error) => {
      settle()
      reject(error)
    })
    // Settled only once bd has exited, so the store lock is never handed on while it still writes.
    child.on("close", (code) => {
      settle()
      if (stopped !== undefined) {
        reject(incomplete(step, stopped))
        return
      }
      if (code !== 0) {
        reject(new Error(stderr().trim() || `Beads command exited ${code}; inspect the run before retrying`))
        return
      }
      completedSteps.push(step)
      if (!READS.has(String(args[0]))) {
        resolveResult(undefined)
        return
      }
      let value: unknown
      try {
        value = JSON.parse(stdout())
      } catch {
        reject(new Error("Beads returned invalid JSON; inspect the run before retrying"))
        return
      }
      const created = CREATES.has(step) ? payload(value) : undefined
      const createdRoot = createdRootOf(created, args[2])
      if (createdRoot !== undefined) root = createdRoot
      resolveResult(value)
    })
    return promise
  }
  // One hold of the store's write lock spans lookup, pour, and metadata writes, so a
  // concurrent start for this workspace waits and then finds the root this one created.
  // The wait uses the Beads default bound; the signal abandons it.
  const owner = `speckit-start/${options.spec ?? options.root}/${randomUUID()}`
  const held = await module.withEmbeddedWriteLock(cwd, owner, () => startSpec(options, command), env, undefined, signal)
  if (held.kind === "failed")
    throw new IncompleteStart(`${held.reason} No workflow-start command ran.`, {
      status: "INCOMPLETE",
      step: "store lock",
      elapsedMs: Date.now() - started,
      completedSteps: [],
    })
  return held.value
}
