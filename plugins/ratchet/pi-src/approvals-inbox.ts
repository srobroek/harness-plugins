/**
 * The Plannotator Inbox approval channel (spec: Approvals). The plugin itself sends the setup packet
 * as a `:::question` that carries the approval key and a fresh nonce, then polls the thread and accepts
 * only the answer to that exact question. No Inbox tool answers for the person.
 *
 * An Inbox answer is trusted as the user's: it comes from the Inbox on this machine, which another
 * process of the same user could also write to. The approval record says `channel: inbox`, so the trust
 * rests on the Inbox and is visible.
 *
 * It spawns `plannotator inbox call <action> <json>` once per action (stdout is one JSON value; exit 1
 * is a refusal or an Inbox that is off, 2 is bad usage). All process access goes through `InboxRun`,
 * so tests inject a fake and never contact a real Inbox. The reply shapes come from Plannotator
 * 0.29.17: `send_message` returns `message_id`, `thread_id`, `replayed` and `questions[]` (`key`,
 * `prompt`); `read_thread` with `format: "full"` returns `thread.messages[].questions[]` with `key`,
 * `prompt`, `state` and `answer`, where `answer` is `{ selected: string[], ... }` (bead
 * harness-plugins-lpdi).
 *
 * When the Inbox is unavailable (off, no binary, a version that was not checked, an unreadable reply,
 * or reads that keep failing) the channel hands the question to `fallback`, the pi dialog. `relayChannel`
 * is the last resort: the agent relays the person's answer and the packet says the approval rests on
 * the agent.
 */

import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { type ApprovalAnswer, type ApprovalChannel, type ApprovalRequest, pickMemberIds } from "./approvals.ts"

export type InboxResult = { code: number; stdout: string; stderr: string }
/** Runs `plannotator <args>`. Resolves with the exit code; rejects when the process cannot start or is aborted. */
export type InboxRun = (args: string[], signal?: AbortSignal) => Promise<InboxResult>

export type InboxOptions = {
  run: InboxRun
  /** Asked when the Inbox is unavailable. */
  fallback: ApprovalChannel
  pollMs?: number
  /** How long to wait for the person's answer. */
  timeoutMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  /** Inbox thread name. */
  thread?: string
  /** Called with the sent message, so the controller can keep its id. */
  record?: (sent: { messageId: string; threadId: string; key: string }) => void
  /** Called with a fresh value for each approval attempt. Default: a random UUID. */
  nonce?: () => string
}

/** Plannotator releases whose reply shapes are covered by the contract fixtures. Stable releases only. */
export const SUPPORTED_VERSIONS: readonly string[] = ["0.29.17"]

export const CHOICES = ["Approve", "Revise", "Abort"] as const

/** The labels of a question: the setup's three, or a pick's member ids and Abort. Exact labels are the only answers that count. */
export function choicesOf(req: ApprovalRequest): readonly string[] {
  return req.packet.stage === "pick" ? [...pickMemberIds(req.packet), "Abort"] : CHOICES
}

/** The channel name recorded on an approval that the Inbox answered. */
export const INBOX_CHANNEL = "inbox"

const DEFAULT_POLL_MS = 5_000
const DEFAULT_TIMEOUT_MS = 12 * 60 * 60 * 1000
const CALL_TIMEOUT_MS = 60_000
/** Reads in a row that may fail before the Inbox counts as unavailable. */
const MAX_READ_FAILURES = 3

/** The environment variable that forbids spawning the real `plannotator`. The bun test preload sets it. */
export const NO_LIVE_INBOX_ENV = "RATCHET_NO_LIVE_INBOX"

/** True when this process must not touch the person's live Inbox: tests set the variable, and bun sets NODE_ENV=test. */
export function liveInboxForbidden(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[NO_LIVE_INBOX_ENV]
  return (v !== undefined && v !== "" && v !== "0") || env.NODE_ENV === "test"
}

/** The real runner: `plannotator` from PATH, no shell. Refuses to start one in a test process. */
export const execInbox: InboxRun = (args, signal) =>
  new Promise((resolve, reject) => {
    if (liveInboxForbidden()) return reject(new Error(`Refusing to run plannotator: ${NO_LIVE_INBOX_ENV} is set or NODE_ENV is test, so this process must not reach the live Inbox. Inject a fake InboxRun.`))
    execFile("plannotator", args, { encoding: "utf8", timeout: CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException & { code?: unknown }).code
        // A spawn failure or an abort is a string code; a non-zero exit is a number.
        if (typeof code !== "number") return reject(err)
        return resolve({ code, stdout, stderr })
      }
      resolve({ code: 0, stdout, stderr })
    })
  })

