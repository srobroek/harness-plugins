import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "@srobroek/opencode-lib/beads-shell"
import {
  bdCreateSliceAdvisory,
  cachedReleaseModel,
  createSliceProblems,
  graphPlanProblems,
  MAX_READ_BYTES,
  metadataIsCut,
  type ReleaseModelLookup,
  type ReleaseModelSite,
  readCreateArgs,
  readSmallRegularFile,
  storeSelectors,
} from "./bd-create-slice-advisory.ts"
import { decideShell } from "./shell-gates.ts"
import { gateDeps } from "./test-support.ts"

const noFiles = () => undefined
const words = (command: string) => {
  const parsed = parse(command)
  if (parsed.unknown) throw new Error("unparsed")
  // The words after `bd create`.
  return (parsed.commands[0]?.argv ?? []).slice(2)
}
const problems = (command: string, read: (path: string) => string | undefined = noFiles) =>
  createSliceProblems(words(command), read)

describe("readCreateArgs", () => {
  test("reads every labels form and keeps the last type and parent", () => {
    const shape = readCreateArgs(words("bd create t -l rc.1 --labels=release:1.0.0 -lfoo -l=a,b -t bug --parent=p-1"))
    expect(shape.labels).toEqual(["rc.1", "release:1.0.0", "foo", "a", "b"])
    expect(shape.type).toBe("bug")
    expect(shape.parent).toBe("p-1")
    expect(shape.noInheritLabels).toBe(false)
  })

  test("defaults to a task, maps aliases and skips flag values", () => {
    expect(readCreateArgs(words("bd create t")).type).toBe("task")
    expect(readCreateArgs(words("bd create t --type feat")).type).toBe("feature")
    expect(readCreateArgs(words("bd create t -d --parent")).parent).toBeUndefined()
    expect(readCreateArgs(words("bd create t -- --parent x")).parent).toBeUndefined()
    expect(readCreateArgs(words("bd create t --no-inherit-labels=false --parent x")).noInheritLabels).toBe(false)
  })

  test("reads explicit values on boolean flags", () => {
    expect(readCreateArgs(words("bd create t -h=true")).help).toBe(true)
    expect(readCreateArgs(words("bd create t --help=true")).help).toBe(true)
    expect(readCreateArgs(words("bd create t -h=false")).help).toBe(false)
    expect(readCreateArgs(words("bd create t --dry-run=1")).dryRun).toBe(true)
  })
})

test("storeSelectors reads both positions, the last value winning", () => {
  expect(storeSelectors(words("bd -C a create t -C b --db x"))).toEqual({
    directory: "b",
    selectors: ["--directory", "b", "--db", "x"],
  })
  expect(storeSelectors(words("bd create t --directory=c --global"))).toEqual({
    directory: "c",
    selectors: ["--directory", "c", "--global"],
  })
  expect(storeSelectors(words("bd create t"))).toEqual({ selectors: [] })
})

describe("readSmallRegularFile", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-small-file-"))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("reads a regular file and nothing else", () => {
    writeFileSync(join(dir, "ok.json"), "{}")
    expect(readSmallRegularFile(join(dir, "ok.json"))).toBe("{}")
    expect(readSmallRegularFile(join(dir, "missing.json"))).toBeUndefined()
    expect(readSmallRegularFile(dir)).toBeUndefined()
  })

  test("never waits on a named pipe", () => {
    execFileSync("mkfifo", [join(dir, "pipe")])
    const started = Date.now()
    expect(readSmallRegularFile(join(dir, "pipe"))).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test("refuses a file over the cap", () => {
    writeFileSync(join(dir, "cap.json"), "x".repeat(MAX_READ_BYTES))
    expect(readSmallRegularFile(join(dir, "cap.json"))?.length).toBe(MAX_READ_BYTES)
    writeFileSync(join(dir, "big.json"), "x".repeat(MAX_READ_BYTES + 1))
    expect(readSmallRegularFile(join(dir, "big.json"))).toBeUndefined()
  })
})

