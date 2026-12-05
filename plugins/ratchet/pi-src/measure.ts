/**
 * Detached measurement worker: `node measure.js -`. It reads the job from stdin once, runs it through the
 * runner, then writes the completion file by write-then-rename. It enforces the job's caps before each
 * launch and aborts the running executions when one is reached or the stop file appears. It has no pi
 * imports.
 */

import { existsSync, readFileSync } from "node:fs"
import type { ModelPrice } from "./engine/spend.ts"
import type { JobDone, JobSpec, StopReason } from "./jobs.ts"
import { runMeasurement } from "./runner.ts"
import { appendSpend, createSpendMeter, type SpendMeter } from "./spend-scan.ts"
import { writeJsonAtomic } from "./state.ts"
import { checkoutApproved, restoreBranch } from "./workspace.ts"

const CHECK_MS = 200

/** The caps of a job or of a measurement that runs in the plugin process. */
export type Caps = { stopFile: string; runDir: string; limits: JobSpec["limits"]; /** Live registry lookup for a model that no configured price covers. */ registry?: (model: string) => ModelPrice | undefined }

/** The spend meter of a job's caps. Hold one for the life of a measurement so each check reads only the rows appended since the last. */
export const spendMeterFor = (caps: Caps): SpendMeter => createSpendMeter(caps.runDir, { overrides: caps.limits.prices, registry: caps.registry })

/** Why a measurement must stop now, or undefined. Pure over the clock and the files. Pass a `meter` to check repeatedly without rescanning. */
export function capReason(caps: Caps, nowMs: number, meter?: SpendMeter): StopReason | undefined {
  if (existsSync(caps.stopFile)) return "stop_file"
  const { deadlineAtMs, maxUsd } = caps.limits
  if (deadlineAtMs !== null && nowMs >= deadlineAtMs) return "max_wall"
  if (maxUsd !== null) {
    const spend = (meter ?? spendMeterFor(caps))()
    if (spend.usd >= maxUsd) return "max_usd"
    if (spend.unpriced.length > 0) return "unpriced_model"
  }
  return undefined
}

/** Why the job must stop now, or undefined. */
export const stopReason = (spec: JobSpec, nowMs: number, meter?: SpendMeter): StopReason | undefined => capReason(spec, nowMs, meter)

export async function runJob(spec: JobSpec, now: () => number = Date.now): Promise<JobDone> {
  const base = { id: spec.id, finishedAtMs: 0 }
  const abort = new AbortController()
  let reason: StopReason | undefined
  const meter = spendMeterFor(spec)
  const check = (): boolean => {
    if (!reason) {
      reason = stopReason(spec, now(), meter)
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
