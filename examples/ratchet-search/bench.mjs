// The frozen benchmark harness. Ratchet runs it once per case (RATCHET_CASE) and rep. It prints
// METRIC lines for the work done and the memory used, and a GATE line: the result checksum must equal
// the reference, so a change that is faster but wrong is rejected. `wall_s` is recorded by the runner.
import { readFileSync } from "node:fs"
import { runQueries } from "./src/batch.mjs"
import { ALL_WORKLOADS, build, checksum, WORKLOADS } from "./workloads.mjs"

const id = process.env.RATCHET_CASE && process.env.RATCHET_CASE !== "default" ? process.env.RATCHET_CASE : WORKLOADS[0].id
const workload = ALL_WORKLOADS.find((w) => w.id === id)
if (!workload) {
  console.error(`unknown case ${id}`)
  process.exit(2)
}
const { docs, queries } = build(workload)
const stats = { ops: 0, mem: 0 }
const results = runQueries(docs, queries, stats)
const expected = JSON.parse(readFileSync(new URL("./expected.json", import.meta.url), "utf8"))[id]
console.log(`METRIC ops=${stats.ops / 1000}`)
console.log(`METRIC mem_units=${stats.mem}`)
console.log(`GATE checksum_ok=${checksum(results) === expected ? "pass" : "fail"}`)
