/**
 * The Plannotator Inbox approval channel (spec: Approvals). The plugin itself sends the setup packet
 * as a `:::question` that carries the approval key, then polls the thread and accepts only the
 * person's answer to that exact question. No Inbox tool answers for the person.
 *
 * It spawns `plannotator inbox call <action> <json>` once per action (stdout is one JSON value; exit 1
 * is a refusal or an Inbox that is off, 2 is bad usage). All process access goes through `InboxRun`,
 * so tests inject a fake and never contact a real Inbox. The read-back shape was settled by a spike
 * from the CLI's help and tool schemas, not by a live round trip (bead harness-plugins-lpdi).
 *
 * When the Inbox is unavailable (off, no binary, a version outside the pinned range, an unreadable
 * reply) the channel hands the question to `fallback`, the pi dialog. `relayChannel` is the last
 * resort: the agent relays the person's answer and the packet says the approval rests on the agent.
 */

import { execFile } from "node:child_process"
import type { ApprovalAnswer, ApprovalChannel, ApprovalRequest } from "./approvals.ts"

export type InboxResult = { code: number; stdout: string; stderr: string }
/** Runs `plannotator <args>`. Resolves with the exit code; rejects when the process cannot start. */
export type InboxRun = (args: string[]) => Promise<InboxResult>

export type InboxOptions = {
  run: InboxRun
  /** Asked when the Inbox is unavailable. */
  fallback: ApprovalChannel
  pollMs?: number
  /** How long to wait for the person's answer. */
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Inbox thread name. */
  thread?: string
  /** Called with the sent message, so the controller can keep its id. */
  record?: (sent: { messageId: string; threadId: string; key: string }) => void
}

/** Plannotator versions the read-back was checked against: 0.29.x from 0.29.17. */
export const SUPPORTED_VERSION = { major: 0, minor: 29, minPatch: 17 } as const

export const CHOICES = ["Approve", "Revise", "Abort"] as const

const DEFAULT_POLL_MS = 5_000
const DEFAULT_TIMEOUT_MS = 12 * 60 * 60 * 1000
const CALL_TIMEOUT_MS = 60_000

/** The real runner: `plannotator` from PATH, no shell. */
export const execInbox: InboxRun = (args) =>
  new Promise((resolve, reject) => {
    execFile("plannotator", args, { encoding: "utf8", timeout: CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException & { code?: unknown }).code
        // A spawn failure (no binary, not executable) is a string code; a non-zero exit is a number.
        if (typeof code !== "number") return reject(err)
        return resolve({ code, stdout, stderr })
      }
      resolve({ code: 0, stdout, stderr })
    })
  })

export function versionSupported(text: string): boolean {
  const m = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(text)
  if (!m) return false
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])]
  return major === SUPPORTED_VERSION.major && minor === SUPPORTED_VERSION.minor && patch >= SUPPORTED_VERSION.minPatch
}

/** The message body: the packet, then one question that carries the approval key. No Recommended line. */
export function questionBody(req: ApprovalRequest): string {
  const run = String(req.packet.run ?? "")
  return [
    req.markdown.trimEnd(),
    "",
    ":::question",
    `Approve the ratchet setup for run ${run}? Approval key: ${req.key}`,
    "",
    "The run starts after your answer and goes on without asking you until a frozen input changes or a stop rule fires.",
    "",
    ...CHOICES.map((c) => `- [ ] ${c}`),
    ":::",
  ].join("\n")
}

type Parsed = Record<string, unknown>
const asObject = (v: unknown): Parsed | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Parsed) : undefined)
const asString = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)

function parseJson(text: string): Parsed | undefined {
  try {
    return asObject(JSON.parse(text))
  } catch {
    return undefined
  }
}

type Reply = { state: string; answer: string | undefined }

