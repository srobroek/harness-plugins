// Harness: one execution per (case, rep). Ratchet sets RATCHET_CASE and RATCHET_OUT.
// It writes one row to $RATCHET_OUT/results.jsonl, and a trace for train cases when asked.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CASES } from "./cases.mjs"
import { grade } from "./grader.mjs"
import { ask } from "./model.mjs"

const testCase = CASES.find((c) => c.id === process.env.RATCHET_CASE)
if (!testCase) {
  console.error(`unknown case ${process.env.RATCHET_CASE}`)
  process.exit(2)
}
const prompt = readFileSync(new URL("./src/prompt.txt", import.meta.url), "utf8")
const reply = ask(prompt, testCase)
const graded = grade(reply.text, testCase)
const out = process.env.RATCHET_OUT
mkdirSync(out, { recursive: true })
const row = {
  case: testCase.id,
  rep: Number(process.env.RATCHET_REP),
  metrics: { pass: graded.pass, cost_usd: reply.cost_usd, latency_s: reply.latency_s },
  gates: { schema_valid: graded.schema_valid },
  model: "fake/deterministic",
  usage: reply.usage,
  cost_usd: reply.cost_usd,
  status: "ok",
}
writeFileSync(join(out, "results.jsonl"), `${JSON.stringify(row)}\n`)
if (process.env.RATCHET_TRACE === "1") {
  writeFileSync(join(out, "trace.json"), JSON.stringify([{ role: "user", content: testCase.question }, { role: "assistant", content: reply.text }]))
}
