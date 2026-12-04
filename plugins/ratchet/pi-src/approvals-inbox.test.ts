// These tests never touch the real Plannotator Inbox: the process runner is injected and answered by a fake.
import { describe, expect, test } from "bun:test"
import type { ApprovalAnswer, ApprovalChannel, ApprovalRequest } from "./approvals.ts"
import { type InboxResult, inboxChannel, relayChannel } from "./approvals-inbox.ts"

const KEY = "a".repeat(64)
const req: ApprovalRequest = { key: KEY, packet: { run: "r1" }, markdown: `# Ratchet setup: r1\n\nApproval key: \`${KEY}\`\n` }
const OFF = "The Plannotator Inbox is off on this computer. Ask them in the chat instead."

type Q = { key: string; q: string; state: string; answer?: string }
type Msg = { id: string; questions: Q[] }

/** A fake `plannotator`: records every call, answers `--version`, `send_message` and `read_thread`. */
function fake(opts: { version?: string; off?: boolean; spawnError?: boolean; reads: Msg[][] }) {
  const calls: { action: string; args: Record<string, unknown> }[] = []
  let reads = 0
  const json = (v: unknown): InboxResult => ({ code: 0, stdout: JSON.stringify(v), stderr: "" })
  const run = async (args: string[]): Promise<InboxResult> => {
    if (opts.spawnError) throw new Error("spawn plannotator ENOENT")
    if (args[0] === "--version") return { code: 0, stdout: `plannotator ${opts.version ?? "0.29.17"}\n`, stderr: "" }
    expect(args.slice(0, 2)).toEqual(["inbox", "call"])
    const action = args[2] as string
    const body = JSON.parse(args[3] as string) as Record<string, unknown>
    calls.push({ action, args: body })
    if (opts.off) return { code: 1, stdout: "", stderr: OFF }
    if (action === "send_message") return json({ message_id: "msg_1", thread_id: "t1", cursor: "c0" })
    if (action === "read_thread") {
      const messages = opts.reads[Math.min(reads++, opts.reads.length - 1)] ?? []
      return json({ thread: { messages }, cursor: `c${reads}` })
    }
    return { code: 2, stdout: "", stderr: "usage" }
  }
  return { run, calls }
}

const ours = (state: string, answer?: string): Msg => ({ id: "msg_1", questions: [{ key: "q-1", q: `Approve the setup? Approval key: ${KEY}`, state, answer }] })
const dialog = (answer: ApprovalAnswer = { kind: "approve" }): ApprovalChannel & { asked: number } => {
  const c = {
    name: "pi-dialog",
    asked: 0,
    async ask() {
      c.asked++
      return answer
    },
  }
  return c
}
const channel = (f: ReturnType<typeof fake>, fallback: ApprovalChannel, extra: object = {}) => {
  let t = 0
  return inboxChannel({ run: f.run, fallback, pollMs: 1, timeoutMs: 50, sleep: async () => {}, now: () => (t += 10), ...extra })
}

describe("sending the question", () => {
  test("the :::question holds the approval key and the three plain choices, with no Recommended line", async () => {
    const f = fake({ reads: [[ours("sent", "Approve")]] })
    await channel(f, dialog()).ask(req)
    const send = f.calls.find((c) => c.action === "send_message")
    const body = String(send?.args.body)
    expect(body).toContain("\n:::question\n")
    expect(body).toContain(KEY)
    for (const label of ["Approve", "Revise", "Abort"]) expect(body).toContain(`- [ ] ${label}`)
    expect(body).not.toContain("Recommended")
  })
  test("records the message id and thread", async () => {
    const f = fake({ reads: [[ours("sent", "Approve")]] })
    const seen: unknown[] = []
    await channel(f, dialog(), { record: (s: unknown) => seen.push(s) }).ask(req)
    expect(seen).toEqual([{ messageId: "msg_1", threadId: "t1", key: KEY }])
  })
  test("reads the thread in full format after the send cursor", async () => {
    const f = fake({ reads: [[ours("open")], [ours("sent", "Approve")]] })
    await channel(f, dialog()).ask(req)
    const reads = f.calls.filter((c) => c.action === "read_thread")
    expect(reads[0]?.args).toMatchObject({ thread_id: "t1", format: "full", after: "c0" })
    expect(reads.length).toBe(2)
  })
})