/** The state and answer of our question: our message id, and the approval key inside the question text. */
function findOurs(read: Parsed, messageId: string, key: string): Reply | undefined {
  const messages = asObject(read.thread)?.messages
  if (!Array.isArray(messages)) return undefined
  for (const m of messages) {
    const msg = asObject(m)
    if (!msg || msg.id !== messageId || !Array.isArray(msg.questions)) continue
    for (const q of msg.questions) {
      const question = asObject(q)
      if (question && typeof question.q === "string" && question.q.includes(key)) return { state: String(question.state ?? ""), answer: asString(question.answer) }
    }
  }
  return undefined
}

const notApproved = (why: string): ApprovalAnswer => ({ kind: "revise", feedback: `${why} The setup is not approved; ask what to change.` })

/** Map an answered question to an answer. Only an exact choice label counts. */
function decide(reply: Reply): ApprovalAnswer | "wait" {
  if (reply.state === "open" || reply.state === "picked") return "wait"
  if (reply.state === "skipped") return notApproved("The person skipped the question in the Inbox.")
  if (reply.state !== "sent") return notApproved(`The Inbox question ended as "${reply.state}" without an answer.`)
  if (reply.answer === "Approve") return { kind: "approve" }
  if (reply.answer === "Abort") return { kind: "abort" }
  if (reply.answer === "Revise") return notApproved("The person chose Revise in the Inbox.")
  return notApproved(`The person's Inbox answer was not one of Approve, Revise or Abort: ${JSON.stringify(reply.answer ?? "")}.`)
}

export function inboxChannel(opts: InboxOptions): ApprovalChannel {
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = opts.now ?? Date.now
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS

  /** One action. `undefined` means the channel is unavailable: off, refused, bad usage or unreadable. */
  async function call(action: string, args: Record<string, unknown>): Promise<Parsed | undefined> {
    const r = await opts.run(["inbox", "call", action, JSON.stringify(args)])
    return r.code === 0 ? parseJson(r.stdout) : undefined
  }

  async function ask(req: ApprovalRequest): Promise<ApprovalAnswer> {
    let sent: { messageId: string; threadId: string; cursor: string | undefined }
    try {
      const v = await opts.run(["--version"])
      if (v.code !== 0 || !versionSupported(v.stdout)) return opts.fallback.ask(req)
      const send = await call("send_message", {
        subject: `Ratchet setup: ${String(req.packet.run ?? "")}`,
        ...(opts.thread ? { thread: opts.thread } : {}),
        body: questionBody(req),
        idempotency_key: `ratchet-approval-${req.key}`,
      })
      const messageId = asString(send?.message_id)
      const threadId = asString(send?.thread_id)
      if (!messageId || !threadId) return opts.fallback.ask(req)
      sent = { messageId, threadId, cursor: asString(send?.cursor) }
    } catch {
      return opts.fallback.ask(req)
    }
    opts.record?.({ messageId: sent.messageId, threadId: sent.threadId, key: req.key })

    const deadline = now() + timeoutMs
    for (;;) {
      let read: Parsed | undefined
      try {
        read = await call("read_thread", { thread_id: sent.threadId, format: "full", ...(sent.cursor ? { after: sent.cursor } : {}) })
      } catch {
        read = undefined
      }
      const reply = read ? findOurs(read, sent.messageId, req.key) : undefined
      const verdict = reply ? decide(reply) : "wait"
      if (verdict !== "wait") return verdict
      if (now() >= deadline) return notApproved("No answer arrived in the Inbox in time.")
      await sleep(pollMs)
    }
  }

  return { name: "plannotator-inbox", ask }
}

/** The line the setup packet carries when the agent, not the plugin, relays the answer. */
export const RELAY_NOTICE = "**This approval rests on the agent:** the plugin could not read the person's answer from the Plannotator Inbox, so the agent relays it."

/** Last resort: the agent relays the person's answer. The packet says so. */
export function relayChannel(relay: (req: ApprovalRequest) => Promise<ApprovalAnswer>): ApprovalChannel {
  return {
    name: "agent-relay",
    ask: (req) => relay({ ...req, markdown: `${req.markdown.trimEnd()}\n\n${RELAY_NOTICE}\n` }),
  }
}
