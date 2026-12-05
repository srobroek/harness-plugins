import { describe, expect, test } from "bun:test"
import type { Command, StartOptions } from "./spec-start.ts"
import { startSpec } from "./spec-start.ts"

const spec = "001-example"
const decide = { spec, workspace: "/unused", approvals: "no" as const, decision: "No routine sign-offs" }

type Link = { id: string; status: string; dependency_type: string }
type Row = {
  id: string
  title: string
  issue_type: string
  status: string
  spec_id?: string
  parent?: string
  metadata?: Record<string, string>
  dependencies?: Link[]
}

const featureEpic = (extra: Partial<Row> = {}): Row => ({
  id: "epic",
  title: "Spec 1: Example",
  issue_type: "epic",
  status: "open",
  spec_id: spec,
  ...extra,
})
/** A run a start already recorded, as an earlier plugin left it: titled after its profile, no parent. */
const legacyRun = (extra: Partial<Row> = {}): Row => ({
  id: "run",
  title: "speckit-feature",
  issue_type: "molecule",
  status: "open",
  spec_id: spec,
  metadata: { spec_dir: `specs/${spec}`, human_approvals: "no", autonomous: "yes" },
  ...extra,
})

/** An in-memory ledger with the reads a start makes and the writes it may issue; any other command fails the test. */
function store(rows: Row[], steps: Row[] = []) {
  const log: string[][] = []
  const find = (id: string | undefined) => rows.find((row) => row.id === id)
  const command: Command = async (args) => {
    log.push(args)
    const [verb, sub] = args
    if (verb === "query") return rows.filter((row) => row.spec_id === spec)
    if (verb === "show") return rows.filter((row) => row.id === sub)
    if (verb === "list" && sub === "--parent") return rows.filter((row) => row.parent === args[2])
    if (verb === "mol" && sub === "show") {
      const root = find(args[2])
      return {
        issues: [root, ...steps],
        dependencies: steps.map((step) => ({ issue_id: step.id, depends_on_id: root?.id, type: "parent-child" })),
      }
    }
    if (verb === "mol" && (sub === "bond" || sub === "pour")) {
      const profile = args[2] ?? ""
      const ref = args[args.indexOf("--ref") + 1]
      const id = sub === "bond" ? `${args[3]}.${ref}` : "poured"
      const titled = args.find((arg) => arg.startsWith("title="))?.slice("title=".length)
      rows.push({ id, title: titled ?? profile, issue_type: "molecule", status: "open", parent: sub === "bond" ? args[3] : undefined, metadata: {} })
      return sub === "bond" ? { id_mapping: { [profile]: id, [`${profile}.specify`]: `${id}.specify` } } : { new_epic_id: id }
    }
    if (verb === "update") {
      const row = find(sub)
      if (!row) throw new Error(`unknown issue ${sub}`)
      for (let i = 2; i < args.length; i++) {
        const flag = args[i]
        const value = args[++i] ?? ""
        if (flag === "--spec-id") row.spec_id = value
        else if (flag === "--title") row.title = value
        else if (flag === "--parent") row.parent = value
        else if (flag === "--set-metadata") {
          const [key, setting] = value.split("=")
          row.metadata = { ...row.metadata, [key ?? ""]: setting ?? "" }
        } else if (flag !== "--append-notes") throw new Error(`unexpected update flag ${flag}`)
      }
      return
    }
    throw new Error(`unexpected command: ${args.join(" ")}`)
  }
  const writes = () =>
    log.filter(([verb, sub]) => verb === "update" || (verb === "mol" && sub !== "show") || verb === "dep" || verb === "close")
  return { rows, log, command, writes, find }
}

describe("a new run nests under the spec's feature epic", () => {
  test("bonds the run under the one open epic with this spec_id and titles it after the spec", async () => {
    const ledger = store([featureEpic()])
    const out = await startSpec(decide, ledger.command)
    expect(out).toMatchObject({ status: "READY", root: "epic.speckit", epic: "epic" })
    expect(out.text).toContain("under epic epic")
    expect(ledger.writes().map((args) => args.slice(0, 2))).toEqual([
      ["mol", "bond"],
      ["update", "epic.speckit"],
    ])
    const bond = ledger.writes()[0] ?? []
    expect(bond).toEqual(expect.arrayContaining(["speckit-feature", "epic", "--type", "parallel", "--pour", "--ref", "speckit"]))
    expect(bond).toContain(`title=${spec} (speckit-feature)`)
    expect(ledger.writes()[1]).not.toContain("--title")
    expect(ledger.find("epic.speckit")).toMatchObject({ parent: "epic", title: `${spec} (speckit-feature)`, spec_id: spec })
    expect(ledger.writes().some(([verb]) => verb === "dep")).toBe(false)
  })

  test("takes the next free ref when the epic already holds a run", async () => {
    const old: Row = { id: "epic.speckit", title: "other", issue_type: "molecule", status: "closed", parent: "epic" }
    const ledger = store([featureEpic(), old])
    expect(await startSpec({ ...decide, profile: "speckit-lean" }, ledger.command)).toMatchObject({ root: "epic.speckit-2" })
  })

  test("uses a named epic even when it carries no spec_id", async () => {
    const ledger = store([featureEpic({ id: "named", spec_id: undefined })])
    expect(await startSpec({ ...decide, epic: "named" }, ledger.command)).toMatchObject({ root: "named.speckit", epic: "named" })
  })

  test.each([
    ["an epic of another spec", featureEpic({ spec_id: "002-other" }), "belongs to spec 002-other"],
    ["a closed epic", featureEpic({ status: "closed" }), "closed"],
    ["a bead that is not an epic", featureEpic({ issue_type: "task" }), "not a feature epic"],
  ])("refuses %s before any write", async (_name, epic, message) => {
    const ledger = store([epic])
    await expect(startSpec({ ...decide, epic: "epic" }, ledger.command)).rejects.toThrow(message)
    expect(ledger.writes()).toEqual([])
  })

  test("asks for an explicit epic when several open epics carry the spec_id", async () => {
    const ledger = store([featureEpic(), featureEpic({ id: "epic-2" })])
    await expect(startSpec(decide, ledger.command)).rejects.toThrow("pass epic")
    expect(ledger.writes()).toEqual([])
  })

  test("pours on its own, still titled after the spec, when the spec has no epic", async () => {
    const ledger = store([])
    const out = await startSpec(decide, ledger.command)
    expect(out).toMatchObject({ status: "READY", root: "poured" })
    expect(out).not.toHaveProperty("epic")
    expect(ledger.find("poured")?.title).toBe(`${spec} (speckit-feature)`)
    expect(ledger.find("poured")?.parent).toBeUndefined()
  })

  test("warns when the epic's open blocks edges would keep the run out of bd ready", async () => {
    const waits: Link[] = [
      { id: "other-epic", status: "open", dependency_type: "blocks" },
      { id: "done-epic", status: "closed", dependency_type: "blocks" },
      { id: "note", status: "open", dependency_type: "related" },
    ]
    const out = await startSpec(decide, store([featureEpic({ dependencies: waits })]).command)
    expect(out.warnings).toEqual([expect.stringContaining("waits on open other-epic (blocks)")])
    expect(out.warnings?.[0]).not.toContain("done-epic")
    expect(out.text).toContain("Warning: Epic epic waits on open other-epic")
  })

  test("gives no warning for an epic without open blocks edges", async () => {
    const out = await startSpec(decide, store([featureEpic()]).command)
    expect(out).not.toHaveProperty("warnings")
  })
})

