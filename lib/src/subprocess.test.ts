import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { processAlive, type SupervisedChild, signalName, supervise } from "./subprocess.ts"

// Real child processes and process groups; 30 s leaves headroom for a loaded machine (AGENTS.md, Testing).
setDefaultTimeout(30_000)

const never = new Promise<number>(() => {})

function stream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

function fake(overrides: Partial<SupervisedChild> = {}): SupervisedChild & { kills: unknown[] } {
  const kills: unknown[] = []
  return { pid: 999_999, exited: never, kill: (signal) => kills.push(signal), kills, ...overrides }
}

/**
 * Shell for a descendant that holds the pipes it inherited until `<dir>/stop` exists (or about
 * 60 s pass), runs `last`, closes its stdout and stderr, then writes `<dir>/done` and exits by
 * itself: the test ends it without a pid, and `done` proves the pipes are already closed.
 */
function holdUntilStop(dir: string, last = ""): string {
  return `{ i=0; while [ ! -e "${join(dir, "stop")}" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done; ${last}exec >&- 2>&-; : > "${join(dir, "done")}"; } &`
}

/** Let a {@link holdUntilStop} descendant go and wait up to 10 s for it to finish; whether it did. Never throws. */
async function letGo(dir: string): Promise<boolean> {
  try {
    writeFileSync(join(dir, "stop"), "")
  } catch {
    return false
  }
  for (let i = 0; i < 200 && !existsSync(join(dir, "done")); i++) await Bun.sleep(50)
  return existsSync(join(dir, "done"))
}

function busyWait(done: () => boolean, capMs: number): void {
  const until = Date.now() + capMs
  while (!done() && Date.now() < until) {
    // A stalled event loop: no timer or I/O callback runs here.
  }
}