describe("cachedReleaseModel", () => {
  const site = (key: string): ReleaseModelSite => ({ key, cwd: "/", env: {}, dbArgs: [] })

  test("shares one in-flight read per store", async () => {
    let reads = 0
    const lookup = cachedReleaseModel(async () => {
      reads++
      await Bun.sleep(5)
      return "rc"
    })
    const values = await Promise.all([lookup(site("a"), 0), lookup(site("a"), 0), lookup(site("b"), 0)])
    expect(values).toEqual(["rc", "rc", "rc"])
    expect(reads).toBe(2)
    await lookup(site("a"), 0)
    expect(reads).toBe(2)
  })

  test("drops a failed read so a later call retries", async () => {
    let reads = 0
    const lookup = cachedReleaseModel(async () => {
      reads++
      if (reads === 1) throw new Error("bd missing")
      return reads === 2 ? undefined : "rc"
    })
    expect(await lookup(site("a"), 0)).toBeUndefined()
    expect(await lookup(site("a"), 0)).toBeUndefined()
    expect(await lookup(site("a"), 0)).toBe("rc")
    expect(reads).toBe(3)
  })
})

test("metadataIsCut reads JSON strings and objects", () => {
  expect(metadataIsCut('{"release_cut":"rc.1"}')).toBe(true)
  expect(metadataIsCut({ release_cut: "final" })).toBe(true)
  expect(metadataIsCut('{"execution_agent_type":"implementer"}')).toBe(false)
  expect(metadataIsCut(undefined)).toBe(false)
  expect(metadataIsCut("not json")).toBeUndefined()
})

describe("createSliceProblems", () => {
  const passes: Array<[string, string]> = [
    ["a sliced task", "bd create t -l rc.1,release:1.0.0"],
    ["a backlog bug", "bd create t -t bug -l release:backlog"],
    ["the --labels= form", "bd create t -t epic --labels=rc.2,release:1.0.0"],
    ["multiple -l flags", "bd create t -t feature -l rc.1 -l release:1.0.0 -l area:x"],
    ["a chore without labels", "bd create t -t chore"],
    ["a decision without labels", "bd create t -t decision"],
    ["a cut bead", `bd create "Cut 1.0.0-rc.1" --metadata '{"release_cut":"rc.1"}' -l release:1.0.0`],
    ["a final cut bead", `bd create c --metadata '{"release_cut":"final"}' -l release:1.0.0`],
    ["a child without inherited labels", "bd create t --parent p-1 --no-inherit-labels"],
    ["a child with its own slice", "bd create t --parent=p-1 --no-inherit-labels -l rc.1,release:1.0.0"],
    ["--help", "bd create --help"],
    ["-h", "bd create -h"],
    ["-h=true", "bd create t -h=true"],
    ["--help=true", "bd create t --help=true"],
    ["a markdown batch", "bd create -f batch.md"],
    ["a --file= markdown batch", "bd create --file=batch.md -t epic"],
    ["--dry-run", "bd create t --dry-run"],
    ["unreadable metadata", `bd create t --metadata '{bad'`],
    ["an unreadable metadata file", "bd create t --metadata @missing.json"],
  ]
  for (const [name, command] of passes) test(`finds no problem in ${name}`, () => expect(problems(command)).toEqual([]))

  const flagged: Array<[string, string, string]> = [
    ["a parent without --no-inherit-labels", "bd create t --parent p-1", "--no-inherit-labels"],
    ["--parent= without --no-inherit-labels", "bd create t --parent=p-1 -t chore", "--no-inherit-labels"],
    ["a task without labels", "bd create t", "a task without a parent needs its slice"],
    ["an epic without labels", "bd create t -t epic", "a epic without a parent"],
    ["an unpaired slice", "bd create t -l rc.1", "rc.1 needs a release:X.Y.Z label"],
    ["an unpaired release", "bd create t -t bug -l release:1.0.0", "needs an rc.N label"],
    ["a deprecated spelling", "bd create t -l rc1", "deprecated label rc1"],
    ["a doubled slice", "bd create t -l rc.1,rc.2,release:1.0.0", "more than one slice label"],
    ["backlog with a slice", "bd create t -l release:backlog,rc.1", "stands alone"],
    ["a cut with rc.N", `bd create c --metadata '{"release_cut":"rc.1"}' -l rc.1,release:1.0.0`, "a cut bead"],
    ["a cut without a release", `bd create c --metadata '{"release_cut":"rc.1"}'`, "needs a release:X.Y.Z"],
    ["a bad label on a chore", "bd create t -t chore -l rc.1-blocker", "deprecated"],
    ["a bad label on a child", "bd create t --parent p --no-inherit-labels -l post-rc1", "deprecated"],
    ["a zero slice", "bd create t -l rc.0,release:1.0.0", "malformed slice label rc.0"],
    ["a leading-zero slice on a chore", "bd create t -t chore -l rc.01", "malformed slice label rc.01"],
    ["a named slice on a child", "bd create t --parent p --no-inherit-labels -l rc.x", "malformed slice label rc.x"],
  ]
  for (const [name, command, expected] of flagged)
    test(`flags ${name}`, () => expect(problems(command).join("; ")).toContain(expected))

  test("reads @file metadata through the reader", () => {
    const read = (path: string) => (path === "cut.json" ? '{"release_cut":"rc.1"}' : undefined)
    expect(problems("bd create c --metadata @cut.json -l release:1.0.0", read)).toEqual([])
    expect(problems("bd create c --metadata @cut.json -l rc.1,release:1.0.0", read).join()).toContain("a cut bead")
  })
})

