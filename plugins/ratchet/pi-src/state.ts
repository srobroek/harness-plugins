/**
 * Run state (spec: Workspace and git > State). `state.json` is plugin-owned: rounds, best, approvals,
 * split, spend and the pending measurement. Writes go through a temporary file and a rename, so an
 * interrupted write leaves the last good state in place. It has no pi imports.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { RoundRecord, StallClass } from "./engine/report.ts"
import type { FrontierState } from "./frontier.ts"
import { runDir } from "./paths.ts"
import type { FrozenHashes, WorktreeIdentity } from "./workspace.ts"

export type Phase = "init" | "piloted" | "approved" | "running" | "finished"

/** `remeasure`: every frontier member measured again together (`frontier` policy). */
export type PendingKind = "baseline" | "round" | "rerun" | "remeasure"

/** A detached measurement that has not been gated yet. */
export type Pending = {
  id: string
  kind: PendingKind
  variant: string
  /** Attempt number for a round, 0 for the baseline. */
  n: number
  jobFile: string
  doneFile: string
  stopFile: string
  startedAtMs: number
  /** Reruns already done for this candidate. */
  reruns: number
  rerunKind?: "resume" | "double_reps"
  /** Some slots of this measurement ran in a later job than the rest: the arms are not paired by block. */
  resumed?: boolean
  /** Arm variants of this job: the candidate, and the parent and baseline arms when they are measured with it. */
  arms: { role: "candidate" | "parent" | "baseline" | "member"; variant: string; sha: string }[]
  /** Reps each arm is expected to have when the job is done. */
  expectedReps: number
  pid?: number
  /** The stop file was written, so the worker launches nothing more. */
  stopRequested?: boolean
  /** `/ratchet pause` asked the worker to stop; the gate waits for the resume. */
  suspend?: boolean
  /** The worker stopped for the pause. `/ratchet resume` runs the missing slots, then the gate goes on. `/ratchet resume` runs the missing slots, then the gate goes on. */
  suspended?: boolean
}

/** A gate message that is saved in the same write as the transition it reports, until the session has it. */
export type Wake = { id: string; message: string; at: number }

export type PilotRecord = {
  /** Mean of each metric over the pilot rows, the fixed scale of relative budgets. */
  baselineMeans: Record<string, number>
  table: unknown
  at: number
}

export type RunState = {
  version: 1
  run: string
  repo: string
  worktree: string
  /** Identity of the run worktree, recorded when it was created. */
  identity: WorktreeIdentity
  branch: string
  phase: Phase
  baseline: { sha: string; measured: boolean }
  best: { variant: string; sha: string }
  rounds: RoundRecord[]
  /** The last approved packet key. Informational: a restart needs a new approval, whatever it says. */
  approval: { key: string; atMs: number; /** Where the user answered: `pi-dialog` or `inbox`. */ channel?: string } | null
  /** Frozen-path hashes at approval. A change stops the run and asks for a new approval. */
  frozen: FrozenHashes | null
  split: { train: string[]; test: string[] } | null
  pilot: PilotRecord | null
  /** Resolved guard limits in the metric's unit. */
  budgets: Record<string, number>
  spend: { usd: number; unpricedModels: string[] }
  revertsInRow: number
  startedAtMs: number
  pausedMs: number
  pausedSinceMs: number | null
  pending: Pending | null
  stopped: { rule: string; detail: string }[]
  stalls: { classification: StallClass; atRound: number }[]
  /** Next attempt number. */
  nextN: number
  overshootUsd: number
  finishedAtMs: number | null
  /** Pending finish request: stop at the next gate. */
  finishRequested: boolean
  /** The gate message not yet delivered to the session. */
  wake: Wake | null
  /** The frontier, under the `frontier` policy. `best` is then the parent of the current candidate. */
  frontier?: FrontierState
  /** The branch the run started from: the base of the pull request. */
  baseBranch?: string
  /** What finish did after the report: the final holdout measurement and the pull request. */
  /** A finish was asked for during a measurement: the final measurement and the pull request run after its gate. */
  /** The deferred finish was cancelled before its gate: the gate publishes nothing. Cleared when a fresh finish starts. */
  finishCancelled?: boolean
  publishRequested?: boolean
  /** The commit that was pushed to the remote. Set in the save right after the push; a recorded push keeps the pick. */
  pushedSha?: string
  published?: { finalNote: string; pr: { status: "opened" | "off" | "skipped" | "failed"; url?: string; detail: string } }
  /** Analyzer run ids that finished without a recoverable cost. Survives a reload; a max_usd cap refuses launches while it is set. */
  unknownSpend?: string[]
  /** Background analyzer run ids whose completion has not arrived. Survives a reload. */
  pendingAnalyzers?: string[]
}

/** The run directory: `<git-common-dir>/ratchet/<run>/`, outside every worktree. `worktree` may be any checkout of the repository. */
const dirs = new Map<string, string>()
export function stateDir(worktree: string, run: string): string {
  const key = `${worktree}\0${run}`
  let dir = dirs.get(key)
  if (dir === undefined) {
    dir = runDir(worktree, run)
    dirs.set(key, dir)
  }
  return dir
}
export const statePath = (worktree: string, run: string): string => join(stateDir(worktree, run), "state.json")
export const configPath = (worktree: string, run: string): string => join(stateDir(worktree, run), "config.json")
export const statusPath = (worktree: string, run: string): string => join(stateDir(worktree, run), "status.md")
export const reportPath = (worktree: string, run: string): string => join(stateDir(worktree, run), "report.md")

/** Write JSON through a temporary file in the same directory, then rename it over the target. */
export function writeJsonAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`)
  renameSync(tmp, file)
}

export function writeTextAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

export const writeState = (file: string, state: RunState): void => writeJsonAtomic(file, state)

/** Read the state, or undefined when the file does not exist. A malformed file throws. */
export function readState(file: string): RunState | undefined {
  if (!existsSync(file)) return undefined
  const parsed = JSON.parse(readFileSync(file, "utf8")) as RunState
  if (parsed.version !== 1) throw new Error(`${file}: unsupported state version ${String(parsed.version)}`)
  return parsed
}

export function newState(init: { run: string; repo: string; worktree: string; identity: WorktreeIdentity; branch: string; baselineSha: string; nowMs: number }): RunState {
  return {
    version: 1,
    run: init.run,
    repo: init.repo,
    worktree: init.worktree,
    identity: init.identity,
    branch: init.branch,
    phase: "init",
    baseline: { sha: init.baselineSha, measured: false },
    best: { variant: "baseline", sha: init.baselineSha },
    rounds: [],
    approval: null,
    frozen: null,
    split: null,
    pilot: null,
    budgets: {},
    spend: { usd: 0, unpricedModels: [] },
    revertsInRow: 0,
    startedAtMs: init.nowMs,
    pausedMs: 0,
    pausedSinceMs: null,
    pending: null,
    stopped: [],
    stalls: [],
    nextN: 1,
    overshootUsd: 0,
    finishedAtMs: null,
    finishRequested: false,
    wake: null,
  }
}
