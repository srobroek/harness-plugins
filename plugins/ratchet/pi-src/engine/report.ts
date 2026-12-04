/**
 * Status table and report (spec: Report). Pure: builds markdown from the recorded run. The caller
 * passes every number, so the same input always gives the same text.
 */

export type TargetDelta = {
  name: string
  verdict: "up" | "down" | "flat"
  /** Oriented difference against the reference, positive is better. */
  delta: number
  lower: number | null
  upper: number | null
}

export type GuardUse = { name: string; used: number; limit: number }

export type RoundRecord = {
  n: number
  variant: string
  sha: string
  ref: string
  summary: string
  reason: string
  decision: "keep" | "revert" | "refused"
  /** Full reasons. They may reveal the test split, so they never go to the analyzer. */
  reasons: string[]
  /** The reasons with test-derived text replaced by `not kept`. */
  redacted: string[]
  targets: TargetDelta[]
  guards: GuardUse[]
  spendUsd: number
  /** Reruns that happened before the final decision. */
  reruns: number
  diffFiles: string[]
  linesAdded: number
  linesRemoved: number
  finishedAtMs: number
}

export type StallClass = "artifact_gap" | "grader" | "harness" | "structural" | "variance"

export type ResultSummary = {
  /** Where the deltas were measured: the test split, or all cases when there is no split. */
  scope: "test" | "all"
  targets: TargetDelta[]
}

/** One member of the trade-off table: its targets against the baseline, with the intervals when there are any. */
export type FrontierRow = {
  id: string
  variant: string
  sha: string
  branch: string
  round: number
  targets: TargetDelta[]
  suggested: boolean
  picked: boolean
  /** The estimate is stale: the member is kept for recovery only and cannot be picked or published. */
  stale?: boolean
}

export type FrontierReport = {
  cap: number
  parent: string
  remeasureEvery: number
  /** Scope of the estimates: the test split, or all cases. */
  scope: "test" | "all"
  members: FrontierRow[]
  retired: { id: string; variant: string; reason: string }[]
  /** The channel that answered the pick, or null when nobody picked. */
  pick: { id: string; channel: string } | null
  /** Why nobody picked, when the user was asked or could not be. */
  pickNote: string | null
  /** Why members were not re-measured before finish. */
  remeasureNote: string | null
}

export type ReportInput = {
  run: string
  goal: string
  branch: string
  policy: string
  preset: string
  reps: number
  intervals: boolean
  level: number
  interleave: boolean
  caseCount: number
  split: { train: number; test: number } | null
  /** Smallest detectable change per target, from the pilot, when known. */
  mde: Record<string, number> | null
  metrics: { name: string; role: string; direction: string; budget?: string }[]
  baselineSha: string
  bestVariant: string
  bestSha: string
  rounds: RoundRecord[]
  result: ResultSummary | null
  finalResult: ResultSummary | null
  /** What happened to the independent `final_cases` estimate. Absent when none were configured. */
  finalStatus?: { state: "measured" | "inconclusive" | "skipped"; note: string }
  /** What finish did or could not do outwardly: the pull request, a skipped or failed step. */
  notes?: string[]
  stalls: { classification: StallClass; atRound: number }[]
  stopped: { rule: string; detail: string }[]
  overshootUsd: number
  spendUsd: number
  paused: boolean
  elapsedMs: number
  /** Set under the `frontier` policy. */
  frontier?: FrontierReport
}

const fmt = (x: number | null, digits = 4): string => (x === null || !Number.isFinite(x) ? "n/a" : Number(x.toPrecision(digits)).toString())

const delta = (t: TargetDelta): string => {
  const sign = t.delta > 0 ? "+" : ""
  const ci = t.lower !== null && t.upper !== null ? ` [${fmt(t.lower, 3)}, ${fmt(t.upper, 3)}]` : ""
  return `${t.name} ${sign}${fmt(t.delta, 3)}${ci} ${t.verdict}`
}

/** Regressions are named apart from noise; any regressing target keeps the no-merge warning, whatever else improved. */
function verdictLines(targets: readonly TargetDelta[], subject: string): string[] {
  const down = targets.filter((t) => t.verdict === "down")
  if (down.length > 0) return ["", `${subject} regressed on ${down.map((t) => t.name).join(", ")}. The report does not recommend merging it.`]
  if (targets.length > 0 && targets.every((t) => t.verdict !== "up")) return ["", `${subject} is within noise. The report does not recommend merging it.`]
  return []
}

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ")

