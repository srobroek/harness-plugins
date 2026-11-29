import { expect, test } from "bun:test"
import { backoffDelayMs, POLL_MAX_MS, POLL_MS } from "./backoff.ts"
import * as embedded from "./bd-embedded-write-lock.ts"
import * as lease from "./lease-lock.ts"

test("backoffDelayMs is jittered within [ceiling/2, ceiling] and capped", () => {
  expect(backoffDelayMs(0, () => 0)).toBe(POLL_MS / 2)
  expect(backoffDelayMs(0, () => 0.999)).toBe(POLL_MS)
  expect(backoffDelayMs(50, () => 0)).toBe(POLL_MAX_MS / 2)
  expect(backoffDelayMs(50, () => 0.999)).toBe(POLL_MAX_MS)
})

test("both lock modules re-export the one implementation", () => {
  expect(lease.backoffDelayMs).toBe(backoffDelayMs)
  expect(embedded.backoffDelayMs).toBe(backoffDelayMs)
})
