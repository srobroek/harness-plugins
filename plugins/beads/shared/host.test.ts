import { describe, expect, test } from "bun:test"
import { hostIdentity } from "./host.ts"

describe("hostIdentity", () => {
  test("prefers BEADS_NODE_ID over the hostname", () => {
    expect(hostIdentity({ BEADS_NODE_ID: " lane-2 " }, () => "other.example.test")).toBe("lane-2")
  })

  test("falls back to the short hostname", () => {
    expect(hostIdentity({}, () => "box.example.test")).toBe("box")
    expect(hostIdentity({ BEADS_NODE_ID: "  " }, () => "box")).toBe("box")
  })

  test("is unknown when neither is known, never a made-up label", () => {
    expect(hostIdentity({}, () => "")).toBeUndefined()
    expect(hostIdentity({}, () => " ")).toBeUndefined()
    expect(
      hostIdentity({}, () => {
        throw new Error("no hostname")
      }),
    ).toBeUndefined()
  })
})
