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
