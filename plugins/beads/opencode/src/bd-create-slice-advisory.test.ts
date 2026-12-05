import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { resolveBdTargets } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { parse } from "@srobroek/opencode-lib/beads-shell"
import {
  bdCreateSliceAdvisory,
  cachedReleaseModel,
  createSliceProblems,
  LOOKUP_TIMEOUT_MS,
  metadataIsCut,
  type ReleaseModelLookup,
  type ReleaseModelSite,
  readCreateArgs,
} from "./bd-create-slice-advisory.ts"
import { decideShell } from "./shell-gates.ts"
import { gateDeps } from "./test-support.ts"

/** The words after `bd`, globals and verb included. */
const words = (command: string) => {
  const parsed = parse(command)
  if (parsed.unknown) throw new Error("unparsed")
  return (parsed.commands[0]?.argv ?? []).slice(1)
}
const problems = (command: string) => createSliceProblems(words(command))

describe("readCreateArgs", () => {
  test("reads every labels form and keeps the last type and parent", () => {
    const shape = readCreateArgs(words("bd create t -l rc.1 --labels=release:1.0.0 -l foo -l=a,b -t bug --parent=p-1"))
    expect(shape.labels).toEqual(["rc.1", "release:1.0.0", "foo", "a", "b"])
    expect(shape.type).toBe("bug")
    expect(shape.parent).toBe("p-1")
    expect(shape.noInheritLabels).toBe(false)
    expect(shape.bundled).toBe(false)
  })

  test("reads --label and splits CSV values as bd does", () => {
    const shape = readCreateArgs(words("bd create t --label a -l 'b, ,a' --labels=c,b"))
    expect(shape.labels).toEqual(["a", "b", "c"])
    expect(shape.csvQuoted).toBe(false)
    expect(readCreateArgs(words(`bd create t -l '"a,b",c'`)).csvQuoted).toBe(true)
    expect(readCreateArgs(words("bd create t -l 'a\\b'")).csvQuoted).toBe(true)
    // bd reads only the first CSV record and trims Go whitespace (U+0085 included); such values are skipped.
    expect(readCreateArgs(words("bd create t --labels 'rc.1,release:1.2.3\nrc.2'")).csvQuoted).toBe(true)
    expect(readCreateArgs(words("bd create t --labels '\u0085rc.1,release:1.2.3'")).csvQuoted).toBe(true)
  })

  test("marks short-flag bundles and attached values instead of parsing them", () => {
    for (const command of [
      "bd create t -qlrelease:backlog",
      "bd create t -qfbatch.md",
      "bd create t -lrc.1",
      "bd -qv create t",
    ]) {
      const shape = readCreateArgs(words(command))
      expect(shape.bundled).toBe(true)
      expect(shape.labels).toEqual([])
      expect(shape.file).toBeUndefined()
    }
  })

  test("defaults to a task, maps aliases and skips flag values", () => {
    expect(readCreateArgs(words("bd create t")).type).toBe("task")
    expect(readCreateArgs(words("bd create t --type feat")).type).toBe("feature")
    expect(readCreateArgs(words("bd create t -d --parent")).parent).toBeUndefined()
    expect(readCreateArgs(words("bd create t -- --parent x")).parent).toBeUndefined()
    expect(readCreateArgs(words("bd create t --no-inherit-labels=false --parent x")).noInheritLabels).toBe(false)
  })

  test("reads explicit values on boolean flags, before or after the verb", () => {
    expect(readCreateArgs(words("bd create t -h=true")).help).toBe(true)
    expect(readCreateArgs(words("bd create t --help=true")).help).toBe(true)
    expect(readCreateArgs(words("bd create t -h=false")).help).toBe(false)
    expect(readCreateArgs(words("bd create t --dry-run=1")).dryRun).toBe(true)
    expect(readCreateArgs(words("bd --help=true create t")).help).toBe(true)
    expect(readCreateArgs(words("bd -h create t")).help).toBe(true)
  })

  test("reads store selectors from both positions, the last value winning", () => {
    const shape = readCreateArgs(words("bd -C a create t -C b --db x"))
    expect(shape.selectors).toEqual(["--directory", "b", "--db", "x"])
    expect(shape.directory).toBe("b")
    expect(readCreateArgs(words("bd --database=n create t --directory=c --global")).selectors).toEqual([
      "--directory",
      "c",
      "--database",
      "n",
      "--global",
    ])
    expect(readCreateArgs(words("bd create t")).selectors).toEqual([])
  })

  test("a flag value is never taken for a selector", () => {
    expect(readCreateArgs(words("bd create t --description --global")).selectors).toEqual([])
    expect(readCreateArgs(words("bd create t -d --db -t chore")).selectors).toEqual([])
    expect(readCreateArgs(words("bd --actor -C create t")).selectors).toEqual([])
    expect(readCreateArgs(words("bd create t --title -C --notes --directory")).directory).toBeUndefined()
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
    ["the hidden --label alias", "bd create t --label release:backlog"],
    ["the --label= alias form", "bd create t --label=rc.1 --label=release:1.0.0"],
    ["repeated identical slice labels, deduped as bd does", "bd create t -l rc.1 -l rc.1 -l release:3.0.0"],
    ["spaces and empty CSV entries", "bd create t -l ' rc.1 , ,release:3.0.0 '"],
    ["a quoted CSV field, which bd may unquote", `bd create t -l '"rc.1,rc.2",release:3.0.0'`],
    ["a backslash in a label value", "bd create t -l 'rc\\.1'"],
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
    ["--help=true before the verb", "bd --help=true create t"],
    ["-h before the verb", "bd -h create t"],
    ["--dry-run", "bd create t --dry-run"],
    ["a markdown batch", "bd create -f batch.md"],
    ["a --file= markdown batch", "bd create --file=batch.md -t epic"],
    ["a graph plan, which is not read", "bd create --graph plan.json"],
    ["a --graph= plan", "bd create --graph=plan.json"],
    ["@file metadata, which is not read", "bd create t --metadata @cut.json"],
    ["unreadable metadata", `bd create t --metadata '{bad'`],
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
    // The advisory shares preflight's grammar on purpose: one label set is valid everywhere.
    ["a slice above the 9999 cap", "bd create t -l rc.10000,release:1.0.0", "malformed slice label rc.10000"],
    ["a version component over six digits", "bd create t -l rc.1,release:1000000.0.0", "malformed release label release:1000000.0.0"],
    ["a task whose description looks like a selector", "bd create t --description --global", "needs its slice"],
    ["an unpaired slice through --label", "bd create t --label rc.1", "rc.1 needs a release:X.Y.Z label"],
    ["two distinct slices across repeated flags", "bd create t -l rc.1 -l rc.2 -l release:3.0.0", "more than one slice label"],
  ]
  for (const [name, command, expected] of flagged)
    test(`flags ${name}`, () => expect(problems(command).join("; ")).toContain(expected))
})

describe("bdCreateSliceAdvisory", () => {
  let dir = ""
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-create-slice-")))
    mkdirSync(join(dir, ".beads"))
    mkdirSync(join(dir, "sub", ".beads"), { recursive: true })
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const keys: string[] = []
  const rc: ReleaseModelLookup = async (site) => {
    keys.push(site.key)
    return "rc"
  }
  const store = () => join(dir, ".beads")
  const decide = (
    command: string,
    lookup: ReleaseModelLookup = rc,
    env: NodeJS.ProcessEnv = { BEADS_DIR: store() },
  ) => bdCreateSliceAdvisory(command, env, { targets: resolveBdTargets(command, dir, env), lookup, deadline: Date.now() + 5_000 })

  test("warns in an rc ledger, names the problem and says it does not block", async () => {
    const advisory = await decide("bd create t")
    expect(advisory).toContain("release.model=rc")
    expect(advisory).toContain("a task without a parent needs its slice")
    expect(advisory).toContain("This advisory does not block the command")
  })

  test("reads the opt-in at the store the write planner verified, and nowhere else", async () => {
    keys.length = 0
    const seen: ReleaseModelSite[] = []
    await decide("bd create t", async (site) => {
      seen.push(site)
      return "rc"
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.key).toBe(store())
    expect(seen[0]?.env.BEADS_DIR).toBe(store())
    expect(seen[0]?.dbArgs).toEqual([])
  })

  test("stays silent in an opted-out ledger, or when the read fails or rejects", async () => {
    expect(await decide("bd create t", async () => "")).toBeUndefined()
    expect(await decide("bd create t", async () => "semver")).toBeUndefined()
    expect(await decide("bd create t", async () => undefined)).toBeUndefined()
    expect(await decide("bd create t", () => Promise.reject(new Error("bd missing")))).toBeUndefined()
  })

  test("two stores with stalled reads share one deadline", async () => {
    const started = Date.now()
    const asked: string[] = []
    const stalled: ReleaseModelLookup = (site) => {
      asked.push(site.key)
      return new Promise(() => {})
    }
    expect(await decide("bd create a; bd -C sub create b; bd create c", stalled)).toBeUndefined()
    const waited = Date.now() - started
    expect(waited).toBeLessThan(LOOKUP_TIMEOUT_MS + 500)
    // The second store's read never starts: the shared deadline has passed.
    expect(asked).toEqual([join(dir, ".beads")])
    // Control: with fast reads, the same command does read two distinct stores.
    keys.length = 0
    await decide("bd create a; bd -C sub create b; bd create c")
    expect(keys).toEqual([join(dir, ".beads"), join(dir, "sub", ".beads")])
  })

  test("gives up on a slow read after its own timeout", async () => {
    const started = Date.now()
    expect(await decide("bd create t", () => new Promise(() => {}))).toBeUndefined()
    const waited = Date.now() - started
    expect(waited).toBeGreaterThanOrEqual(LOOKUP_TIMEOUT_MS - 50)
    expect(waited).toBeLessThan(LOOKUP_TIMEOUT_MS + 1_000)
  })

  test("never reads the model for a clean create, a graph plan or @file metadata", async () => {
    keys.length = 0
    expect(await decide("bd create t -l release:backlog && bd list")).toBeUndefined()
    expect(await decide("bd create --graph plan.json")).toBeUndefined()
    expect(await decide("bd create t --metadata @cut.json")).toBeUndefined()
    expect(keys).toEqual([])
  })

  test("an opted-out ledger costs one cached config read, however many creates it sees", async () => {
    let reads = 0
    const lookup = cachedReleaseModel(async () => {
      reads++
      return ""
    })
    expect(await decide("bd create a; bd create b -t epic; bd create c --parent p", lookup)).toBeUndefined()
    expect(await decide("bd create d -l rc1", lookup)).toBeUndefined()
    expect(await decide("bd new e -t bug", lookup)).toBeUndefined()
    expect(reads).toBe(1)
  })

  test("reads the new alias and single-quoted or plain double-quoted words", async () => {
    expect(await decide("bd new t -t bug")).toContain("a bug without a parent")
    expect(await decide(`bd create 'a $title' -l 'rc.1'`)).toContain("rc.1 needs a release:X.Y.Z label")
    expect(await decide(`bd create "a title" -t "epic"`)).toContain("a epic without a parent")
  })

  // Each skip: the create breaks a rule, the ledger is rc, and still no advisory and no read.
  const skips: Array<[string, string]> = [
    ["no verified planner target: a nested create", 'echo "$(bd create t)"'],
    ["no verified planner target: a create behind a launcher", "env bd create t"],
    ["no verified planner target: --global", "bd --global create t"],
    ["no verified planner target: --database", "bd --database other create t"],
    ["a store selector after the verb", "bd create t -C sub"],
    ["a --db after the verb", "bd create t --db missing/.beads"],
    ["a short-flag bundle", "bd create t -qlrelease:backlog"],
    ["a short-flag bundle with a file", "bd create t -qfbatch.md"],
    ["an attached short value", "bd create t -lrc.1"],
    ["an unquoted parameter", "bd create $TITLE"],
    ["a double-quoted parameter", 'bd create "$TITLE" -t epic'],
    ["a braced parameter", "bd create t -l $" + "{LABELS}"],
    ["a command substitution", "bd create t -l $(echo rc.1)"],
    ["a backtick", "bd create t -l `echo rc.1`"],
    ["a glob", "bd create t -l rc.*"],
    ["a question-mark glob", "bd create t -l rc.?"],
    ["a bracket glob", "bd create t -l rc.[12]"],
    ["a tilde", "bd create ~/t"],
    ["a brace expansion", "bd create t -l {rc.1,rc.2}"],
    ["a quoted CSV label field", `bd create t -l '"rc.1,x"'`],
  ]
  for (const [name, command] of skips)
    test(`skips ${name}`, async () => {
      keys.length = 0
      expect(await decide(command)).toBeUndefined()
      expect(keys).toEqual([])
    })

  test("skips a create with no ledger in reach, without discovering one", async () => {
    const bare = realpathSync(mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-create-slice-bare-")))
    try {
      keys.length = 0
      const command = "bd create t"
      const targets = resolveBdTargets(command, bare, {})
      expect(await bdCreateSliceAdvisory(command, {}, { targets, lookup: rc, deadline: Date.now() + 5_000 })).toBeUndefined()
      expect(keys).toEqual([])
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  })

  test("gets no planner target without a write plan, so it stays silent", async () => {
    keys.length = 0
    const empty = resolveBdTargets("true", dir, { BEADS_DIR: store() })
    expect(await bdCreateSliceAdvisory("bd create t", { BEADS_DIR: store() }, { targets: empty, lookup: rc, deadline: Date.now() + 5_000 })).toBeUndefined()
    expect(keys).toEqual([])
  })
})

describe("decideShell wiring", () => {
  let root = ""
  beforeAll(() => {
    root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "beads-create-slice-shell-"))
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, ".beads", "metadata.json"), "{}")
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const runner = { interpreter: "/opt/bun", script: "/opt/beads/src/bd-embedded-write-runner.ts" }
  const deps = (releaseModel: ReleaseModelLookup, overrides: Parameters<typeof gateDeps>[0] = {}) =>
    gateDeps({ env: { PATH: process.env.PATH, BEADS_DIR: join(root, ".beads") }, releaseModel, ...overrides })

  test("allows a create that breaks the rules in an rc ledger, with the advisory", async () => {
    for (const command of ["bd create t --parent proj-1", "bd create t", "bd create t -l rc1"]) {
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

  test("a rejecting lookup drops the advisory and the create still reaches the write lock's runner", async () => {
    let runnerLookups = 0
    const decision = await decideShell(
      "bd create t",
      root,
      deps(() => Promise.reject(new Error("bd config get failed")), {
        runnerLookup: () => {
          runnerLookups++
          return runner
        },
      }),
    )
    expect(runnerLookups).toBe(1)
    expect(decision.kind).toBe("allow")
    if (decision.kind !== "allow") return
    expect(decision.command).toContain(runner.script)
    expect(decision.advisories.some((text) => text.includes("Release slices"))).toBe(false)
  })

  test("the write lock decides the same with the advisory on or off", async () => {
    const on = await decideShell("bd create t", root, deps(async () => "rc"))
    const off = await decideShell(
      "bd create t",
      root,
      deps(async () => "rc", { options: { gates: { "bd-create-slice-advisory": false } } }),
    )
    expect(on.kind === "allow" && off.kind === "allow" ? on.command : "on").toBe(
      off.kind === "allow" ? off.command : "off",
    )
  })

  test("stays silent in another ledger, for a clean create and when the advisory is off", async () => {
    const silent = (decision: Awaited<ReturnType<typeof decideShell>>) =>
      decision.kind === "allow" && !decision.advisories.some((text) => text.includes("Release slices"))
    expect(silent(await decideShell("bd create t", root, deps(async () => undefined)))).toBe(true)
    expect(silent(await decideShell("bd create t -l release:backlog", root, deps(async () => "rc")))).toBe(true)
    const off = { options: { gates: { "bd-create-slice-advisory": false } } }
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
