import { describe, expect, test } from "bun:test"
import { type EventBus, MODE_REGISTER_EVENT, type OfferedMode, offerPiMode, readOfferedMode, receivePiModes } from "./pi-mode-registry.ts"

/** pi's event bus as a synchronous in-memory map. */
function bus(): EventBus {
  const handlers = new Map<string, ((data: unknown) => void)[]>()
  return {
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    emit: (event, data) => {
      for (const handler of handlers.get(event) ?? []) handler(data)
    },
  }
}

const SPEC: OfferedMode = {
  id: "spec",
  name: "Spec",
  purpose: "you write the spec.",
  allowed: "`specs/`",
  next: "leave with `/mode off`",
  tools: ["read", "edit"],
  rules: [{ action: "edit", resource: "specs/*", effect: "allow" }],
  role: "Drive one feature.",
}

describe("the pi mode registry", () => {
  test("registers a mode whichever package loads first", () => {
    const offerFirst = bus()
    const seen: string[] = []
    offerPiMode(offerFirst, SPEC)
    receivePiModes(offerFirst, (mode) => seen.push(mode.id))
    const receiveFirst = bus()
    receivePiModes(receiveFirst, (mode) => seen.push(mode.id))
    offerPiMode(receiveFirst, SPEC)
    expect(seen).toEqual(["spec", "spec"])
  })

  test("drops a malformed offer", () => {
    const events = bus()
    const seen: string[] = []
    receivePiModes(events, (mode) => seen.push(mode.id))
    events.emit(MODE_REGISTER_EVENT, { ...SPEC, id: "Spec Mode" })
    events.emit(MODE_REGISTER_EVENT, { ...SPEC, rules: [{ action: "edit", resource: "*", effect: "maybe" }] })
    events.emit(MODE_REGISTER_EVENT, { ...SPEC, tools: "read" })
    events.emit(MODE_REGISTER_EVENT, null)
    expect(seen).toEqual([])
  })

  test("keeps only the contract's fields", () => {
    expect(readOfferedMode({ ...SPEC, extra: 1, rules: [{ ...SPEC.rules[0], note: "x" }] })).toEqual(SPEC)
  })

  test("does nothing on a host without an event bus", () => {
    expect(() => offerPiMode(undefined, SPEC)).not.toThrow()
    expect(() => receivePiModes({} as unknown as EventBus, () => undefined)).not.toThrow()
  })
})