describe("supervise", () => {
  test("reports the exit status and both pipes", async () => {
    const child = Bun.spawn(["/bin/sh", "-c", "echo out; echo err >&2; exit 3"], { stdout: "pipe", stderr: "pipe" })
    expect(await supervise(child, { timeoutMs: 10_000 })).toEqual({
      kind: "exited",
      exitCode: 3,
      signalCode: null,
      stdout: "out\n",
      stderr: "err\n",
    })
  })

  test("a child that vanished without an exit event is lost, not awaited forever", async () => {
    const child = fake({ stdout: stream("partial") })
    const started = Date.now()
    const run = await supervise(child, { alive: () => false, pollMs: 5, graceMs: 20 })
    expect(run).toEqual({ kind: "lost", stdout: "partial", stderr: "" })
    expect(Date.now() - started).toBeLessThan(1_000)
    // The pid may already belong to another process.
    expect(child.kills).toEqual([])
  })

  test("an event loop stalled past the grace does not call a child lost whose exit is queued", async () => {
    // A loaded machine can deschedule this process for longer than the grace. The child's
    // exit is then already queued when the next poll runs; one late poll must not end it.
    let exit: (code: number) => void = () => {}
    const exited = new Promise<number>((resolve) => {
      exit = resolve
    })
    let polls = 0
    const alive = () => {
      polls++
      if (polls === 2) {
        const until = Date.now() + 60
        while (Date.now() < until) {
          // The stall: no timer or I/O callback runs here.
        }
        exit(0)
      }
      return false
    }
    const run = await supervise(fake({ exited }), { alive, pollMs: 5, graceMs: 20 })
    expect(run.kind).toBe("exited")
  })

  test("a real child whose exit event never arrives resolves once Bun has reaped it", async () => {
    const real = Bun.spawn(["/bin/sh", "-c", "echo hi"], { stdout: "pipe", stderr: "pipe" })
    await real.exited
    const child: SupervisedChild = { pid: real.pid, exited: never, stdout: real.stdout, kill: (s) => real.kill(s) }
    expect(processAlive(real.pid)).toBe(false)
    expect(await supervise(child, { pollMs: 5, graceMs: 20 })).toEqual({ kind: "lost", stdout: "hi\n", stderr: "" })
  })

  test("the deadline resolves even when the killed child's exit is never reported", async () => {
    const child = fake()
    const run = await supervise(child, { timeoutMs: 10, graceMs: 10, alive: () => true })
    expect(run.kind).toBe("timeout")
    expect(child.kills).toEqual(["SIGKILL"])
  })

  test("an abort kills the whole process group, descendants included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supervise-"))
    const pidFile = join(dir, "pid")
    try {
      const child = Bun.spawn(["/bin/sh", "-c", `sleep 30 & echo $! > "${pidFile}"; wait`], {
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      })
      const controller = new AbortController()
      const running = supervise(child, { signal: controller.signal, group: true })
      // Abort only once the descendant exists, however slow the machine is.
      while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() === "") await Bun.sleep(10)
      const descendant = Number(readFileSync(pidFile, "utf8").trim())
      expect(processAlive(descendant)).toBe(true)
      controller.abort()
      expect((await running).kind).toBe("aborted")
      // The killed descendant may linger as a zombie for a moment before init reaps it.
      for (let i = 0; i < 100 && processAlive(descendant); i++) await Bun.sleep(20)
      expect(processAlive(descendant)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a descendant holding the pipes past the deadline cannot hold the call open", async () => {
    const child = Bun.spawn(["/bin/sh", "-c", "sleep 30 &"], { stdout: "pipe", stderr: "pipe", detached: true })
    const run = await supervise(child, { timeoutMs: 100, graceMs: 50, group: true })
    expect(run.kind).toBe("timeout")
  })

  test("with no deadline, an exited child whose pipe stays open settles as incomplete", async () => {
    const open = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"))
      },
    })
    const child = fake({ exited: Promise.resolve(0), stdout: open })
    const started = Date.now()
    const run = await supervise(child, { drainMs: 20, pollMs: 5, alive: () => true })
    expect(run).toEqual({ kind: "incomplete", exitCode: 0, signalCode: null, stdout: "partial", stderr: "" })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(child.kills).toEqual([])
  })

  test("the drain runs on its own timer: a poll interval longer than the drain does not stretch it", async () => {
    const open = new ReadableStream<Uint8Array>({ start() {} })
    const child = fake({ exited: Promise.resolve(0), stdout: open })
    const started = Date.now()
    const run = await supervise(child, { drainMs: 200, pollMs: 60_000, alive: () => true })
    const elapsed = Date.now() - started
    expect(run.kind).toBe("incomplete")
    // Timers may fire a millisecond early; 2 s over the drain is headroom for a loaded machine.
    expect(elapsed).toBeGreaterThanOrEqual(195)
    expect(elapsed).toBeLessThan(2_200)
  })

  test("an event loop stalled past the drain does not cut off output whose EOF is queued behind it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supervise-"))
    try {
      const child = Bun.spawn(["/bin/sh", "-c", `echo x; ${holdUntilStop(dir)}`], { stdout: "pipe", stderr: "pipe" })
      await child.exited
      const running = supervise(child, { drainMs: 50 })
      // Microtasks only, so the drain timer is armed but cannot fire yet.
      for (let i = 0; i < 5; i++) await Promise.resolve()
      const armed = Date.now()
      busyWait(() => Date.now() - armed > 100, 1_000)
      // Still stalled: the descendant closes the pipes, then writes `done`, so their EOF is queued
      // behind the expired drain timer once `done` exists.
      writeFileSync(join(dir, "stop"), "")
      busyWait(() => existsSync(join(dir, "done")), 20_000)
      expect(existsSync(join(dir, "done"))).toBe(true)
      expect(await running).toEqual({ kind: "exited", exitCode: 0, signalCode: null, stdout: "x\n", stderr: "" })
    } finally {
      await letGo(dir)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("with no deadline, a descendant holding the pipes leaves the run incomplete and running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supervise-"))
    try {
      const child = Bun.spawn(["/bin/sh", "-c", `echo before; ${holdUntilStop(dir)}`], {
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      })
      const started = Date.now()
      const run = await supervise(child, { drainMs: 200, group: true })
      expect(run).toEqual({ kind: "incomplete", exitCode: 0, signalCode: null, stdout: "before\n", stderr: "" })
      // The exit is at most one loaded poll late; the drain then bounds the wait.
      expect(Date.now() - started).toBeLessThan(5_000)
      // The drain kills nothing: the descendant is still waiting, and finishes once let go.
      expect(existsSync(join(dir, "done"))).toBe(false)
      expect(await letGo(dir)).toBe(true)
    } finally {
      await letGo(dir)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a run with a deadline waits past the drain for its pipes and keeps the whole output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supervise-"))
    try {
      const child = Bun.spawn(["/bin/sh", "-c", `echo early; ${holdUntilStop(dir, "echo late; ")}`], {
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      })
      // The pipes close well after the drain and well before the deadline.
      const release = setTimeout(() => writeFileSync(join(dir, "stop"), ""), 600)
      const run = await supervise(child, { timeoutMs: 20_000, drainMs: 100, group: true })
      clearTimeout(release)
      expect(run).toEqual({ kind: "exited", exitCode: 0, signalCode: null, stdout: "early\nlate\n", stderr: "" })
    } finally {
      await letGo(dir)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a descendant that closes the pipes within the drain leaves the output complete", async () => {
    const child = Bun.spawn(["/bin/sh", "-c", "(sleep 0.2; echo late) &"], { stdout: "pipe", stderr: "pipe" })
    expect(await supervise(child, { drainMs: 10_000 })).toEqual({
      kind: "exited",
      exitCode: 0,
      signalCode: null,
      stdout: "late\n",
      stderr: "",
    })
  })

  test("an already-aborted signal ends the child at once", async () => {
    const controller = new AbortController()
    controller.abort()
    const child = fake()
    expect((await supervise(child, { signal: controller.signal, graceMs: 0, alive: () => true })).kind).toBe(
      "aborted",
    )
    expect(child.kills).toEqual(["SIGKILL"])
  })
})

describe("signalName", () => {
  test("keeps names, maps numbers to names and passes null through", () => {
    expect(signalName("SIGTERM")).toBe("SIGTERM")
    expect(signalName(9)).toBe("SIGKILL")
    expect(signalName(null)).toBeNull()
    expect(signalName(undefined)).toBeNull()
  })
})
