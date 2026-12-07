import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const skill = readFileSync(new URL("../pi/skills/autopilot/SKILL.md", import.meta.url), "utf8")
const crew = skill.slice(skill.indexOf("## Under Kiro Crew"), skill.indexOf("\n## ", skill.indexOf("## Under Kiro Crew") + 1))

test("Crew lanes need a bound session; no ledger lane for an unbound spawn_run child", () => {
  const lanes = crew.slice(crew.indexOf("3. Lanes:"), crew.indexOf("4. Patrol:"))
  expect(lanes).toContain("a write lane needs a bound session")
  expect(lanes).toContain("Never create a work-ledger")
  expect(lanes).toContain("Without `session_create`, do not start the run")
  expect(lanes).not.toContain("record it on the item yourself")
})

test("both README tables drop the unbound spawn_run lane", () => {
  for (const path of ["../README.md", "../pi/README.md"]) {
    const readme = readFileSync(new URL(path, import.meta.url), "utf8")
    const row = readme.split("\n").find((line) => line.startsWith("| `subagent` write lanes |"))
    expect(row).toContain("without `session_create` the run does not start")
    expect(row).not.toContain("recorded on the item by the conductor")
  }
})

// Invariant: a lane is bound to its item before it is seeded, so the item
// exists before the lane's PR does. A PR bar at create time is only for a PR
// that already exists; a new PR gets a provisional bar, promoted later.
test("Crew goal step never waits for a lane's PR before creating its item", () => {
  const goal = crew.slice(crew.indexOf("2. Goal:"), crew.indexOf("3. Lanes:")).replace(/\s+/g, " ")
  expect(goal).not.toContain("create the item once the lane has opened its PR")
  expect(goal).toContain("only for a PR that already exists")
  expect(goal).toContain("`human_approval` bar")
  expect(goal).toContain('`action: "accept"`')
})

// Invariant: monitor_start is create-only and bind may already have armed the
// patrol, so every patrol step reads bind's patrol= result first.
test("Crew patrol honours bind's patrol= result before monitor_start", () => {
  const patrol = crew.slice(crew.indexOf("4. Patrol:"), crew.indexOf("5. Journal:")).replace(/\s+/g, " ")
  expect(patrol).toContain("patrol=")
  expect(patrol).toContain("monitor_update")
  expect(patrol).toContain("create-only")
  expect(patrol).not.toMatch(/^4\. Patrol: `monitor_start`/)
})

test("both README tables arm the patrol only when bind reports none", () => {
  for (const path of ["../README.md", "../pi/README.md"]) {
    const readme = readFileSync(new URL(path, import.meta.url), "utf8")
    const row = readme.split("\n").find((line) => line.startsWith("| 4-minute tick |"))
    expect(row).toContain("patrol=")
    expect(row).toContain("monitor_update")
  }
})
