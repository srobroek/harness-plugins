/**
 * Stop rules (spec: Stop rules): plateau, max_rounds, max_wall (paused time excluded) and max_usd.
 * Pure: the caller passes the counters and the clock reading.
 */

import { fromNanoUsd, toNanoUsd } from "./spend.ts"
import { reaches } from "./tolerance.ts"

export type StopConfig = {
  /** N reverts in a row (`ratchet`) or N rounds in a row without a new member (`frontier`). */
  plateau: number
  maxRounds: number
  maxWallMs: number
  maxUsd: number | null
}

export const DEFAULT_STOP: StopConfig = { plateau: 3, maxRounds: 20, maxWallMs: 8 * 3_600_000, maxUsd: null }

export type StopRule = "plateau" | "max_rounds" | "max_wall" | "max_usd" | "unpriced_model"

export type StopState = {
  mode: "ratchet" | "frontier"
  /** Reverts in a row. Used in `ratchet` mode. */
  revertsInRow: number
  /** Rounds in a row without a new frontier member. Used in `frontier` mode. */
  roundsWithoutNewMember: number
  roundsAttempted: number
  /** Active elapsed run time, see `activeElapsedMs`. */
  elapsedMs: number
  spentUsd: number
  /** Models seen in rows that no price covers. */
  unpricedModels: readonly string[]
}

export type StopFired = { rule: StopRule; detail: string }

export type StopResult = {
  stop: boolean
  fired: StopFired[]
  /** Spend above the limit when `max_usd` fired, else 0. The report states it. */
  overshootUsd: number
}


/**
 * Evaluate the rules. Before a new round starts, `roundsAttempted` is the rounds already run. During
 * a round (`roundActive`) it includes the active one, which `max_rounds` lets finish. Call it after
 * each gate and before each execution launches. A rule fires when
 * its counter reaches the limit. `unpriced_model` fires only when `maxUsd` is set: spend then cannot
 * be limited, so the run stops.
 */
export function evaluateStop(
  state: StopState,
  config: StopConfig,
  options: { roundActive?: boolean } = {},
): StopResult {
  const fired: StopFired[] = []
  const streak = state.mode === "frontier" ? state.roundsWithoutNewMember : state.revertsInRow
  if (streak >= config.plateau)
    fired.push({
      rule: "plateau",
      detail:
        state.mode === "frontier"
          ? `${streak} rounds in a row without a new frontier member`
          : `${streak} reverts in a row`,
    })
  // With a round active, `roundsAttempted` includes it: round N may finish, round N + 1 may not start.
  const attemptedBefore = options.roundActive ? state.roundsAttempted - 1 : state.roundsAttempted
  if (attemptedBefore >= config.maxRounds)
    fired.push({ rule: "max_rounds", detail: `${state.roundsAttempted} of ${config.maxRounds} rounds attempted` })
  if (reaches(state.elapsedMs, config.maxWallMs))
    fired.push({ rule: "max_wall", detail: `${formatDuration(state.elapsedMs)} of ${formatDuration(config.maxWallMs)} used` })
  let overshootUsd = 0
  if (config.maxUsd !== null) {
    const spentNano = toNanoUsd(state.spentUsd)
    const limitNano = toNanoUsd(config.maxUsd)
    if (reaches(spentNano, limitNano)) {
      overshootUsd = fromNanoUsd(spentNano - limitNano)
      fired.push({ rule: "max_usd", detail: `spent ${state.spentUsd.toFixed(4)} of ${config.maxUsd} USD` })
    }
    if (state.unpricedModels.length > 0)
      fired.push({ rule: "unpriced_model", detail: `no price for ${[...state.unpricedModels].sort().join(", ")}` })
  }
  return { stop: fired.length > 0, fired, overshootUsd }
}

export type ActiveClock = {
  startedAtMs: number
  nowMs: number
  /** Total of the finished pauses. */
  pausedMs: number
  /** Start of the pause that is still running, or null. */
  pausedSinceMs: number | null
}

/** Elapsed run time without pauses, including the pause that is still running. Never negative. */
export function activeElapsedMs(clock: ActiveClock): number {
  const running = clock.pausedSinceMs === null ? 0 : Math.max(0, clock.nowMs - clock.pausedSinceMs)
  return Math.max(0, clock.nowMs - clock.startedAtMs - clock.pausedMs - running)
}

/** Parse `"8h"`, `"90m"`, `"30s"` or `"1h30m"` into milliseconds; undefined when it does not parse. */
export function parseDuration(text: string): number | undefined {
  const t = text.trim().toLowerCase()
  if (!/^(\d+(?:\.\d+)?[hms])+$/.test(t)) return undefined
  const unit = { h: 3_600_000, m: 60_000, s: 1000 } as const
  let total = 0
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)([hms])/g)) total += Number(m[1]) * unit[m[2] as keyof typeof unit]
  return total
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return [h > 0 ? `${h}h` : "", m > 0 ? `${m}m` : "", r > 0 || s === 0 ? `${r}s` : ""].join("")
}
