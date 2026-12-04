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

async function rpc(requests: Record<string, unknown>[], until: (m: Msg) => boolean): Promise<Msg[]> {
  const home = mkdtempSync(join(tmpdir(), "ratchet-rpc-"))
  const proc = Bun.spawn([pi as string, "--mode", "rpc", "--no-extensions", "--no-skills", "--no-session", "-e", extension], {
    cwd: home,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  })
  const seen: Msg[] = []
  try {
    for (const r of requests) proc.stdin.write(`${JSON.stringify(r)}\n`)
    proc.stdin.flush()
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    const deadline = Date.now() + 40_000
    while (Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value)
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
    proc.kill()
    rmSync(home, { recursive: true, force: true })
  }
}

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
