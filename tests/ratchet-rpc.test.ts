/**
 * Smoke test of the built extension in a real `pi --mode rpc` process: no real config (a temporary agent
 * directory), no extensions or skills except the built one, no model calls. It proves that pi loads the
 * bundle and that its command runs in the extension host. A full run needs a model, so the tool path is
 * covered by `ratchet-e2e.test.ts` with stubbed hooks. The test skips when `pi` is not on PATH.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

setDefaultTimeout(60_000)

const extension = resolve(import.meta.dir, "..", "plugins", "ratchet", "pi", "extensions", "ratchet.js")
const pi = Bun.which("pi")

type Msg = { id?: string; type: string; command?: string; success?: boolean; data?: { commands?: { name: string }[] }; method?: string; message?: string }

/**
 * Read JSON lines from `reader` until `until` accepts one, the stream ends or `timeoutMs` passes. The deadline
 * interrupts a pending read, so a silent child cannot hold the caller; the read is then cancelled.
 */
export async function collect(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> }, timeoutMs: number, until: (m: Msg) => boolean): Promise<Msg[]> {
  const seen: Msg[] = []
  const decoder = new TextDecoder()
  let buffer = ""
  const deadline = Date.now() + timeoutMs
  try {
    for (;;) {
      const left = deadline - Date.now()
      if (left <= 0) break
      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = new Promise<"timeout">((done) => {
        timer = setTimeout(() => done("timeout"), left)
      })
      const next = await Promise.race([reader.read(), expired]).finally(() => clearTimeout(timer))
      if (next === "timeout" || next.done) break
      buffer += decoder.decode(next.value)
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue
        const m = JSON.parse(line) as Msg
        seen.push(m)
        if (until(m)) return seen
      }
    }
    return seen
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function rpc(requests: Record<string, unknown>[], until: (m: Msg) => boolean): Promise<Msg[]> {
  const home = mkdtempSync(join(tmpdir(), "ratchet-rpc-"))
  const proc = Bun.spawn([pi as string, "--mode", "rpc", "--no-extensions", "--no-skills", "--no-session", "-e", extension], {
    cwd: home,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  try {
    for (const r of requests) proc.stdin.write(`${JSON.stringify(r)}\n`)
    proc.stdin.flush()
    const seen = await collect(proc.stdout.getReader(), 40_000, until)
    if (!seen.some(until)) {
      // Bounded diagnostics: a timeout or early exit names what pi said on stderr.
      proc.kill()
      await proc.exited
      const err = (await new Response(proc.stderr).text()).slice(-2000)
      throw new Error(`pi rpc did not answer within 40s or ended early; stderr tail: ${err || "(empty)"}`)
    }
    return seen
  } finally {
    proc.kill()
    // The fixture goes only after the child is gone.
    await proc.exited
    rmSync(home, { recursive: true, force: true })
  }
}

describe("collect", () => {
  test("a silent stream is cut off by the deadline instead of hanging on the pending read", async () => {
    const silent = new ReadableStream<Uint8Array>({ start() {} })
    const started = Date.now()
    const seen = await collect(silent.getReader(), 100, () => false)
    expect(seen).toEqual([])
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe.skipIf(pi === null)("pi rpc smoke", () => {
  test("pi loads the built extension and lists the ratchet command", async () => {
    const seen = await rpc([{ id: "1", type: "get_commands" }], (m) => m.id === "1")
    const reply = seen.find((m) => m.id === "1")
    expect(reply?.success).toBe(true)
    expect(reply?.data?.commands?.map((c) => c.name)).toContain("ratchet")
  })
  test("/ratchet status runs in the extension host and reports that no run is active", async () => {
    const seen = await rpc([{ id: "2", type: "prompt", message: "/ratchet status" }], (m) => m.type === "extension_ui_request" && m.method === "notify")
    const note = seen.find((m) => m.type === "extension_ui_request" && m.method === "notify")
    expect(note?.message).toContain("No ratchet run is active")
  })
})
