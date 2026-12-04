import type { RunState } from "./state.ts"

const nyi = (): never => {
  throw new Error("not implemented")
}
export type Timers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
export type LoopHost = {
  /** Process a finished measurement, if any; returns the gate message to wake the session with. */
  takeWake(): string | null
  ackWake(): void
  send(message: string): void
  state(): RunState | undefined
}
export const shouldContinue = (_s: RunState | undefined): boolean => nyi()
export const pauseRun = (_s: RunState, _now: number): void => nyi()
export const resumeRun = (_s: RunState, _now: number): void => nyi()
export const compactionSummary = (_i: unknown): string => nyi()
export class LoopDriver {
  constructor(_timers: Timers, _pollMs?: number) {}
  start(_host: LoopHost): void {
    nyi()
  }
  stop(): void {
    nyi()
  }
  tick(): void {
    nyi()
  }
  beforeSettle(): { continue: boolean; message?: string } | undefined {
    return nyi()
  }
  noteToolCall(): void {
    nyi()
  }
}
