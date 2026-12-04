// These tests never touch the real Plannotator Inbox: the process runner is injected and answered by a fake
// whose reply shapes follow Plannotator 0.29.17 (send_message: questions[] with key and prompt; read_thread
// with format "full": thread.messages[].questions[] with key, prompt, state and answer { selected: [...] }).
import { describe, expect, test } from "bun:test"
import type { ApprovalAnswer, ApprovalChannel, ApprovalRequest } from "./approvals.ts"
import { execInbox, type InboxResult, inboxChannel, liveInboxForbidden, questionPrompt, relayChannel, versionSupported } from "./approvals-inbox.ts"

const KEY = "a".repeat(64)
const req: ApprovalRequest = { key: KEY, packet: { run: "r1" }, markdown: `# Ratchet setup: r1\n\nApproval key: \`${KEY}\`\n` }
const OFF = "The Plannotator Inbox is off on this computer. Ask them in the chat instead."

type Answer = { selected: string[]; other?: string; text?: string } | null
type Q = { key: string; kind: string; prompt: string; state: string; answer: Answer; message_id: string }
type Msg = { id: string; questions: Q[] }

/** What a person's reply to our question looks like in a full read. `prompt` defaults to the question we sent. */
type Reader = (ctx: { messageId: string; questionKey: string; prompt: string }) => Msg[] | "fail"

type Fake = {
  run: (args: string[], signal?: AbortSignal) => Promise<InboxResult>
  calls: { action: string; args: Record<string, unknown> }[]
  signals: (AbortSignal | undefined)[]
  sent: { id: string; prompt: string; key: string }[]
}

/** A fake `plannotator`: records every call, answers `--version`, `send_message` and `read_thread`. */
function fake(opts: { version?: string; off?: boolean; spawnError?: boolean; replayed?: boolean; noQuestions?: boolean; read: Reader | Reader[] }): Fake {
  const f: Fake = { run: async () => ({ code: 0, stdout: "", stderr: "" }), calls: [], signals: [], sent: [] }
  let reads = 0
  const json = (v: unknown): InboxResult => ({ code: 0, stdout: JSON.stringify(v), stderr: "" })
  f.run = async (args, signal) => {
    f.signals.push(signal)
    if (opts.spawnError) throw new Error("spawn plannotator ENOENT")
    if (args[0] === "--version") return { code: 0, stdout: `plannotator ${opts.version ?? "0.29.17"}\n`, stderr: "" }
    expect(args.slice(0, 2)).toEqual(["inbox", "call"])
    const action = args[2] as string
    const body = JSON.parse(args[3] as string) as Record<string, unknown>
    f.calls.push({ action, args: body })
    if (opts.off) return { code: 1, stdout: "", stderr: OFF }
    if (action === "send_message") {
      const text = String(body.body)
      const prompt = /:::question\n(.*)\n/.exec(text)?.[1] ?? ""
      const id = `msg_${f.sent.length + 1}`
      const key = `q-${f.sent.length + 1}`
      f.sent.push({ id, prompt, key })
      return json({ message_id: id, thread_id: "t1", new_thread: true, replayed: opts.replayed ?? false, cursor: "c0", questions: opts.noQuestions ? [] : [{ key, kind: "choice", prompt }] })
    }
    if (action === "read_thread") {
      const readers = Array.isArray(opts.read) ? opts.read : [opts.read]
      const reader = readers[Math.min(reads++, readers.length - 1)] as Reader
      const last = f.sent[f.sent.length - 1] as { id: string; prompt: string; key: string }
      const messages = reader({ messageId: last.id, questionKey: last.key, prompt: last.prompt })
      if (messages === "fail") return { code: 1, stdout: "", stderr: "inbox unavailable" }
      return json({ thread: { messages }, cursor: `c${reads}` })
    }
    return { code: 2, stdout: "", stderr: "usage" }
  }
  return f
}

