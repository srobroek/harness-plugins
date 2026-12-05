import { spawn } from "node:child_process"
import { constants } from "node:os"
import { Readable } from "node:stream"
import { killChild, type SupervisedRun, supervise } from "@srobroek/opencode-lib/subprocess"
import { childEnv } from "./env.ts"

export const MAX_STDOUT_BYTES = 16 * 1024 * 1024
export const MAX_STDERR_BYTES = 1024 * 1024

/** A finished run, or the run of a tool that wrote more than its cap and was ended. */
export type ExecRun =
  | SupervisedRun
  | { kind: "overflow"; stream: "stdout" | "stderr"; stdout: string; stderr: string }
  | { kind: "read-error"; stream: "stdout" | "stderr"; reason: string; stdout: string; stderr: string }

export type ExecOptions = {
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
  maxStdoutBytes?: number
  maxStderrBytes?: number
}

export type Exec = (argv: string[], options: ExecOptions) => Promise<ExecRun>

/** Forward at most `max` bytes; on the first byte past it, call `onOverflow` and end the stream. */
export function bounded<T>(source: T, max: number, onOverflow: () => void, onReadError: (reason: string) => void = () => {}): T | ReadableStream<Uint8Array> {
  if (!(source instanceof ReadableStream)) return source
  const reader = (source as ReadableStream<Uint8Array>).getReader()
  let total = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let failure: string | undefined
      const chunk = await reader.read().catch((error) => {
        failure = error instanceof Error ? error.message : String(error)
        return { done: true as const, value: undefined }
      })
      if (failure !== undefined) {
        onReadError(failure)
        return controller.close()
      }
      if (chunk.done) return controller.close()
      total += chunk.value.byteLength
      if (total > max) {
        onOverflow()
        void reader.cancel().catch(() => undefined)
        return controller.close()
      }
      controller.enqueue(chunk.value)
    },
    cancel: () => reader.cancel().catch(() => undefined),
  })
}

type PipedChild = {
  pid: number
  exited: Promise<number>
  readonly signalCode: NodeJS.Signals | null
  kill(signal?: number | NodeJS.Signals): void
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
}

/** Start `argv` in its own process group with piped output; rejects when it cannot start (a missing executable). */
async function spawnPiped(argv: string[], cwd: string): Promise<PipedChild> {
  const [file = "", ...args] = argv
  const child = spawn(file, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: childEnv(), detached: true })
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code, signal) => resolve(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0)))
  })
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve())
    child.once("error", reject)
  })
  return {
    pid: child.pid as number,
    exited,
    get signalCode() {
      return child.signalCode
    },
    kill: (signal) => child.kill(signal),
    stdout: Readable.toWeb(child.stdout as Readable) as unknown as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr as Readable) as unknown as ReadableStream<Uint8Array>,
  }
}

/**
 * Run one analyzer in its own process group with an allowlisted environment, so a timeout
 * ends the tool and its children only, and bound what it can make us hold in memory.
 */
export const spawnTool: Exec = async (argv, options) => {
  const { cwd, timeoutMs, signal } = options
  try {
    const child = await spawnPiped(argv, cwd)
    const state: { overflow: "stdout" | "stderr" | null; readError: { stream: "stdout" | "stderr"; reason: string } | null } = {
      overflow: null,
      readError: null,
    }
    const failed = (stream: "stdout" | "stderr") => (reason: string) => {
      state.readError ??= { stream, reason }
      killChild(child, true)
    }
    const over = (stream: "stdout" | "stderr") => () => {
      state.overflow ??= stream
      killChild(child, true)
    }
    const guarded = {
      pid: child.pid,
      exited: child.exited,
      get signalCode() {
        return child.signalCode
      },
      kill: (s?: number | NodeJS.Signals) => child.kill(s),
      stdout: bounded(child.stdout, options.maxStdoutBytes ?? MAX_STDOUT_BYTES, over("stdout"), failed("stdout")),
      stderr: bounded(child.stderr, options.maxStderrBytes ?? MAX_STDERR_BYTES, over("stderr"), failed("stderr")),
    }
    const run = await supervise(guarded, { timeoutMs, signal, group: true })
    if (state.overflow !== null) return { kind: "overflow", stream: state.overflow, stdout: "", stderr: "" }
    if (state.readError !== null) return { kind: "read-error", ...state.readError, stdout: "", stderr: "" }
    return run
  } catch (error) {
    return { kind: "exited", exitCode: 127, signalCode: null, stdout: "", stderr: String(error) }
  }
}