/** True only for a complete stable version that the fixtures cover: not a prerelease, not a later patch. */
export function versionSupported(text: string): boolean {
  return text
    .trim()
    .split(/\s+/)
    .some((token) => {
      const m = /^v?(\d+\.\d+\.\d+)$/.exec(token)
      return m !== null && SUPPORTED_VERSIONS.includes(m[1] as string)
    })
}

/** The one line that becomes the question's prompt: it carries the approval key and the attempt's nonce. */
export function questionPrompt(req: ApprovalRequest, nonce: string): string {
  if (req.packet.stage === "pick") return `Pick the ratchet result for run ${String(req.packet.run ?? "")}? Choose a member id, or Abort. Approval key: ${req.key} Attempt: ${nonce}`
  return `Approve the ratchet setup for run ${String(req.packet.run ?? "")}? Approval key: ${req.key} Attempt: ${nonce}`
}

/** The message body: the packet, then one question that carries the approval key. No Recommended line. */
export function questionBody(req: ApprovalRequest, nonce: string): string {
  return [
    req.markdown.trimEnd(),
    "",
    ":::question",
    questionPrompt(req, nonce),
    "",
    req.packet.stage === "pick"
      ? "Choose one member id to pick it. Abort picks none; the run branch stays at the suggested member."
      : "The run starts after your answer and goes on without asking you until a frozen input changes or a stop rule fires.",
    "",
    ...choicesOf(req).map((c) => `- [ ] ${c}`),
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

/** The question of a send reply that is ours: exactly one with our prompt. Its key binds the read. */
function sentQuestionKey(send: Parsed, prompt: string): string | undefined {
  if (!Array.isArray(send.questions)) return undefined
  const ours = send.questions.map(asObject).filter((q): q is Parsed => q !== undefined && q.prompt === prompt)
  return ours.length === 1 ? asString(ours[0]?.key) : undefined
}

type Reply = { state: string; answer: unknown; record: Parsed }

type Bound = { messageId: string; questionKey: string; prompt: string }

/** Our question in a full read: our message, the key that send returned, and the exact prompt. */
function findOurs(read: Parsed, bound: Bound): Reply | undefined {
  const messages = asObject(read.thread)?.messages
  if (!Array.isArray(messages)) return undefined
  for (const m of messages) {
    const msg = asObject(m)
    if (!msg || msg.id !== bound.messageId || !Array.isArray(msg.questions)) continue
    const matches = msg.questions.map(asObject).filter((q): q is Parsed => q !== undefined && q.key === bound.questionKey && q.prompt === bound.prompt && (q.message_id === undefined || q.message_id === bound.messageId))
    if (matches.length === 1) return { state: String((matches[0] as Parsed).state ?? ""), answer: (matches[0] as Parsed).answer, record: matches[0] as Parsed }
  }
  return undefined
}

const notApproved = (why: string): ApprovalAnswer => ({ kind: "revise", feedback: `${why} The setup is not approved; ask what to change.`, channel: INBOX_CHANNEL })

/** The single label of an answer `{ selected: [label] }`, with no free text beside it. */
function chosenLabel(answer: unknown, choices: readonly string[]): string | undefined {
  const a = asObject(answer)
  if (!a || !Array.isArray(a.selected) || a.selected.length !== 1) return undefined
  if (typeof a.other === "string" && a.other.trim() !== "") return undefined
  if (typeof a.text === "string" && a.text.trim() !== "") return undefined
  const label = a.selected[0]
  return typeof label === "string" && choices.includes(label) ? label : undefined
}

/**
 * Archiving the thread turns a question's state to `closed` but keeps what was sent. The answer still
 * counts when the current revision was sent (revision equals sent_revision), with a nonempty reply id,
 * and the question was not set aside. An unsent draft, whatever it picked, is not an answer.
 */
function sentBeforeArchive(record: Parsed): boolean {
  const { revision, sent_revision: sentRevision, sent_reply_id: replyId, set_aside_at: setAside } = record
  return typeof revision === "number" && revision > 0 && sentRevision === revision && typeof replyId === "string" && replyId !== "" && (setAside === null || setAside === undefined)
}

/** Map our question to an answer. Only `sent` counts (or `closed` after a sent answer), and only exactly one allowed label. */
function decide(reply: Reply, req: ApprovalRequest): ApprovalAnswer | "wait" {
  const state = reply.state === "closed" && sentBeforeArchive(reply.record) ? "sent" : reply.state
  if (state === "open" || state === "picked") return "wait"
  if (state === "skipped") return notApproved("The person skipped the question in the Inbox.")
  if (state !== "sent") return notApproved(`The Inbox question ended as "${reply.state}" without an answer.`)
  const label = chosenLabel(reply.answer, choicesOf(req))
  if (req.packet.stage === "pick") {
    if (label === "Abort") return { kind: "abort", channel: INBOX_CHANNEL }
    if (label !== undefined) return { kind: "choose", member: label, channel: INBOX_CHANNEL }
    return notApproved("The person's Inbox answer was not exactly one member id or Abort.")
  }
  if (label === "Approve") return { kind: "approve", channel: INBOX_CHANNEL }
  if (label === "Abort") return { kind: "abort", channel: INBOX_CHANNEL }
  if (label === "Revise") return notApproved("The person chose Revise in the Inbox.")
  return notApproved("The person's Inbox answer was not exactly one of Approve, Revise or Abort.")
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })

export function inboxChannel(opts: InboxOptions): ApprovalChannel {
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? Date.now
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const newNonce = opts.nonce ?? randomUUID

  async function ask(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer> {
    /** One action. `undefined` means the reply is unusable: a refusal, bad usage, or not JSON. A start failure or an abort throws. */
    const call = async (action: string, args: Record<string, unknown>, limitMs?: number): Promise<Parsed | undefined> => {
      // A read never outlasts the time that is left: the call is aborted at the deadline.
      const within = limitMs === undefined ? signal : signal ? AbortSignal.any([signal, AbortSignal.timeout(limitMs)]) : AbortSignal.timeout(limitMs)
      const r = await opts.run(["inbox", "call", action, JSON.stringify(args)], within)
      return r.code === 0 ? parseJson(r.stdout) : undefined
    }
    const cancelled = (): ApprovalAnswer => notApproved("The approval request was cancelled before the person answered.")
    const viaDialog = async (): Promise<ApprovalAnswer> => {
      const answer = await opts.fallback.ask(req, signal)
      // An answer that arrives after a cancel is not accepted.
      return signal?.aborted ? cancelled() : { ...answer, channel: opts.fallback.name }
    }
    if (signal?.aborted) return cancelled()

    // A new nonce for every attempt: a restart, or a second call, never reuses an earlier attempt's answer.
    const nonce = newNonce()
    const prompt = questionPrompt(req, nonce)
    let bound: Bound & { threadId: string }
    try {
      const v = await opts.run(["--version"], signal)
      if (v.code !== 0 || !versionSupported(v.stdout)) return viaDialog()
      const send = await call("send_message", {
        subject: `Ratchet ${req.packet.stage === "pick" ? "pick" : "setup"}: ${String(req.packet.run ?? "")}`,
        ...(opts.thread ? { thread: opts.thread } : {}),
        body: questionBody(req, nonce),
        idempotency_key: `ratchet-approval-${req.key}-${nonce}`,
      })
      const messageId = asString(send?.message_id)
      const threadId = asString(send?.thread_id)
      const questionKey = send ? sentQuestionKey(send, prompt) : undefined
      // A replayed send returned an older message: it cannot be this attempt's question.
      if (!send || send.replayed === true || !messageId || !threadId || !questionKey) return viaDialog()
      bound = { messageId, threadId, questionKey, prompt }
    } catch {
      if (signal?.aborted) return cancelled()
      return viaDialog()
    }
    opts.record?.({ messageId: bound.messageId, threadId: bound.threadId, key: req.key })

    const deadline = now() + timeoutMs
    let failures = 0
    for (;;) {
      if (signal?.aborted) return cancelled()
      const before = now()
      if (before >= deadline) return notApproved("No answer arrived in the Inbox in time.")
      let reply: Reply | undefined
      try {
        const read = await call("read_thread", { thread_id: bound.threadId, format: "full" }, Math.max(1, deadline - before))
        reply = read ? findOurs(read, bound) : undefined
      } catch {
        if (signal?.aborted) return cancelled()
        reply = undefined
      }
      // An answer that arrives after the deadline, or after a cancel, is not accepted.
      if (signal?.aborted) return cancelled()
      const after = now()
      if (after >= deadline) return notApproved("No answer arrived in the Inbox in time.")
      if (reply) {
        failures = 0
        const verdict = decide(reply, req)
        if (verdict !== "wait") return verdict
      } else if (++failures >= MAX_READ_FAILURES) {
        // The question is sent but the Inbox cannot be read: it is unavailable, not open. Ask in the dialog.
        return viaDialog()
      }
      await sleep(Math.max(0, Math.min(pollMs, deadline - after)), signal)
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