describe("graphPlanProblems", () => {
  test("checks root nodes only", () => {
    const plan = {
      nodes: [
        { key: "epic", type: "epic", labels: ["rc.1", "release:1.0.0"] },
        { key: "bare", title: "no labels" },
        { key: "chore", type: "chore" },
        { key: "child", parent_key: "epic" },
        { key: "existing", parent_id: "proj-1" },
        { key: "edged" },
        { key: "cut", metadata: { release_cut: "rc.1" }, labels: ["release:1.0.0"] },
        { key: "bad", type: "chore", labels: ["rc1"] },
      ],
      edges: [{ from_key: "edged", to_key: "epic", type: "parent-child" }],
    }
    const found = graphPlanProblems(plan)
    expect(found).toHaveLength(2)
    expect(found[0]).toStartWith("graph node bare:")
    expect(found[1]).toStartWith("graph node bad:")
  })

  test("a plan of another shape has no problems", () => {
    expect(graphPlanProblems(null)).toEqual([])
    expect(graphPlanProblems({ issues: [] })).toEqual([])
  })
})

describe("bdCreateSliceAdvisory", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-create-slice-"))
    mkdirSync(join(dir, ".beads"))
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ nodes: [{ key: "a", title: "A" }] }))
    writeFileSync(join(dir, "good.json"), JSON.stringify({ nodes: [{ key: "a", labels: ["release:backlog"] }] }))
    mkdirSync(join(dir, "sub"))
    writeFileSync(join(dir, "sub", "only-here.json"), JSON.stringify({ nodes: [{ key: "s", title: "S" }] }))
    execFileSync("mkfifo", [join(dir, "pipe.json")])
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const lookups: string[] = []
  const rc: ReleaseModelLookup = async (site) => {
    lookups.push(site.cwd)
    return "rc"
  }
  const decide = (command: string, lookup: ReleaseModelLookup = rc) => {
    const parsed = parse(command)
    if (parsed.unknown) throw new Error("unparsed")
    return bdCreateSliceAdvisory(parsed, dir, {}, { lookup, deadline: Date.now() + 5_000 })
  }

  test("warns in an rc ledger, names the problem and says it does not block", async () => {
    const advisory = await decide("bd create t")
    expect(advisory).toContain("release.model=rc")
    expect(advisory).toContain("a task without a parent needs its slice")
    expect(advisory).toContain("This advisory does not block the command")
  })

  test("stays silent in an opted-out ledger, or when the read fails", async () => {
    expect(await decide("bd create t", async () => "")).toBeUndefined()
    expect(await decide("bd create t", async () => "semver")).toBeUndefined()
    expect(await decide("bd create t", async () => undefined)).toBeUndefined()
  })

  test("never reads the model for a clean create", async () => {
    lookups.length = 0
    expect(await decide("bd create t -l release:backlog && bd list")).toBeUndefined()
    expect(lookups).toEqual([])
  })

  test("judges nested creates and the new alias", async () => {
    expect(await decide('echo "$(bd create t)"')).toContain("needs its slice")
    expect(await decide("bd new t -t bug")).toContain("a bug without a parent")
  })

  test("reads a graph plan relative to the command's directory", async () => {
    expect(await decide("bd create --graph plan.json")).toContain("graph node a:")
    expect(await decide("bd create --graph=good.json")).toBeUndefined()
    expect(await decide("bd create --graph missing.json")).toBeUndefined()
    expect(await decide("bd create --graph plan.json --dry-run")).toBeUndefined()
  })

  test("resolves a graph path from -C before or after the verb", async () => {
    expect(await decide("bd create --graph only-here.json -C sub")).toContain("graph node s:")
    expect(await decide("bd -C sub create --graph only-here.json")).toContain("graph node s:")
    expect(await decide("bd -C elsewhere create --graph only-here.json -C sub")).toContain("graph node s:")
    expect(await decide("bd create --graph only-here.json")).toBeUndefined()
  })

  test("a create that reads a file checks the opt-in first, and never waits on a pipe", async () => {
    let reads = 0
    const optedOut: ReleaseModelLookup = async () => {
      reads++
      return ""
    }
    expect(await decide("bd create --graph missing.json", optedOut)).toBeUndefined()
    expect(reads).toBe(1)
    expect(await decide("bd create --graph pipe.json")).toBeUndefined()
    expect(await decide("bd create t --metadata @pipe.json")).toBeUndefined()
  })

  test("keys the opt-in by the resolved store, not the spelling of its selectors", async () => {
    const keys: string[] = []
    const spy: ReleaseModelLookup = async (site) => {
      keys.push(site.key)
      return "rc"
    }
    mkdirSync(join(dir, "sub", ".beads"), { recursive: true })
    await decide("bd -C sub create t", spy)
    await decide("bd create t -C sub", spy)
    await decide("bd create t --directory=./sub/", spy)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1)
    expect(keys[0]).toEndWith(join("sub", ".beads"))
  })
})

