/** First poll delay for the cross-process lock waiters. */
export const POLL_MS = 20

/** Ceiling on the poll delay. */
export const POLL_MAX_MS = 400

/**
 * Delay before poll `attempt` (0-based): exponential from {@link POLL_MS}, capped at
 * {@link POLL_MAX_MS}, with jitter in [delay/2, delay] so contenders that started together drift
 * apart. `random` is injectable for tests and returns a value in [0, 1).
 */
export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(POLL_MAX_MS, POLL_MS * 2 ** Math.min(attempt, 16))
  return Math.max(1, Math.round(ceiling / 2 + (ceiling / 2) * random()))
}