function roundTable(rounds: readonly RoundRecord[]): string[] {
  const rows = rounds.map((r) => {
    const guards = r.guards.map((g) => `${g.name} ${Math.round(g.used * 100)}%`).join(", ") || "none"
    const note = r.reruns > 0 ? ` (after ${r.reruns} rerun${r.reruns === 1 ? "" : "s"})` : ""
    return `| ${r.n} | ${r.variant} | ${cell(r.summary)} | ${r.decision}${note} | ${cell(r.targets.map(delta).join("; ") || "none")} | ${cell(guards)} | ${r.spendUsd.toFixed(4)} |`
  })
  return ["| Round | Variant | Change | Decision | Target deltas | Guard budget used | Spend USD |", "| --- | --- | --- | --- | --- | --- | --- |", ...rows]
}

function frontierRecommendation(f: FrontierReport): string[] {
  const suggested = f.members.find((m) => m.suggested)
  const picked = f.members.find((m) => m.picked)
  const only = f.members.length === 1 && f.members[0]?.id === "m0"
  if (only) return ["No candidate joined the frontier. The baseline is the only member; do not merge the run branch."]
  const out = [`The frontier holds ${f.members.length} member${f.members.length === 1 ? "" : "s"}. The suggested member (the knee) is ${suggested?.id ?? "none"}.`]
  if (picked) out.push(`The user picked ${picked.id} through ${f.pick?.channel ?? "the approval channel"}; the run branch points at it.`)
  else out.push(`No member was picked${f.pickNote ? ` (${f.pickNote})` : ""}. The run branch points at the suggested member.`)
  return out
}

function frontierSection(f: FrontierReport): string[] {
  const names = f.members[0]?.targets.map((t) => t.name) ?? []
  const lines = ["## Frontier trade-off", "", `Policy settings: cap ${f.cap}, parent ${f.parent}, re-measure every ${f.remeasureEvery} rounds. Target deltas against the initial baseline measurement (a member that was re-measured shows its change since then) on ${f.scope === "test" ? "the test split" : "all cases"}, from the latest measurement of each member.`, ""]
  lines.push(`| Member | Variant | Branch | ${names.join(" | ")} | Note |`, `| --- | --- | --- | ${names.map(() => "---").join(" | ")} | --- |`)
  for (const m of f.members) {
    const note = [m.suggested ? "knee" : "", m.picked ? "picked" : "", m.stale ? "stale — recovery only" : ""].filter(Boolean).join(", ")
    lines.push(`| ${m.id} | ${m.variant} | \`${m.branch}\` | ${m.targets.map((t) => cell(delta(t).slice(t.name.length + 1))).join(" | ")} | ${note} |`)
  }
  if (f.retired.length > 0) lines.push("", `Left the frontier: ${f.retired.map((r) => `${r.id} (${r.variant}, ${r.reason})`).join("; ")}.`)
  if (f.remeasureNote) lines.push("", `Members were not re-measured before finish: ${f.remeasureNote}.`)
  return lines
}

/** `status.md`: the round table and the state of the run, rewritten after each gate. */
export function buildStatusMd(input: ReportInput): string {
  const kept = input.rounds.filter((r) => r.decision === "keep").length
  const lines = [
    `# Ratchet status: ${input.run}`,
    "",
    `- Goal: ${input.goal || "(none)"}`,
    `- Best: ${input.bestVariant} (${input.bestSha.slice(0, 10)})`,
    `- Rounds: ${input.rounds.length}, kept ${kept}, reverted ${input.rounds.length - kept}`,
    `- Spend: ${input.spendUsd.toFixed(4)} USD`,
    `- State: ${input.stopped.length > 0 ? `stopped by ${input.stopped.map((s) => s.rule).join(", ")}` : input.paused ? "paused" : "running"}`,
    "",
    ...roundTable(input.rounds),
    "",
  ]
  return lines.join("\n")
}

