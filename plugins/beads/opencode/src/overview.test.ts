import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  NO_CURRENT_EPIC,
  OVERVIEW_SCRIPT,
  type OverviewExec,
  type OverviewParams,
  overviewArgs,
  overviewCommandPrompt,
  overviewOutcome,
  readOverviewParams,
  runOverview,
} from "./overview.ts"

describe("readOverviewParams", () => {
  test("accepts every field", () => {
    const input: OverviewParams = { scope: "hp-42.render", type: ["task"], label: ["feature:implement", "ci"], steps: true, closed: true, stale_hours: 0.5, max_nodes: 40, prs: false, format: "json", limit: 0 }
    expect(readOverviewParams(input)).toEqual(input)
  })

  test("treats a missing input as defaults", () => {
    expect(readOverviewParams(undefined)).toEqual({})
  })

  test("refuses words that would read as flags or unknown fields", () => {
    expect(readOverviewParams({ scope: "--json" })).toBe("scope must be current, epics, all or a bead id")
    expect(readOverviewParams({ label: ["-x"] })).toBe("label must be a list of plain words")
    expect(readOverviewParams({ type: "task" })).toBe("type must be a list of plain words")
    expect(readOverviewParams({ scope: "all", extra: 1 })).toBe("unknown field extra")
    expect(readOverviewParams({ stale_hours: 0 })).toBe("stale_hours must be a positive number")
    expect(readOverviewParams({ max_nodes: 1.5 })).toBe("max_nodes must be a positive integer")
    expect(readOverviewParams({ steps: "yes" })).toBe("steps must be true or false")
    expect(readOverviewParams([])).toBe("input must be an object")
    expect(readOverviewParams({ format: "html" })).toBe("format must be compact, markdown or json")
    expect(readOverviewParams({ limit: -1 })).toBe("limit must be 0 or a positive integer")
    expect(readOverviewParams({ json: true })).toBe("unknown field json")
  })
})

describe("overviewArgs", () => {
  test("defaults to the current scope as compact JSON", () => {
    expect(overviewArgs({}, "s.py")).toEqual(["s.py", "current", "--compact"])
  })

  test("markdown asks for the map and json for the whole result", () => {
    expect(overviewArgs({ format: "markdown" }, "s.py")).toEqual(["s.py", "current", "--map"])
    expect(overviewArgs({ format: "json" }, "s.py")).toEqual(["s.py", "current", "--json"])
    expect(overviewArgs({ limit: 0 }, "s.py")).toEqual(["s.py", "current", "--compact", "--limit", "0"])
    expect(overviewArgs({ format: "markdown", limit: 3 }, "s.py")).not.toContain("--limit")
  })

  test("maps every field to its flag", () => {
    expect(
      overviewArgs({ scope: "all", type: ["task", "bug"], label: ["ci"], steps: true, closed: true, stale_hours: 3, max_nodes: 20, prs: false, format: "json" }, "s.py"),
    ).toEqual(["s.py", "all", "--type", "task", "--type", "bug", "--label", "ci", "--steps", "--closed", "--stale", "3", "--max-nodes", "20", "--no-prs", "--json"])
  })

  test("prs true or unset keeps the lookup", () => {
    expect(overviewArgs({ prs: true }, "s.py")).not.toContain("--no-prs")
  })
})

describe("overviewOutcome", () => {
  const base = { stdout: "# Beads overview\n", stderr: "", killed: false }

  test("exit 0 is the overview", () => {
    expect(overviewOutcome({ ...base, code: 0 })).toEqual({ ok: true, text: "# Beads overview\n", exitCode: 0 })
  })

  test("exit 3 is an answer listing the open epics, not a failure text", () => {
    expect(overviewOutcome({ ...base, code: NO_CURRENT_EPIC })).toEqual({ ok: false, text: "# Beads overview\n", exitCode: 3 })
  })

  test("other exits report stderr", () => {
    expect(overviewOutcome({ stdout: "", stderr: "beads overview: bd export failed\n", killed: false, code: 2 }).text).toBe(
      "beads_overview: beads overview: bd export failed",
    )
  })

  test("a timeout and a cancel are named", () => {
    expect(overviewOutcome({ ...base, code: null, killed: true }).text).toContain("did not finish within 150 s")
    expect(overviewOutcome({ ...base, code: null, killed: true }, true).text).toBe("beads_overview: cancelled")
  })

  test("a timed-out script that handled SIGTERM and exited 143 is still a timeout", () => {
    expect(overviewOutcome({ stdout: "", stderr: "", code: 143, killed: true })).toEqual({
      ok: false,
      text: "beads_overview: overview.py did not finish within 150 s",
      exitCode: null,
    })
  })
})

describe("runOverview", () => {
  test("runs python3 in the session directory with the session environment", async () => {
    const calls: Parameters<OverviewExec>[] = []
    const run: OverviewExec = async (...args) => {
      calls.push(args)
      return { stdout: "ok", stderr: "", code: 0, killed: false }
    }
    const outcome = await runOverview({ scope: "epics" }, "/repo", { BD_ACTOR: "pi/x" }, undefined, run, "s.py")
    expect(outcome.ok).toBe(true)
    expect(calls[0]?.[0]).toBe("python3")
    expect(calls[0]?.[1]).toEqual(["s.py", "epics", "--compact"])
    expect(calls[0]?.[2].cwd).toBe("/repo")
    expect(calls[0]?.[2].env).toEqual({ BD_ACTOR: "pi/x" })
  })
})

describe("overviewCommandPrompt", () => {
  test("names the tool and the Inbox rule", () => {
    const prompt = overviewCommandPrompt("epics --type task")
    expect(prompt).toContain("`beads_overview`")
    expect(prompt).toContain("Arguments: epics --type task")
    expect(prompt).toContain("Beads overview · <repo>")
    expect(prompt).toContain("write the user a short summary")
    expect(prompt).toContain("`--map` sets `format: \"markdown\"`")
  })

  test("with no arguments uses the current scope", () => {
    expect(overviewCommandPrompt("  ")).toContain("default scope (current)")
  })

  test("takes flag values before the scope, so `--type task` is not read as scope `task`", () => {
    const prompt = overviewCommandPrompt("--type task")
    expect(prompt).toContain("Take the flags and their values first")
    expect(prompt).toContain("not a flag or a flag's value is `scope`; with none left, use `current`")
    expect(prompt).not.toContain("first word that is not a flag")
  })
})

test("the shipped script sits where the bundles look for it", () => {
  expect(existsSync(OVERVIEW_SCRIPT)).toBe(true)
})
