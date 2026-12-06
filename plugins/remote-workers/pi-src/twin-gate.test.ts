import { describe, expect, test } from "bun:test"
import { REMOTE_TWINS } from "@srobroek/opencode-lib/remote-twins"
import { launchesOf, twinLaunchProblem } from "./twin-gate.ts"

describe("launchesOf", () => {
  test("reads the machine from the top level or options, and the agents of single, tasks and chain launches", () => {
    expect(launchesOf({ agent: "coder", task: "t", machine: "w1" })).toEqual([{ agent: "coder", machine: "w1" }])
    expect(launchesOf({ agent: " coder ", options: { machine: "w2" } })).toEqual([{ agent: "coder", machine: "w2" }])
    expect(launchesOf({ tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t" }], options: { machine: "w1" } })).toEqual([
      { agent: "a", machine: "w1" },
      { agent: "b", machine: "w1" },
    ])
    expect(launchesOf({ chain: [{ agent: "a" }, { parallel: [{ agent: "b", task: "t" }] }], machine: "w1" })).toEqual([
      { agent: "a", machine: "w1" },
      { agent: "b", machine: "w1" },
    ])
  })

  test("a named workflow takes its steps from args", () => {
    expect(launchesOf({ workflow: "parallel", args: { tasks: [{ agent: "a", task: "t" }] }, machine: "w1" })).toEqual([{ agent: "a", machine: "w1" }])
    expect(launchesOf({ workflow: " parallel ", args: { tasks: [{ agent: "a", task: "t" }] } })).toEqual([{ agent: "a", machine: undefined }])
  })

  test('"null" placeholders count as unset, as pi-subagents strips them', () => {
    expect(launchesOf({ agent: "coder", task: "t", machine: "null", options: { machine: "null" }, workflow: "null" })).toEqual([{ agent: "coder", machine: undefined }])
  })

  test("a management call and a workflow script launch nothing the gate can see", () => {
    expect(launchesOf({ action: "get", agent: "coder-remote" })).toEqual([])
    expect(launchesOf({ workflow: true, args: { tasks: [{ agent: "coder-remote" }] } })).toEqual([])
    expect(launchesOf({ workflow: "scripts/run.js", args: { agent: "coder-remote" } })).toEqual([])
    expect(launchesOf({ workflow: "scripts\\run.js", args: { tasks: [{ agent: "coder-remote" }] } })).toEqual([])
    expect(launchesOf({ workflow: "my-resource", args: { tasks: [{ agent: "coder-remote" }], chain: [{ agent: "coder-remote" }] } })).toEqual([])
    expect(launchesOf({ options: { script: "await runs.run({})" }, args: { agent: "coder-remote" } })).toEqual([])
  })
})

describe("twinLaunchProblem", () => {
  test.each(REMOTE_TWINS.map(({ agent }) => [agent]))("%s on a machine is refused and names its twin", (agent) => {
    const reason = twinLaunchProblem({ agent, task: "t", machine: "w1" })
    expect(reason).toContain(`Launch ${agent}-remote instead of ${agent}`)
    expect(reason).toContain("Do not work around this refusal")
    expect(twinLaunchProblem({ agent: `${agent}-remote`, task: "t", machine: "w1" })).toBeUndefined()
  })

  test('machine "local" also needs the twin: it places the child in a new pane', () => {
    expect(twinLaunchProblem({ agent: "coder", task: "t", machine: "local" })).toContain("coder-remote")
  })

  test("a twin without a machine is refused and names its agent", () => {
    expect(twinLaunchProblem({ agent: "researcher-remote", task: "t" })).toContain("Launch researcher instead of researcher-remote")
    expect(twinLaunchProblem({ agent: "researcher", task: "t", options: { machine: "null" } })).toBeUndefined()
  })

  test("an agent without a twin passes; a listed agent inside a placed parallel launch is refused", () => {
    expect(twinLaunchProblem({ agent: "worker", task: "t", machine: "w1" })).toBeUndefined()
    expect(twinLaunchProblem({ agent: "made-up-remote", task: "t" })).toBeUndefined()
    expect(twinLaunchProblem({ tasks: [{ agent: "worker", task: "t" }, { agent: "mechanic", task: "t" }], options: { machine: "w2" } })).toContain("mechanic-remote")
  })

  test("input that is not an object passes", () => {
    expect(twinLaunchProblem(undefined)).toBeUndefined()
    expect(twinLaunchProblem("coder")).toBeUndefined()
  })
})