/** `report.md`, written at finish. */
export function buildReportMd(input: ReportInput): string {
  const kept = input.rounds.filter((r) => r.decision === "keep")
  const reverted = input.rounds.filter((r) => r.decision !== "keep")
  const lines: string[] = [`# Ratchet report: ${input.run}`, "", `Goal: ${input.goal || "(none)"}`, `Branch: ${input.branch}`, ""]

  lines.push("## Status table", "", ...roundTable(input.rounds), "")

  lines.push("## Recommended result", "")
  if (input.frontier) lines.push(...frontierRecommendation(input.frontier))
  else if (kept.length === 0) lines.push(`No round was kept. The best variant is the baseline (${input.baselineSha.slice(0, 10)}); do not merge the run branch.`)
  else lines.push(`The best variant is ${input.bestVariant} (${input.bestSha.slice(0, 10)}) after ${kept.length} kept change${kept.length === 1 ? "" : "s"}.`)
  lines.push("")

  if (input.frontier) lines.push(...frontierSection(input.frontier), "")

  lines.push("## Result against the baseline", "")
  if (input.result === null) lines.push("No result was measured against the baseline.")
  else {
    lines.push(`Measured on ${input.result.scope === "test" ? "the test split" : "all cases"}:`, "")
    for (const t of input.result.targets) lines.push(`- ${delta(t)}`)
    lines.push(...verdictLines(input.result.targets, "The result"))
  }
  if (input.finalResult) {
    lines.push("", "Independent estimate on `final_cases`:", "")
    for (const t of input.finalResult.targets) lines.push(`- ${delta(t)}`)
    lines.push(...verdictLines(input.finalResult.targets, "The independent estimate on `final_cases`"))
  } else if (input.finalStatus && input.finalStatus.state !== "measured") {
    lines.push("", `Independent estimate on \`final_cases\`: ${input.finalStatus.state}. ${input.finalStatus.note}`)
    if (input.finalStatus.state === "inconclusive") lines.push("", "The independent estimate is inconclusive. The report does not recommend merging until it is measured completely.")
  }
  if (input.notes && input.notes.length > 0) lines.push("", "## Finish notes", "", ...input.notes.map((n) => `- ${n}`))
  lines.push("")

  lines.push("## Measurement settings and limits", "")
  lines.push(`- Policy: ${input.policy}, rigor preset ${input.preset}`)
  lines.push(`- Reps per case: ${input.reps}, cases: ${input.caseCount}`)
  lines.push(
    `- Split: ${input.split ? `${input.split.train} train, ${input.split.test} test` : "none (the run was not split; all cases decide)"}`,
  )
  lines.push(`- Intervals: ${input.intervals ? `${Math.round(input.level * 100)}%` : "off, point estimates with a minimum effect"}`)
  lines.push(`- Interleaving: ${input.interleave ? "on" : "off"}`)
  if (input.mde) lines.push(`- Smallest detectable change: ${Object.entries(input.mde).map(([k, v]) => `${k} ${fmt(v, 3)}`).join(", ")}`)
  if (!input.intervals) lines.push("- With intervals off, a kept change may be noise.")
  lines.push(
    "- Error control holds per round, not per run. Over 20 rounds at 5%, about one false keep is expected.",
  )
  const reran = input.rounds.filter((r) => r.reruns > 0)
  if (reran.length > 0)
    lines.push(`- Reruns: ${reran.map((r) => `round ${r.n}${r.decision === "keep" ? " (a keep after a rerun is a second look at the same data)" : ""}`).join(", ")}`)
  if (input.stopped.length > 0) lines.push(`- Stopped by: ${input.stopped.map((s) => `${s.rule} (${s.detail})`).join("; ")}`)
  if (input.overshootUsd > 0) lines.push(`- Spend overshoot: ${input.overshootUsd.toFixed(4)} USD above the limit`)
  lines.push(`- Total spend: ${input.spendUsd.toFixed(4)} USD`)
  lines.push("")

  lines.push("## What else was tried", "")
  if (reverted.length === 0) lines.push("No round was reverted.")
  for (const r of reverted) lines.push(`- Round ${r.n} (${cell(r.summary)}): ${r.decision}, ${r.reasons.join("; ") || "no reason"}. Ref: \`${r.ref}\``)
  lines.push("")

  lines.push("## Diff size per kept change", "")
  if (kept.length === 0) lines.push("No kept change.")
  for (const r of kept) lines.push(`- Round ${r.n}: ${r.diffFiles.length} file${r.diffFiles.length === 1 ? "" : "s"}, +${r.linesAdded} -${r.linesRemoved}. Ref: \`${r.ref}\``)
  lines.push("")

  lines.push("## Failure classification", "")
  if (input.stalls.length === 0) lines.push("No stall was classified.")
  for (const s of input.stalls) lines.push(`- After round ${s.atRound}: ${s.classification}`)
  lines.push("")
  return lines.join("\n")
}
