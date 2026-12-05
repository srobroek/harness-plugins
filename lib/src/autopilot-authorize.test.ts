import { describe, expect, test } from "bun:test"
import { createEventBus } from "@earendil-works/pi-coding-agent"
import { type AutopilotLandRequest, answerAutopilotAuthorize, autopilotDecision } from "./autopilot-authorize.ts"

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

describe("autopilot authorization on pi's event bus", () => {
  test("with nothing answering, the caller asks as before", async () => {
    expect(await autopilotDecision(createEventBus(), request)).toEqual({ effect: "none" })
    expect(await autopilotDecision(undefined, request)).toEqual({ effect: "none" })
  })

  test("the answerer sees the request without the envelope and its decision comes back", async () => {
    const bus = createEventBus()
    const seen: AutopilotLandRequest[] = []
    answerAutopilotAuthorize(bus, async (asked) => {
      seen.push(asked)
      return { effect: "allow" }
    })
    expect(await autopilotDecision(bus, request)).toEqual({ effect: "allow" })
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

  test("the first answer wins, and a malformed request is not answered", async () => {
    const bus = createEventBus()
    answerAutopilotAuthorize(bus, async () => ({ effect: "deny", message: "first" }))
    answerAutopilotAuthorize(bus, async () => ({ effect: "allow" }))
    expect(await autopilotDecision(bus, request)).toEqual({ effect: "deny", message: "first" })
    const seen: unknown[] = []
    answerAutopilotAuthorize(bus, async (asked) => {
      seen.push(asked)
      return { effect: "allow" }
    })
    bus.emit("srobroek.autopilot.authorize.v1", { ...request, head: 7, answer: () => {} })
    expect(seen).toEqual([])
  })
})
