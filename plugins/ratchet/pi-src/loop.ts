/**
 * Loop driver (spec: Loop driver; wake-up design from spike harness-plugins-y6zf). It keeps the agent
 * working between rounds, wakes the idle session when a detached measurement has been gated, pauses
 * persistently and builds the deterministic compaction summary.
 *
 * The measurement runs in a detached process that writes a completion file. The driver only polls for
 * that file as an optimisation; the file and `state.json` are the source of truth, so a reload loses
 * nothing: `start` re-reads them. The timer is cleared in `stop`, which the adapter calls from
 * `session_shutdown`. `send` can throw once the context is stale, so every send is wrapped.
 */

import type { RoundRecord } from "./engine/report.ts"
import type { RunState, Wake } from "./state.ts"

export type TimerHandle = number | ReturnType<typeof setInterval>

export type Timers = { set(fn: () => void, ms: number): TimerHandle; clear(handle: TimerHandle): void }

export const realTimers: Timers = { set: (fn, ms) => setInterval(fn, ms), clear: (h) => clearInterval(h) }

export type LoopHost = {
  /** Process a finished measurement, if any, and return the gate wake (id and message) to wake the session with. */
  takeWake(): Wake | null
  /** Called once the session is seen to hold the message, so it is not sent again. Not called by the driver after `send`. */
  ackWake(id: string): void
  /** `pi.sendMessage(..., { triggerTurn: true })`. The id travels with the message. May throw when the context is stale. */
  send(message: string, id: string): void
  /** The session is idle, so a message sent now starts a turn instead of waiting in a queue that an abort clears. */
  isIdle?(): boolean
  state(): RunState | undefined
  /** The run holds no approval in this session: do not ask the agent to continue. */
  needsApproval?(): boolean
}

/** The run may go on: approved, not finished, not paused, no stop rule fired and no measurement running. */
export function shouldContinue(state: RunState | undefined): boolean {
  if (!state) return false
  if (state.phase !== "approved" && state.phase !== "running") return false
  return state.pausedSinceMs === null && state.stopped.length === 0 && state.pending === null && !state.finishRequested
}

/** Pause persistently. The caller writes the state. */
export function pauseRun(state: RunState, nowMs: number): void {
  if (state.pausedSinceMs === null) state.pausedSinceMs = nowMs
}

export function resumeRun(state: RunState, nowMs: number): void {
  if (state.pausedSinceMs === null) return
  state.pausedMs += Math.max(0, nowMs - state.pausedSinceMs)
  state.pausedSinceMs = null
}

const RECENT_ROUNDS = 5

const roundLine = (r: RoundRecord): string => `- Round ${r.n} (${r.variant}): ${r.summary}: ${r.decision}. ${r.redacted.join("; ")}`

/** Same input, same text: no clock, no randomness. */
export function compactionSummary(input: { config: string; statusMd: string; state: RunState }): string {
  const { state } = input
  const recent = state.rounds.slice(-RECENT_ROUNDS)
  return [
    `# Ratchet run ${state.run} (continues after compaction)`,
    "",
    `Phase: ${state.phase}. Best: ${state.best.variant} (${state.best.sha.slice(0, 10)}). Worktree: ${state.worktree}`,
    `Rounds so far: ${state.rounds.length}. Reverts in a row: ${state.revertsInRow}.`,
    "Continue the round procedure: ratchet_train_view, one analyzer subagent, apply one change, ratchet_attempt.",
    "",
    "## Config (frozen)",
    input.config,
    "",
    "## Status",
    input.statusMd,
    "",
    "## Recent rounds",
    ...(recent.length > 0 ? recent.map(roundLine) : ["- none yet"]),
    "",
  ].join("\n")
}

const POLL_MS = 2000
/** Continuations in a row with no ratchet tool call before the driver stops asking for another turn. */
const MAX_IDLE_CONTINUES = 3
/** Idle ticks to wait for a sent wake to appear in the session before it is sent again. */
const RESEND_AFTER_IDLE_TICKS = 3

export class LoopDriver {
  private host: LoopHost | undefined
  private handle: TimerHandle | undefined
  private idleContinues = 0
  /** The wake sent by this instance and not yet seen in the session: it is not sent twice, until it is overdue. */
  private sentId: string | undefined
  /** Idle ticks since `sentId` was sent without the session holding it. */
  private idleTicksSinceSend = 0

  constructor(
    private readonly timers: Timers = realTimers,
    private readonly pollMs: number = POLL_MS,
  ) {}

  /** Start polling and deliver a wake that an earlier instance left behind. */
  start(host: LoopHost): void {
    this.stop()
    this.host = host
    this.handle = this.timers.set(() => this.tick(), this.pollMs)
    this.tick()
  }

  /** Idempotent: clears the timer. Call from `session_shutdown`. */
  stop(): void {
    if (this.handle !== undefined) this.timers.clear(this.handle)
    this.handle = undefined
    this.host = undefined
  }

  tick(): void {
    const host = this.host
    if (!host) return
    try {
      const wake = host.takeWake()
      if (wake === null) return
      // A message sent while the agent streams is only queued, and an abort clears the queue. Send only
      // when the session is idle; the wake stays saved until the session holds the message.
      if (host.isIdle && !host.isIdle()) return
      if (wake.id === this.sentId) {
        // Sent, not seen in the session, and the agent is idle again: the message was lost. Send it again after a few ticks.
        if (++this.idleTicksSinceSend < RESEND_AFTER_IDLE_TICKS) return
      }
      host.send(wake.message, wake.id)
      this.sentId = wake.id
      this.idleTicksSinceSend = 0
    } catch {
      // A stale context or a failed read: the wake stays in the state, and the next session_start sends it.
    }
  }

  /** `agent_before_settle`: continue only while the run may go on and the agent keeps using ratchet tools. */
  beforeSettle(): { continue: boolean; message?: string } | undefined {
    if (!shouldContinue(this.host?.state())) return undefined
    if (this.host?.needsApproval?.()) return undefined
    if (this.idleContinues >= MAX_IDLE_CONTINUES) return undefined
    this.idleContinues++
    return { continue: true, message: "Ratchet run is active and idle. Continue with the next round, or call ratchet_status." }
  }

  /** A ratchet tool ran, so the agent is making progress. */
  noteToolCall(): void {
    this.idleContinues = 0
  }
}