/** Our question as the full read returns it, in the given state and with the given answer. */
const ours =
  (state: string, answer: Answer = null, over: Partial<Q> = {}): Reader =>
  ({ messageId, questionKey, prompt }) => [{ id: messageId, questions: [{ key: questionKey, kind: "choice", prompt, state, answer, message_id: messageId, ...over }] }]

const picked = (label: string): Answer => ({ selected: [label] })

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
const channel = (f: Fake, fallback: ApprovalChannel, extra: Record<string, unknown> = {}) => {
  let t = 0
  return inboxChannel({ run: f.run, fallback, pollMs: 1, timeoutMs: 50, sleep: async () => {}, now: () => (t += 10), ...extra })
}

describe("sending the question", () => {
  test("the :::question holds the approval key, a nonce and the three plain choices, with no Recommended line", async () => {
    const f = fake({ read: ours("sent", picked("Approve")) })
    await channel(f, dialog(), { nonce: () => "n-1" }).ask(req)
    const send = f.calls.find((c) => c.action === "send_message")
    const body = String(send?.args.body)
    expect(body).toContain("\n:::question\n")
    expect(body).toContain(`Approval key: ${KEY} Attempt: n-1`)
    for (const label of ["Approve", "Revise", "Abort"]) expect(body).toContain(`- [ ] ${label}`)
    expect(body).not.toContain("Recommended")
    expect(questionPrompt(req, "n-1")).toBe(f.sent[0]?.prompt as string)
  })
  test("records the message id and thread", async () => {
    const f = fake({ read: ours("sent", picked("Approve")) })
    const seen: unknown[] = []
    await channel(f, dialog(), { record: (s: unknown) => seen.push(s) }).ask(req)
    expect(seen).toEqual([{ messageId: "msg_1", threadId: "t1", key: KEY }])
  })
  test("reads the whole thread in full format until the answer arrives", async () => {
    const f = fake({ read: [ours("open"), ours("sent", picked("Approve"))] })
    await channel(f, dialog()).ask(req)
    const reads = f.calls.filter((c) => c.action === "read_thread")
    expect(reads[0]?.args).toEqual({ thread_id: "t1", format: "full" })
    expect(reads.length).toBe(2)
  })
})

