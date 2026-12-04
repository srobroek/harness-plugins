/**
 * Detached measurement jobs (design from spike harness-plugins-y6zf). A job is a JSON file that a
 * detached `node measure.js <job>` process reads, runs through the runner and answers with a completion
 * file written by write-then-rename. Nothing in this module depends on pi, so a job survives a reload
 * or a quit of the session that started it.
 */

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { RowIssue } from "./engine/rows.ts"
import type { RunnerConfig } from "./runner.ts"
import { writeJsonAtomic } from "./state.ts"

/** The part of the runner config that can travel through a file. */
export type JobRunner = Omit<RunnerConfig, "shouldStop" | "signal" | "onExecution">

export type JobSpec = {
  id: string
  jobFile: string
  doneFile: string
  /** The worker stops launching executions when this file exists. */
  stopFile: string
  runner: JobRunner
}

export type JobDone = {
  id: string
  ok: boolean
  error?: string
  launched: number
  stopped: boolean
  issues: RowIssue[]
  finishedAtMs: number
}

export type Launcher = (spec: JobSpec) => { pid?: number }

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

/** Start the worker detached, so it outlives this process. */
export function spawnLauncher(command: string[] = defaultWorkerCommand()): Launcher {
  return (spec) => {
    writeJob(spec)
    const [bin, ...args] = command as [string, ...string[]]
    const child = spawn(bin, [...args, spec.jobFile], { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
    return { pid: child.pid }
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
