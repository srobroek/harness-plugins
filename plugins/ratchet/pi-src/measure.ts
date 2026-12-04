/**
 * Detached measurement worker: `node measure.js <job.json>`. It runs the job through the runner, then
 * writes the completion file by write-then-rename. It has no pi imports.
 */

import { existsSync, readFileSync } from "node:fs"
import type { JobDone, JobSpec } from "./jobs.ts"
import { runMeasurement } from "./runner.ts"
import { writeJsonAtomic } from "./state.ts"

export async function runJob(spec: JobSpec): Promise<JobDone> {
  const base = { id: spec.id, finishedAtMs: 0 }
  try {
    const result = await runMeasurement({ ...spec.runner, shouldStop: () => existsSync(spec.stopFile) })
    return { ...base, ok: true, launched: result.launched, stopped: result.stopped, issues: result.issues, finishedAtMs: Date.now() }
  } catch (e) {
    return { ...base, ok: false, error: e instanceof Error ? e.message : String(e), launched: 0, stopped: false, issues: [], finishedAtMs: Date.now() }
  }
}

async function main(): Promise<void> {
  const file = process.argv[2]
  if (!file) throw new Error("usage: measure.js <job.json>")
  const spec = JSON.parse(readFileSync(file, "utf8")) as JobSpec
  writeJsonAtomic(spec.doneFile, await runJob(spec))
}

if (/measure\.(js|ts)$/.test(process.argv[1] ?? "")) await main()