describe("a fresh attempt every time", () => {
  test("each approval attempt sends its own nonce, idempotency key and question", async () => {
    const f = fake({ read: ours("sent", picked("Approve")) })
    const c = channel(f, dialog())
    await c.ask(req)
    await c.ask(req)
    const sends = f.calls.filter((x) => x.action === "send_message")
    expect(sends).toHaveLength(2)
    expect(sends[0]?.args.idempotency_key).not.toBe(sends[1]?.args.idempotency_key)
    expect(f.sent[0]?.prompt).not.toBe(f.sent[1]?.prompt)
  })
  test("an old attempt's approved question is not read as the new attempt's answer", async () => {
    // The Inbox still holds the first attempt's answered question; the second attempt's question is open.
    const oldAnswer: Reader = ({ messageId, questionKey, prompt }) => [
      { id: "msg_1", questions: [{ key: "q-1", kind: "choice", prompt: prompt.replace(/Attempt: .*/, "Attempt: old"), state: "sent", answer: picked("Approve"), message_id: "msg_1" }] },
      { id: messageId, questions: [{ key: questionKey, kind: "choice", prompt, state: "open", answer: null, message_id: messageId }] },
    ]
    const f = fake({ read: oldAnswer })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("a send that the Inbox replayed from an earlier message falls back instead of reading it", async () => {
    const d = dialog({ kind: "abort" })
    const f = fake({ replayed: true, read: ours("sent", picked("Approve")) })
    expect((await channel(f, d).ask(req)).kind).toBe("abort")
    expect(d.asked).toBe(1)
    expect(f.calls.some((c) => c.action === "read_thread")).toBe(false)
  })
})

describe("reading the answer", () => {
  test("an answer to the keyed question approves, and says it came from the inbox", async () => {
    const f = fake({ read: [ours("open"), ours("sent", picked("Approve"))] })
    expect(await channel(f, dialog({ kind: "abort" })).ask(req)).toEqual({ kind: "approve", channel: "inbox" })
  })
  test("Abort aborts", async () => {
    const f = fake({ read: ours("sent", picked("Abort")) })
    expect(await channel(f, dialog()).ask(req)).toEqual({ kind: "abort", channel: "inbox" })
  })
  test("Revise asks for changes", async () => {
    const f = fake({ read: ours("sent", picked("Revise")) })
    expect((await channel(f, dialog()).ask(req)).kind).toBe("revise")
  })
  test.each([
    ["two labels", { selected: ["Approve", "Abort"] }],
    ["no label", { selected: [] }],
    ["free text beside the label", { selected: ["Approve"], other: "only if cheap" }],
    ["a text answer", { selected: [], text: "Approve" }],
    ["a label that is not offered", { selected: ["Approve (Recommended)"] }],
    ["a lower-case label", { selected: ["approve"] }],
    ["no answer object", null],
    ["a plain string answer", "Approve" as unknown as Answer],
  ])("%s is not an approval", async (_name, answer) => {
    const f = fake({ read: ours("sent", answer as Answer) })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test.each(["skipped", "picked", "open", "closed", "superseded", "answered_in_reply"])("state %s does not approve", async (state) => {
    const f = fake({ read: ours(state, picked("Approve")) })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("a question with our key text but another message id does not approve", async () => {
    const spoof: Reader = ({ questionKey, prompt }) => [{ id: "msg_7", questions: [{ key: questionKey, kind: "choice", prompt, state: "sent", answer: picked("Approve"), message_id: "msg_7" }] }]
    const f = fake({ read: [spoof, ours("open")] })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("our message with another question key does not approve", async () => {
    const f = fake({ read: ours("sent", picked("Approve"), { key: "q-other" }) })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("our key and message with a different prompt does not approve", async () => {
    const f = fake({ read: ours("sent", picked("Approve"), { prompt: `Approve? Approval key: ${KEY}` }) })
    expect((await channel(f, dialog()).ask(req)).kind).not.toBe("approve")
  })
  test("the old record shape (question.q, a string answer) is not understood as an approval", async () => {
    const legacy: Reader = ({ messageId, prompt }) => [{ id: messageId, questions: [{ key: "q-1", q: prompt, state: "sent", answer: "Approve" } as never] }]
    const d = dialog({ kind: "abort" })
    expect((await channel(fake({ read: legacy }), d).ask(req)).kind).not.toBe("approve")
  })
  test("no answer before the timeout is not an approval and does not open the dialog", async () => {
    const f = fake({ read: ours("open") })
    const d = dialog()
    const a = await channel(f, d).ask(req)
    expect(a.kind).toBe("revise")
    expect(d.asked).toBe(0)
  })
})

describe("deadline and cancellation", () => {
  test("an answer that is read after the deadline is not accepted", async () => {
    let t = 0
    const f = fake({ read: ours("sent", picked("Approve")) })
    // The clock jumps past the deadline while the read is in flight.
    const slow = {
      ...f,
      run: async (a: string[], s?: AbortSignal) => {
        t += a[2] === "read_thread" ? 1000 : 1
        return f.run(a, s)
      },
    }
    const c = inboxChannel({ run: slow.run, fallback: dialog(), pollMs: 1, timeoutMs: 500, sleep: async () => {}, now: () => t })
    const a = await c.ask(req)
    expect(a.kind).toBe("revise")
    expect((a as { feedback: string }).feedback).toContain("in time")
  })
  test("aborting while the question waits stops the polling and passes the signal to the process", async () => {
    const ctl = new AbortController()
    const f = fake({ read: ours("open") })
    let polls = 0
    const c = inboxChannel({
      run: f.run,
      fallback: dialog(),
      pollMs: 1,
      timeoutMs: 1_000_000,
      now: () => 0,
      sleep: async () => {
        if (++polls === 2) ctl.abort()
      },
    })
    const a = await c.ask(req, ctl.signal)
    expect(a.kind).toBe("revise")
    expect((a as { feedback: string }).feedback).toContain("cancelled")
    expect(polls).toBe(2)
    // Every process call carries a signal that follows the caller's: the reads add the deadline to it.
    expect(f.signals.every((s) => s !== undefined)).toBe(true)
    expect(f.signals[f.signals.length - 1]?.aborted).toBe(true)
  })
  test("a dialog fallback that answers after the cancel is not accepted", async () => {
    const ctl = new AbortController()
    const f = fake({ read: () => "fail" })
    const late: ApprovalChannel = {
      name: "pi-dialog",
      async ask() {
        ctl.abort()
        return { kind: "approve" }
      },
    }
    const a = await channel(f, late, { timeoutMs: 10_000 }).ask(req, ctl.signal)
    expect(a.kind).toBe("revise")
    expect((a as { feedback: string }).feedback).toContain("cancelled")
  })
  test("a read that never returns is cut off at the deadline, and the sleep is bounded by the time left", async () => {
    const f = fake({ read: ours("open") })
    const hang = async (args: string[], signal?: AbortSignal): Promise<InboxResult> => {
      if (args[2] !== "read_thread") return f.run(args, signal)
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
    }
    const started = Date.now()
    const a = await inboxChannel({ run: hang, fallback: dialog(), pollMs: 60_000, timeoutMs: 80 }).ask(req)
    expect((a as { feedback: string }).feedback).toContain("in time")
    expect(Date.now() - started).toBeLessThan(5_000)
    const sleeps: number[] = []
    let t = 0
    const sleep = async (ms: number) => {
      sleeps.push(ms)
      t += 60
    }
    await inboxChannel({ run: fake({ read: ours("open") }).run, fallback: dialog(), pollMs: 60_000, timeoutMs: 100, now: () => t, sleep }).ask(req)
    expect(sleeps.every((ms) => ms <= 100)).toBe(true)
    expect(sleeps.length).toBeGreaterThan(0)
  })
  test("a request that is already cancelled sends nothing", async () => {
    const ctl = new AbortController()
    ctl.abort()
    const f = fake({ read: ours("open") })
    const a = await channel(f, dialog()).ask(req, ctl.signal)
    expect((a as { feedback: string }).feedback).toContain("cancelled")
    expect(f.calls).toEqual([])
  })
})

describe("archiving the thread after the person answered", () => {
  const sentThenArchived = (over: Partial<Q> & Record<string, unknown> = {}) => ours("closed", picked("Approve"), { revision: 2, sent_revision: 2, sent_reply_id: "msg_reply", set_aside_at: null, ...over } as never)
  test("a sent Approve followed by an archive is still the approval", async () => {
    const d = dialog({ kind: "abort" })
    expect(await channel(fake({ read: sentThenArchived() }), d).ask(req)).toEqual({ kind: "approve", channel: "inbox" })
    expect(d.asked).toBe(0)
  })
  test("a sent Abort followed by an archive is still the abort", async () => {
    const f = fake({ read: ours("closed", picked("Abort"), { revision: 1, sent_revision: 1, sent_reply_id: "r", set_aside_at: null } as never) })
    expect(await channel(f, dialog()).ask(req)).toEqual({ kind: "abort", channel: "inbox" })
  })
  test("an unsent draft followed by an archive is not an approval", async () => {
    for (const over of [{ sent_revision: 1, sent_reply_id: null }, { sent_revision: 0, sent_reply_id: null }, { sent_revision: null, sent_reply_id: undefined }]) {
      const a = await channel(fake({ read: sentThenArchived({ revision: 2, ...over } as never) }), dialog()).ask(req)
      expect(a.kind).toBe("revise")
    }
  })
  test("a stale sent revision, an empty reply id or a set-aside question is not an approval", async () => {
    for (const over of [{ sent_revision: 1 }, { sent_reply_id: "" }, { set_aside_at: "2026-12-04T10:00:00Z" }]) {
      expect((await channel(fake({ read: sentThenArchived(over as never) }), dialog()).ask(req)).kind).toBe("revise")
    }
  })
  test("the message id, key and prompt checks still apply to an archived answer", async () => {
    expect((await channel(fake({ read: sentThenArchived({ key: "q-other" }) }), dialog({ kind: "abort" })).ask(req)).kind).not.toBe("approve")
    expect((await channel(fake({ read: sentThenArchived({ prompt: `Approve? Approval key: ${KEY}` }) }), dialog({ kind: "abort" })).ask(req)).kind).not.toBe("approve")
  })
})

describe("open versus unavailable", () => {
  test("a read that fails once and then works still reaches the answer", async () => {
    const f = fake({ read: [() => "fail", ours("sent", picked("Approve"))] })
    const d = dialog({ kind: "abort" })
    expect(await channel(f, d).ask(req)).toEqual({ kind: "approve", channel: "inbox" })
    expect(d.asked).toBe(0)
  })
  test("reads that keep failing after the send fall back to the pi dialog, marked as that channel", async () => {
    const f = fake({ read: () => "fail" })
    const d = dialog({ kind: "approve" })
    expect(await channel(f, d, { timeoutMs: 10_000 }).ask(req)).toEqual({ kind: "approve", channel: "pi-dialog" })
    expect(d.asked).toBe(1)
  })
  test("a thread that does not hold our question counts as unavailable", async () => {
    const f = fake({ read: () => [] })
    const d = dialog({ kind: "abort" })
    expect((await channel(f, d, { timeoutMs: 10_000 }).ask(req)).kind).toBe("abort")
    expect(d.asked).toBe(1)
  })
})

describe("channel unavailable falls back to the pi dialog", () => {
  test("Inbox off", async () => {
    const f = fake({ off: true, read: () => [] })
    const d = dialog({ kind: "abort" })
    expect(await channel(f, d).ask(req)).toEqual({ kind: "abort", channel: "pi-dialog" })
    expect(d.asked).toBe(1)
  })
  test("missing binary", async () => {
    const d = dialog()
    expect(await channel(fake({ spawnError: true, read: () => [] }), d).ask(req)).toEqual({ kind: "approve", channel: "pi-dialog" })
    expect(d.asked).toBe(1)
  })
  test("a version that was not checked falls back without sending anything", async () => {
    for (const version of ["0.28.9", "0.29.16", "0.29.17-rc.1", "0.29.17+build", "0.29.18", "0.29.20", "0.30.0", "1.0.0", "garbage"]) {
      const f = fake({ version, read: () => [] })
      const d = dialog()
      await channel(f, d).ask(req)
      expect(d.asked).toBe(1)
      expect(f.calls).toEqual([])
    }
  })
  test("only the stable release the fixtures cover is supported", () => {
    expect(versionSupported("plannotator 0.29.17\n")).toBe(true)
    expect(versionSupported("0.29.17")).toBe(true)
    expect(versionSupported("plannotator 0.29.17-rc.1")).toBe(false)
    expect(versionSupported("plannotator 0.29.170")).toBe(false)
  })
  test("a send result without our question falls back", async () => {
    const d = dialog()
    await channel(fake({ noQuestions: true, read: () => [] }), d).ask(req)
    expect(d.asked).toBe(1)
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

describe("the real runner refuses to reach a live Inbox in a test", () => {
  test("execInbox rejects before spawning anything while RATCHET_NO_LIVE_INBOX is set", async () => {
    const saved = process.env.RATCHET_NO_LIVE_INBOX
    process.env.RATCHET_NO_LIVE_INBOX = "1"
    try {
      await expect(execInbox(["--version"])).rejects.toThrow(/Refusing to run plannotator/)
    } finally {
      if (saved === undefined) delete process.env.RATCHET_NO_LIVE_INBOX
      else process.env.RATCHET_NO_LIVE_INBOX = saved
    }
  })
  test("liveInboxForbidden follows the variable and NODE_ENV", () => {
    expect(liveInboxForbidden({ RATCHET_NO_LIVE_INBOX: "1" })).toBe(true)
    expect(liveInboxForbidden({ NODE_ENV: "test" })).toBe(true)
    expect(liveInboxForbidden({ RATCHET_NO_LIVE_INBOX: "0" })).toBe(false)
    expect(liveInboxForbidden({})).toBe(false)
  })
})

// Offline fixture: the full-format record shape Plannotator 0.29.17 returned live (position, kind "single", context,
// idempotency_key "ratchet-approval-<hex>-<uuid>", the person's reply text "Answers to your questions ... Answer: Approve").
describe("the Plannotator 0.29.17 record shape", () => {
  const NONCE = "5b1d3c2e-8a44-4f0e-9b6d-0c7f1e2a3b4c"
  const prompt = `Approve the ratchet setup for run r1? Approval key: ${KEY} Attempt: ${NONCE}`
  const question = (state: string, answer: unknown) => ({
    key: "q-9f3a1c",
    position: 0,
    kind: "single",
    prompt,
    context: "The run starts after your answer and goes on without asking you until a frozen input changes or a stop rule fires.",
    state,
    answer,
    message_id: "msg_live",
  })
  const reply = { id: "msg_reply", author: { kind: "person" }, reply_to: "msg_live", body: "Answers to your questions\n\nQ1 (q-9f3a1c): Approve the ratchet setup...\nAnswer: Approve", questions: [] }

  function live(thread: unknown[]) {
    const sent: Record<string, unknown>[] = []
    const run = async (args: string[]): Promise<InboxResult> => {
      if (args[0] === "--version") return { code: 0, stdout: "plannotator 0.29.17\n", stderr: "" }
      const body = JSON.parse(args[3] as string) as Record<string, unknown>
      if (args[2] === "send_message") {
        sent.push(body)
        return { code: 0, stdout: JSON.stringify({ message_id: "msg_live", thread_id: "t1", replayed: false, cursor: "c0", questions: [{ key: "q-9f3a1c", position: 0, kind: "single", prompt, context: "x" }] }), stderr: "" }
      }
      return { code: 0, stdout: JSON.stringify({ thread: { messages: thread }, cursor: "c1" }), stderr: "" }
    }
    return { run, fake: { run, calls: [], signals: [], sent: [] } as Fake, sent }
  }

  test("sends the idempotency key ratchet-approval-<hex>-<uuid> and accepts the answer to the prompt the Inbox echoed", async () => {
    const f = live([{ id: "msg_live", questions: [question("sent", { selected: ["Approve"] })] }, reply])
    const out = await channel(f.fake, dialog(), { nonce: () => NONCE }).ask(req)
    expect(f.sent[0]?.idempotency_key).toBe(`ratchet-approval-${KEY}-${NONCE}`)
    expect(out).toEqual({ kind: "approve", channel: "inbox" })
  })
  test("the person's reply text alone is not an answer: an open question never approves", async () => {
    const f = live([{ id: "msg_live", questions: [question("open", null)] }, reply])
    const d = dialog({ kind: "abort" })
    const out = await channel(f.fake, d, { nonce: () => NONCE }).ask(req)
    expect(out.kind).not.toBe("approve")
  })
  test("an answer to a different attempt's prompt is not accepted", async () => {
    const other = { ...question("sent", { selected: ["Approve"] }), prompt: prompt.replace(NONCE, "00000000-0000-4000-8000-000000000000") }
    const f = live([{ id: "msg_live", questions: [other] }, reply])
    const out = await channel(f.fake, dialog({ kind: "abort" }), { nonce: () => NONCE }).ask(req)
    expect(out.kind).not.toBe("approve")
  })
})
