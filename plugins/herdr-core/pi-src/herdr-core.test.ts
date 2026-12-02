import { describe, expect, test } from "bun:test"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { createHerdrCoreExtension, INSPECTOR_REGISTER_EVENT, registerInspector } from "./herdr-core.ts"
import { createHcInspector } from "./inspector.ts"

type Request = { version: number; plugin: { name: string }; result?: unknown }

/** A pi event bus with an optional pi-subagents listener that accepts one registration per name. */
function bus(withSubagents: boolean) {
  const registered = new Set<string>()
  let disposed = 0
  const events = {
    emit(name: string, request: Request) {
      if (!withSubagents || name !== INSPECTOR_REGISTER_EVENT) return
      if (registered.has(request.plugin.name)) {
        request.result = { ok: false, error: new Error(`Inspector plugin '${request.plugin.name}' is already registered.`) }
        return
      }
      registered.add(request.plugin.name)
      request.result = { ok: true, registration: { dispose: () => { registered.delete(request.plugin.name); disposed++ } } }
    },
  }
  return { events, registered, disposed: () => disposed }
}

const plugin = createHcInspector({ hc: async () => ({ code: 1, stdout: "", stderr: "" }), stateDir: "/unused" })

describe("registerInspector", () => {
  test("returns why when pi-subagents is not listening", () => {
    expect(registerInspector(bus(false).events, plugin)).toContain("pi-subagents is not loaded")
  })

  test("returns the registration, and a duplicate's error", () => {
    const b = bus(true)
    expect(typeof registerInspector(b.events, plugin)).toBe("object")
    expect(b.registered.has("hc")).toBe(true)
    expect(registerInspector(b.events, plugin)).toContain("already registered")
  })
})

describe("the extension", () => {
  test("registers on every session start and disposes on shutdown", () => {
    const b = bus(true)
    const handlers = new Map<string, () => void>()
    const pi = { events: b.events, on: (name: string, handler: () => void) => handlers.set(name, handler) }
    createHerdrCoreExtension({ hc: async () => ({ code: 0, stdout: "", stderr: "" }), stateDir: "/unused", env: {} })(pi as unknown as ExtensionAPI)

    handlers.get("session_start")?.()
    expect(b.registered.has("hc")).toBe(true)
    handlers.get("session_start")?.()
    expect(b.registered.has("hc")).toBe(true)
    expect(b.disposed()).toBe(1)
    handlers.get("session_shutdown")?.()
    expect(b.registered.has("hc")).toBe(false)
  })

  test("loads without pi-subagents", () => {
    const handlers = new Map<string, () => void>()
    const pi = { events: bus(false).events, on: (name: string, handler: () => void) => handlers.set(name, handler) }
    createHerdrCoreExtension({ stateDir: "/unused", env: {} })(pi as unknown as ExtensionAPI)
    expect(() => handlers.get("session_start")?.()).not.toThrow()
  })

  test("registers nothing in a pi-subagents child, which does not own its hc terminal", () => {
    const b = bus(true)
    const handlers = new Map<string, () => void>()
    const pi = { events: b.events, on: (name: string, handler: () => void) => handlers.set(name, handler) }
    createHerdrCoreExtension({ stateDir: "/unused", env: { PI_SUBAGENT_CHILD: "1", HC_TERMINAL_ID: "t2m" } })(pi as unknown as ExtensionAPI)
    expect(handlers.size).toBe(0)
    expect(b.registered.size).toBe(0)
  })
})