describe("decideShell wiring", () => {
  let root = ""
  beforeAll(() => {
    root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-create-slice-shell-"))
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, ".beads", "metadata.json"), "{}")
    writeFileSync(join(root, "plan.json"), JSON.stringify({ nodes: [{ key: "a", title: "A" }] }))
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const deps = (releaseModel: ReleaseModelLookup, options = {}) =>
    gateDeps({ env: { PATH: process.env.PATH, BEADS_DIR: join(root, ".beads") }, releaseModel, options })

  test("allows a create that breaks the rules in an rc ledger, with the advisory", async () => {
    for (const command of ["bd create t --parent proj-1", "bd create t", "bd create t -l rc1", "bd create --graph plan.json"]) {
      const decision = await decideShell(command, root, deps(async () => "rc"))
      expect(decision.kind).toBe("allow")
      if (decision.kind !== "allow") continue
      // The command reaches the shell; the embedded-write runner may wrap it, never drop it.
      expect(decision.command).toContain(command)
      expect(decision.advisories.join("\n")).toContain("Release slices (release.model=rc)")
    }
    const parent = await decideShell("bd create t --parent proj-1", root, deps(async () => "rc"))
    expect(parent.kind === "allow" ? parent.advisories.join("\n") : "").toContain("--no-inherit-labels")
  })

  test("stays silent in another ledger, for a clean create and when the advisory is off", async () => {
    const silent = (decision: Awaited<ReturnType<typeof decideShell>>) =>
      decision.kind === "allow" && !decision.advisories.some((text) => text.includes("Release slices"))
    expect(silent(await decideShell("bd create t", root, deps(async () => undefined)))).toBe(true)
    expect(silent(await decideShell("bd create t -l release:backlog", root, deps(async () => "rc")))).toBe(true)
    const off = { gates: { "bd-create-slice-advisory": false } }
    expect(silent(await decideShell("bd create t", root, deps(async () => "rc", off)))).toBe(true)
  })

  test("reads the model where the write lands", async () => {
    const seen: Array<string | undefined> = []
    await decideShell(
      "bd create t",
      root,
      deps(async (site) => {
        seen.push(site.env.BEADS_DIR)
        return "rc"
      }),
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain(".beads")
  })
})
