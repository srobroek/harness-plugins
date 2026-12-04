/** The verdict of a target delta: up or down only beyond rounding, so 0.3 against 0.1 + 0.2 is flat. */
import { exceeds } from "./tolerance.ts"

export type Verdict = "up" | "down" | "flat"

/**
 * With an interval, the verdict is up when the whole interval is above zero and down when it is below.
 * Without one, the point delta is compared with the minimum effect. `scale` is the magnitude of the
 * measurements the delta came from.
 */
export function targetVerdict(ci: { lower: number; upper: number } | null, mean: number, minEffect: number, scale: number): Verdict {
  if (ci) return exceeds(ci.lower, 0, scale) ? "up" : exceeds(-ci.upper, 0, scale) ? "down" : "flat"
  return exceeds(mean, minEffect, scale) ? "up" : exceeds(-mean, minEffect, scale) ? "down" : "flat"
}
