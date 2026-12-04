/**
 * Detached measurement worker: `node measure.js -`. It reads the job from stdin once, runs it through the
 * runner, then writes the completion file by write-then-rename. It enforces the job's caps before each
 * launch and aborts the running executions when one is reached or the stop file appears. It has no pi
 * imports.
 */

import { existsSync, readFileSync } from "node:fs"
import type { JobDone, JobSpec, StopReason } from "./jobs.ts"
import { runMeasurement } from "./runner.ts"
import { appendSpend, runSpend } from "./spend-scan.ts"
import { writeJsonAtomic } from "./state.ts"
import { checkoutApproved, restoreBranch } from "./workspace.ts"

const CHECK_MS = 200

/** Why the job must stop now, or undefined. Pure over the clock and the files. */
export function stopReason(spec: JobSpec, nowMs: number): StopReason | undefined {
  if (existsSync(spec.stopFile)) return "stop_file"
  const { deadlineAtMs, maxUsd, prices } = spec.limits
  if (deadlineAtMs !== null && nowMs >= deadlineAtMs) return "max_wall"
  if (maxUsd !== null) {
    const spend = runSpend(spec.runDir, { overrides: prices })
    if (spend.usd >= maxUsd) return "max_usd"
    if (spend.unpriced.length > 0) return "unpriced_model"
  }
  return undefined
}

export async function runJob(spec: JobSpec, now: () => number = Date.now): Promise<JobDone> {
  const base = { id: spec.id, finishedAtMs: 0 }
  const abort = new AbortController()
  let reason: StopReason | undefined
  const check = (): boolean => {
    if (!reason) {
      reason = stopReason(spec, now())
      if (reason) abort.abort()
    }
    return reason !== undefined
  }
  const timer = setInterval(check, CHECK_MS)
  let launched = 0
  const issues: JobDone["issues"] = []
  try {
    for (const runner of spec.runners) {
      if (check()) break
      const { workspace, approved, ...config } = runner
      const result = await runMeasurement({
        ...config,
        signal: abort.signal,
        shouldStop: check,
        onExecution: () => void check(),
        onSpend: (rows) => appendSpend(spec.runDir, rows),
        ...(workspace ? { checkout: (arm) => checkoutApproved(workspace, arm.commit, approved), release: () => restoreBranch(workspace) } : {}),
      })
      launched += result.launched
      issues.push(...result.issues)
      if (result.stopped) break
    }
    check()
    return { ...base, ok: true, launched, stopped: reason !== undefined, ...(reason ? { reason } : {}), issues, finishedAtMs: Date.now() }
  } catch (e) {
    return { ...base, ok: false, error: e instanceof Error ? e.message : String(e), launched, stopped: false, issues, finishedAtMs: Date.now() }
  } finally {
    clearInterval(timer)
  }
}

async function main(): Promise<void> {
  if (process.argv[2] !== "-") throw new Error("usage: measure.js - (the job JSON on stdin)")
  const spec = JSON.parse(readFileSync(0, "utf8")) as JobSpec
  writeJsonAtomic(spec.doneFile, await runJob(spec))
}

if (/measure\.(js|ts)$/.test(process.argv[1] ?? "")) await main()
