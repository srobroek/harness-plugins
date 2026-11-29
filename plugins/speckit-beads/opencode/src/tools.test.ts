import { expect, test } from "bun:test"
import { createdRootOf } from "./spec-start-runtime.ts"
import { readStartParams, START_INPUT } from "./tools.ts"

test("speckit_start accepts a run root alone for resume, but needs a spec or a root", () => {
  expect(readStartParams({ root: "bd-1" }, "/w")).toEqual({ root: "bd-1", workspace: "/w" })
  expect(readStartParams({}, "/w")).toBe("spec or root is required")
})

test("speckit_start takes an epic and the answer to REPARENT_REQUIRED", () => {
  expect(readStartParams({ spec: "001-x", epic: "bd-9", reparent: true }, "/w")).toEqual({
    spec: "001-x",
    epic: "bd-9",
    reparent: true,
    workspace: "/w",
  })
  expect(readStartParams({ root: "bd-1", reparent: "yes" }, "/w")).toBe("reparent must be a boolean")
  expect(readStartParams({ spec: "001-x", epic: 7 }, "/w")).toBe("epic must be a string")
  expect(Object.keys(START_INPUT.properties)).toEqual(expect.arrayContaining(["epic", "reparent"]))
})

test("the runtime reads the created root from a pour and from a bond", () => {
  expect(createdRootOf({ new_epic_id: "bd-mol-1" }, "speckit-lean")).toBe("bd-mol-1")
  expect(createdRootOf({ id_mapping: { "speckit-lean": "e.speckit", "speckit-lean.plan": "e.speckit.plan" } }, "speckit-lean")).toBe(
    "e.speckit",
  )
  expect(createdRootOf({ id_mapping: {} }, "speckit-lean")).toBeUndefined()
  expect(createdRootOf(undefined, "speckit-lean")).toBeUndefined()
})
