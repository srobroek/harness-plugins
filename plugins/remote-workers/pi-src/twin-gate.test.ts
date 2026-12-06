import { describe, expect, test } from "bun:test"
import { REMOTE_TWINS } from "@srobroek/opencode-lib/remote-twins"
import { launchesOf, twinLaunchProblem } from "./twin-gate.ts"

describe("launchesOf", () => {
  test("finds the agent and machine of single, options, parallel, chain and workflow-args launches", () => {
    expect(launchesOf({ agent: "coder", machine: "w1" })).toEqual([{ agent: "coder", machine: "w1" }])
    expect(launchesOf({ agent: "coder", options: { machine: "w2" } })).toEqual([{ agent: "coder", machine: "w2" }])
    expect(launchesOf({ tasks: [{ agent: "a" }, { agent: "b", machine: "w1" }] })).toEqual([
      { agent: "a", machine: undefined },
      { agent: "b", machine: "w1" },
    ])
    expect(launchesOf({ workflow: "parallel", args: { tasks: [{ agent: "a", machine: "w1" }] } })).toEqual([{ agent: "a", machine: "w1" }])
    expect(launchesOf({ chain: [{ agent: "a" }], machine: "w1" })).toEqual([{ agent: "a", machine: "w1" }])
  })

  test("a task's machine: false clears the machine it would inherit", () => {
    expect(launchesOf({ machine: "w1", tasks: [{ agent: "a", machine: false }] })).toEqual([{ agent: "a", machine: undefined }])
  })
})

describe("twinLaunchProblem", () => {
  test.each(REMOTE_TWINS.map(({ agent }) => [agent]))("%s on a machine is refused and names its twin", (agent) => {
    const reason = twinLaunchProblem({ agent, machine: "w1" })
    expect(reason).toContain(`Launch ${agent}-remote instead of ${agent}`)
    expect(reason).toContain("Do not work around this refusal")
    expect(twinLaunchProblem({ agent: `${agent}-remote`, machine: "w1" })).toBeUndefined()
  })

  test("a twin without a machine is refused and names its agent", () => {
    expect(twinLaunchProblem({ agent: "researcher-remote" })).toContain("Launch researcher instead of researcher-remote")
    expect(twinLaunchProblem({ agent: "researcher" })).toBeUndefined()
  })

  test("an agent without a twin passes with or without a machine; a twin inside a parallel launch is checked", () => {
    expect(twinLaunchProblem({ agent: "worker", machine: "w1" })).toBeUndefined()
    expect(twinLaunchProblem({ agent: "made-up-remote" })).toBeUndefined()
    expect(twinLaunchProblem({ tasks: [{ agent: "worker" }, { agent: "mechanic", options: { machine: "w2" } }] })).toContain("mechanic-remote")
  })

  test("input that is not an object passes", () => {
    expect(twinLaunchProblem(undefined)).toBeUndefined()
    expect(twinLaunchProblem("coder")).toBeUndefined()
  })
})