describe("reading the answer", () => {
  test("an answer to the keyed question approves", async () => {
    const f = fake({ reads: [[ours("open")], [ours("sent", "Approve")]] })
    expect(await channel(f, dialog({ kind: "abort" })).ask(req)).toEqual({ kind: "approve" })
  })
  test("Abort aborts", async () => {
    const f = fake({ reads: [[ours("sent", "Abort")]] })
    expect(await channel(f, dialog()).ask(req)).toEqual({ kind: "abort" })
  })
  test("Revise asks for changes", async () => {
    const f = fake({ reads: [[ours("sent", "Revise")]] })
    expect((await channel(f, dialog()).ask(req)).kind).toBe("revise")
  })
  test("another question's answer does not approve", async () => {
    const other: Msg = { id: "msg_2", questions: [{ key: "q-9", q: `Which queue? Approval key: ${"b".repeat(64)}`, state: "sent", answer: "Approve" }] }
    const f = fake({ reads: [[other, ours("open")]] })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("an answered question with our key text but another message id does not approve", async () => {
    const spoof: Msg = { id: "msg_7", questions: [{ key: "q-2", q: `Approval key: ${KEY}`, state: "sent", answer: "Approve" }] }
    const f = fake({ reads: [[spoof, ours("open")]] })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("our message id without the approval key in the question does not approve", async () => {
    const f = fake({ reads: [[{ id: "msg_1", questions: [{ key: "q-1", q: "Approve?", state: "sent", answer: "Approve" }] }]] })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test.each(["skipped", "picked", "open", "closed"])("state %s does not approve", async (state) => {
    const f = fake({ reads: [[ours(state, "Approve")]] })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test.each(["approve", "Approve it", "Other: yes, go", "Approve (Recommended)", "Skipped"])("free text %p is not an approval", async (answer) => {
    const f = fake({ reads: [[ours("sent", answer)]] })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("no answer before the timeout is not an approval and does not open the dialog", async () => {
    const f = fake({ reads: [[ours("open")]] })
    const d = dialog()
    const a = await channel(f, d).ask(req)
    expect(a.kind).toBe("revise")
    expect(d.asked).toBe(0)
  })
  test("a missing thread is no approval", async () => {
    const f = fake({ reads: [[]] })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
})

describe("channel unavailable falls back to the pi dialog", () => {
  test("Inbox off", async () => {
    const f = fake({ off: true, reads: [] })
    const d = dialog({ kind: "abort" })
    expect(await channel(f, d).ask(req)).toEqual({ kind: "abort" })
    expect(d.asked).toBe(1)
  })
  test("missing binary", async () => {
    const d = dialog()
    expect(await channel(fake({ spawnError: true, reads: [] }), d).ask(req)).toEqual({ kind: "approve" })
    expect(d.asked).toBe(1)
  })
  test("unsupported version falls back without sending anything", async () => {
    for (const version of ["0.28.9", "0.30.0", "1.0.0", "garbage"]) {
      const f = fake({ version, reads: [] })
      const d = dialog()
      await channel(f, d).ask(req)
      expect(d.asked).toBe(1)
      expect(f.calls).toEqual([])
    }
  })
  test("a newer patch release is accepted", async () => {
    const f = fake({ version: "0.29.20", reads: [[ours("sent", "Approve")]] })
    const d = dialog({ kind: "abort" })
    expect(await channel(f, d).ask(req)).toEqual({ kind: "approve" })
    expect(d.asked).toBe(0)
  })
  test("an unreadable send result falls back", async () => {
    const run = async (args: string[]): Promise<InboxResult> => (args[0] === "--version" ? { code: 0, stdout: "plannotator 0.29.17", stderr: "" } : { code: 0, stdout: "not json", stderr: "" })
    const d = dialog()
    await inboxChannel({ run, fallback: d, pollMs: 1, timeoutMs: 20, sleep: async () => {} }).ask(req)
    expect(d.asked).toBe(1)
  })
})

describe("relay mode", () => {
  test("marks the packet as resting on the agent and returns the relayed answer", async () => {
    let seen = ""
    const c = relayChannel(async (r) => {
      seen = r.markdown
      return { kind: "approve" }
    })
    expect(await c.ask(req)).toEqual({ kind: "approve" })
    expect(c.name).toBe("agent-relay")
    expect(seen).toContain(KEY)
    expect(seen.toLowerCase()).toContain("rests on the agent")
  })
})
