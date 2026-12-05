import { describe, expect, test } from "bun:test"
import { createEventBus } from "@earendil-works/pi-coding-agent"
import { AUTOPILOT_AUTHORIZE_EVENT, type AutopilotLandRequest, answerAutopilotAuthorize, autopilotDecision, targetOf } from "./autopilot-authorize.ts"

const request: AutopilotLandRequest = {
  sessionID: "s-1",
  host: "github.com",
  resource: "o/r#1",
  head: "a".repeat(40),
  merge: "squash",
  setupAutoDelete: false,
  approvalVerified: true,
  checksVerified: true,
}

/** A raw listener that replies with `reply(envelope)` instead of going through answerAutopilotAuthorize. */
function rawReply(bus: ReturnType<typeof createEventBus>, reply: (envelope: Record<string, unknown>) => unknown): void {
  bus.on(AUTOPILOT_AUTHORIZE_EVENT, (data) => {
    const envelope = data as Record<string, unknown> & { answer: (reply: Promise<unknown>) => void }
    envelope.answer(Promise.resolve(reply(envelope)))
  })
}

describe("autopilot authorization on pi's event bus", () => {
  test("with nothing answering, the caller asks as before", async () => {
    expect(await autopilotDecision(createEventBus(), request)).toEqual({ effect: "none" })
    expect(await autopilotDecision(undefined, request)).toEqual({ effect: "none" })
  })

  test("the answerer sees the request without the envelope and its decision comes back with the run", async () => {
    const bus = createEventBus()
    const seen: AutopilotLandRequest[] = []
    answerAutopilotAuthorize(bus, async (asked) => {
      seen.push(asked)
      return { effect: "allow", runId: "run-1" }
    })
    expect(await autopilotDecision(bus, request)).toEqual({ effect: "allow", runId: "run-1" })
    expect(seen).toEqual([request])
  })

  test("a deny keeps its message, and an answerer that throws denies instead of falling back to a dialog", async () => {
    const denying = createEventBus()
    answerAutopilotAuthorize(denying, async () => ({ effect: "deny", message: "not granted" }))
    expect(await autopilotDecision(denying, request)).toEqual({ effect: "deny", message: "not granted" })
    const failing = createEventBus()
    answerAutopilotAuthorize(failing, async () => {
      throw new Error("storage unreadable")
    })
    expect(await autopilotDecision(failing, request)).toEqual({ effect: "deny", message: "autopilot could not decide delivery_land: storage unreadable" })
  })

  test("a second reply to one request denies, whichever came first, and a malformed request is not answered", async () => {
    const bus = createEventBus()
    answerAutopilotAuthorize(bus, async () => ({ effect: "deny", message: "first" }))
    answerAutopilotAuthorize(bus, async () => ({ effect: "allow", runId: "run-1" }))
    const decision = await autopilotDecision(bus, request)
    expect(decision.effect).toBe("deny")
    expect(decision.effect === "deny" && decision.message).toContain("2 replies")
    const seen: unknown[] = []
    const quiet = createEventBus()
    answerAutopilotAuthorize(quiet, async (asked) => {
      seen.push(asked)
      return { effect: "allow", runId: "run-1" }
    })
    quiet.emit(AUTOPILOT_AUTHORIZE_EVENT, { ...request, nonce: "n", head: 7, answer: () => {} })
    quiet.emit(AUTOPILOT_AUTHORIZE_EVENT, { ...request, answer: () => {} })
    expect(seen).toEqual([])
  })

  test("a reply that does not echo this request's nonce, session and target exactly denies, and an allow must report its run", async () => {
    const echo = (envelope: Record<string, unknown>) => ({ nonce: envelope.nonce, sessionID: envelope.sessionID, target: targetOf(request) })
    const cases: Array<[string, (envelope: Record<string, unknown>) => unknown]> = [
      ["nonce", (envelope) => ({ ...echo(envelope), nonce: "replayed", effect: "allow", runId: "run-1" })],
      ["session", (envelope) => ({ ...echo(envelope), sessionID: "s-2", effect: "allow", runId: "run-1" })],
      ["target", (envelope) => ({ ...echo(envelope), target: `o/r#1@${"b".repeat(40)}`, effect: "allow", runId: "run-1" })],
      ["run", (envelope) => ({ ...echo(envelope), effect: "allow" })],
      ["effect", (envelope) => ({ ...echo(envelope), effect: "maybe" })],
      ["none", (envelope) => ({ ...echo(envelope), nonce: "replayed", effect: "none" })],
    ]
    for (const [name, reply] of cases) {
      const bus = createEventBus()
      rawReply(bus, reply)
      const decision = await autopilotDecision(bus, request)
      expect({ name, effect: decision.effect }).toEqual({ name, effect: "deny" })
    }
    const exact = createEventBus()
    rawReply(exact, (envelope) => ({ ...echo(envelope), effect: "allow", runId: "run-1" }))
    expect(await autopilotDecision(exact, request)).toEqual({ effect: "allow", runId: "run-1" })
  })

  test("a reply given after emit returned is ignored, and each request carries a fresh nonce", async () => {
    const bus = createEventBus()
    const late: Array<(reply: Promise<unknown>) => void> = []
    const nonces: unknown[] = []
    bus.on(AUTOPILOT_AUTHORIZE_EVENT, (data) => {
      const envelope = data as { nonce: unknown; answer: (reply: Promise<unknown>) => void }
      nonces.push(envelope.nonce)
      late.push(envelope.answer)
    })
    expect(await autopilotDecision(bus, request)).toEqual({ effect: "none" })
    expect(await autopilotDecision(bus, request)).toEqual({ effect: "none" })
    for (const answer of late) answer(Promise.resolve({ effect: "allow", runId: "run-1" }))
    expect(new Set(nonces).size).toBe(2)
  })
})
