/**
 * Detached measurement jobs (design from spike harness-plugins-y6zf). A job is a JSON document that a
 * detached `node measure.js -` process reads from its stdin once, runs through the runner and answers
 * with a completion file written by write-then-rename. The job travels over the pipe, never through a
 * file the worker re-reads, so what the extension approved is what runs. The worker enforces the wall
 * and spend caps itself, before each launch, and aborts what is running when one is reached. Nothing in
 * this module depends on pi, so a job survives a reload or a quit of the session that started it.
 */

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { RowIssue } from "./engine/rows.ts"
import type { ModelPrice } from "./engine/spend.ts"
import type { RunnerConfig } from "./runner.ts"
import { writeJsonAtomic } from "./state.ts"
import type { ApprovedInputs, RunWorkspace } from "./workspace.ts"

/**
 * The part of the runner config that can travel through a pipe. `workspace` stands for the checkout
 * and release functions: the worker builds them, so arms that share the run worktree switch commits.
 */
export type JobRunner = Omit<RunnerConfig, "shouldStop" | "signal" | "onExecution" | "onSpend" | "checkout" | "release"> & {
  workspace?: RunWorkspace
  /** The approved frozen hashes and baseline. The worker checks them after every checkout, before the command starts. */
  approved?: ApprovedInputs
}

/** Caps the worker enforces by itself. They come from the approved config. */
export type JobLimits = {
  /** Epoch ms after which nothing launches and running executions are aborted; null for none. */
  deadlineAtMs: number | null
  /** Spend cap in USD over everything the run directory holds; null for none. */
  maxUsd: number | null
  /** Prices of the run config, then of the models seen so far. A model with no price stops a capped run. */
  prices: Record<string, ModelPrice>
}

export type JobSpec = {
  id: string
  /** An audit copy of the job is written here. The worker does not read it. */
  jobFile: string
  doneFile: string
  /** The worker stops launching executions when this file exists. */
  stopFile: string
  /** Run directory the spend is counted in. */
  runDir: string
  /** Runners, one after the other: each retry arm has its own slots to run. */
  runners: JobRunner[]
  limits: JobLimits
}

export type StopReason = "stop_file" | "max_wall" | "max_usd" | "unpriced_model"

export type JobDone = {
  id: string
  ok: boolean
  error?: string
  launched: number
  stopped: boolean
  /** Why the worker stopped early. */
  reason?: StopReason
  issues: RowIssue[]
  finishedAtMs: number
}

export type Launcher = (spec: JobSpec) => { pid?: number; error?: string }

export const writeJob = (spec: JobSpec): void => writeJsonAtomic(spec.jobFile, spec)

export function readDone(file: string): JobDone | undefined {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, "utf8")) as JobDone
  } catch {
    return undefined
  }
}

/** The default worker command: `node <package>/pi/measure.js`, next to `extensions/` in the built package. */
export function defaultWorkerCommand(): string[] {
  return ["node", fileURLToPath(new URL("../measure.js", import.meta.url))]
}

/** A completion file that reports a failure to start, so the controller sees an error and not silence. */
export function failedDone(spec: Pick<JobSpec, "id">, error: string, nowMs: number = Date.now()): JobDone {
  return { id: spec.id, ok: false, error, launched: 0, stopped: false, issues: [], finishedAtMs: nowMs }
}

/** Start the worker detached, so it outlives this process. The job goes to its stdin. */
export function spawnLauncher(command: string[] = defaultWorkerCommand()): Launcher {
  return (spec) => {
    writeJob(spec)
    const [bin, ...args] = command as [string, ...string[]]
    const fail = (e: unknown) => {
      // A start failure is written as a completion, so the poller reports it and a retry can follow.
      if (!existsSync(spec.doneFile)) writeJsonAtomic(spec.doneFile, failedDone(spec, `the worker did not start: ${e instanceof Error ? e.message : String(e)}`))
    }
    try {
      const child = spawn(bin, [...args, "-"], { detached: true, stdio: ["pipe", "ignore", "ignore"] })
      child.on("error", fail)
      child.stdin?.on("error", () => {})
      child.stdin?.end(JSON.stringify(spec))
      child.unref()
      if (child.pid === undefined) return { error: `could not start ${bin}` }
      return { pid: child.pid }
    } catch (e) {
      fail(e)
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }
}

/** Whether a process exists. A permission error still means it exists. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}
