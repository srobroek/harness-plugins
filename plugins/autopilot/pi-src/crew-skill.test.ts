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

// Invariant: a Crew run is never armed, so every artifact only an armed pi run
// can produce (the export manifest hash, the plugin journal, the plugin merge
// and status calls) is out of reach. The Crew form may name them only in its
// one "Do not use these pi-only tools" sentence; every step uses Crew evidence.
const PI_ONLY = ["autopilot_export_review", "manifest", "autopilot_log", "autopilot_merge", "autopilot_status"]

test("Crew form names pi-only artifacts only in its do-not-use list", () => {
  const flat = crew.replace(/\s+/g, " ")
  const banned = flat.match(/Do not use these pi-only tools under Crew: [^.]*\./)
  expect(banned).not.toBeNull()
  for (const name of PI_ONLY) expect(banned?.[0]).toContain(name)
  const rest = flat.replace(banned?.[0] ?? "", "")
  for (const name of PI_ONLY) expect(rest).not.toContain(name)
})

test("Crew review and merge rest on the exact PR head, not a manifest hash", () => {
  const review = crew.slice(crew.indexOf("6. Review:"), crew.indexOf("7. Merge:")).replace(/\s+/g, " ")
  expect(review).toContain("headRefOid")
  expect(review).toContain("`VERDICT: APPROVE <sha>`")
  expect(review).toContain("full 40-character head SHA")
  const merge = crew.slice(crew.indexOf("7. Merge:"), crew.indexOf("8. Stop:")).replace(/\s+/g, " ")
  expect(merge).toContain("`expectHeadSha`")
  expect(merge).toContain("`requireApproval`")
})

test("the armed-run export and merge rules say they are pi-only", () => {
  const flat = skill.replace(/\s+/g, " ")
  expect(flat).toContain("In an armed pi run, before you spawn a reviewer for a round, call `autopilot_export_review(")
  expect(flat).toContain("In an armed pi run, merge only through `autopilot_merge(")
})

test("both README tables map the export hash to the head-SHA verdict", () => {
  for (const path of ["../README.md", "../pi/README.md"]) {
    const readme = readFileSync(new URL(path, import.meta.url), "utf8")
    const row = readme.split("\n").find((line) => line.startsWith("| `autopilot_export_review` manifest hash |"))
    expect(row).toContain("`VERDICT: APPROVE <sha>`")
  }
})