describe("an existing run moves under its epic only with consent", () => {
  const resume: StartOptions = { spec, workspace: "/unused" }

  test("asks before moving an unparented run, and writes nothing", async () => {
    const ledger = store([featureEpic(), legacyRun()])
    const out = await startSpec(resume, ledger.command)
    expect(out).toMatchObject({ status: "REPARENT_REQUIRED", root: "run", epic: "epic" })
    expect(out.question).toContain(`retitle it "${spec} (speckit-feature)"`)
    expect(ledger.writes()).toEqual([])
  })

  test("a yes moves and retitles the run, then reads both back", async () => {
    const ledger = store([featureEpic(), legacyRun()])
    expect(await startSpec({ ...resume, root: "run", reparent: true }, ledger.command)).toMatchObject({
      status: "READY",
      root: "run",
      epic: "epic",
    })
    expect(ledger.writes().map((args) => args.slice(0, 4))).toEqual([["update", "run", "--parent", "epic"]])
    expect(ledger.find("run")).toMatchObject({ parent: "epic", title: `${spec} (speckit-feature)` })
  })

  test("a no is recorded, leaves the run in place, and is not asked again", async () => {
    const ledger = store([featureEpic(), legacyRun()])
    expect(await startSpec({ ...resume, root: "run", reparent: false }, ledger.command)).toMatchObject({ status: "READY" })
    expect(ledger.find("run")?.parent).toBeUndefined()
    expect(ledger.find("run")?.title).toBe("speckit-feature")
    expect(ledger.find("run")?.metadata?.reparent).toBe("declined")
    expect(await startSpec(resume, ledger.command)).toMatchObject({ status: "READY" })
  })

  test("refuses an epic that blocks on a step of the run, and never adds or removes an edge", async () => {
    const implement: Row = { id: "run.implement", title: `implement ${spec}`, issue_type: "task", status: "open" }
    const epic = featureEpic({ dependencies: [{ id: implement.id, status: "open", dependency_type: "blocks" }] })
    const ledger = store([epic, legacyRun()], [implement])
    await expect(startSpec({ ...resume, root: "run", reparent: true }, ledger.command)).rejects.toThrow(
      "would be a cycle",
    )
    expect(ledger.writes()).toEqual([])
  })

  test("refuses a run that sits under another parent", async () => {
    const ledger = store([featureEpic(), legacyRun({ parent: "elsewhere" })])
    await expect(startSpec(resume, ledger.command)).rejects.toThrow("is under elsewhere, not epic epic")
    expect(ledger.writes()).toEqual([])
  })

  test("resuming by root alone keeps the run's recorded epic, even one without a spec_id, and reports its blockers", async () => {
    const waits: Link[] = [{ id: "other-epic", status: "open", dependency_type: "blocks" }]
    const epic = featureEpic({ spec_id: undefined, dependencies: waits })
    const run = legacyRun({ parent: "epic", title: `${spec} (speckit-lean)` })
    const ledger = store([epic, run])
    const named = await startSpec({ ...resume, root: "run", epic: "epic" }, ledger.command)
    expect(named.warnings).toEqual([expect.stringContaining("waits on open other-epic")])
    const bare = await startSpec({ ...resume, root: "run" }, ledger.command)
    expect(bare).toMatchObject({ status: "READY", root: "run", epic: "epic" })
    expect(bare.warnings).toEqual(named.warnings)
    expect(ledger.writes()).toEqual([])
  })

  test("a run already under its epic and titled after its spec resumes without a question or a write", async () => {
    const run = legacyRun({ parent: "epic", title: `${spec} (speckit-lean)` })
    const ledger = store([featureEpic(), run])
    expect(await startSpec(resume, ledger.command)).toMatchObject({ status: "READY", root: "run", epic: "epic" })
    expect(ledger.writes()).toEqual([])
    expect(ledger.log.some(([verb, sub]) => verb === "mol" && sub === "bond")).toBe(false)
  })
})
