/**
 * Result rows, error rows and per-case means (spec: Measurement contract). Pure: callers pass text
 * and receive values, and no function here reads a file or the clock.
 */

import { stableMean } from "./numeric.ts"

export type Slot = { case: string; rep: number }

export type Usage = { input?: number; output?: number; [key: string]: number | undefined }

export type ResultRow = {
  case: string
  rep: number
  metrics: Record<string, number>
  gates: Record<string, boolean>
  model?: string
  usage?: Usage
  cost_usd?: number | null
  status: "ok" | "truncated"
}

export type ErrorRow = { case: string; rep: number; class: string; message?: string }

export type RowIssueCode =
  | "invalid_json"
  | "not_object"
  | "bad_case"
  | "bad_rep"
  | "bad_metrics"
  | "non_numeric_metric"
  | "bad_gates"
  | "non_boolean_gate"
  | "bad_status"
  | "bad_model"
  | "bad_usage"
  | "bad_cost"
  | "bad_class"
  | "unscheduled_slot"
  | "duplicate_slot"

export type RowIssue = { line: number; code: RowIssueCode; detail: string }

export type ParsedRows<T> = { rows: T[]; issues: RowIssue[] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** A dictionary with no prototype, so arbitrary names (`constructor`, `__proto__`) are plain keys. */
export const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>

const dictFrom = <T>(entries: Iterable<[string, T]>): Record<string, T> => {
  const out = dict<T>()
  for (const [k, v] of entries) out[k] = v
  return out
}

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

export const slotKey = (s: Slot): string => `${s.case}\u0000${s.rep}`

function parseJsonLines(text: string): { line: number; value: unknown; error?: string }[] {
  const out: { line: number; value: unknown; error?: string }[] = []
  text.split("\n").forEach((raw, i) => {
    const trimmed = raw.trim()
    if (trimmed === "") return
    try {
      out.push({ line: i + 1, value: JSON.parse(trimmed) })
    } catch (e) {
      out.push({ line: i + 1, value: undefined, error: e instanceof Error ? e.message : String(e) })
    }
  })
  return out
}

/** Check `case` and `rep`; on success return the slot, else the issue. */
function readSlot(obj: Record<string, unknown>, line: number): Slot | RowIssue {
  if (typeof obj.case !== "string" || obj.case === "")
    return { line, code: "bad_case", detail: "case must be a non-empty string" }
  if (typeof obj.rep !== "number" || !Number.isInteger(obj.rep) || obj.rep < 0)
    return { line, code: "bad_rep", detail: "rep must be an integer from 0" }
  return { case: obj.case, rep: obj.rep }
}

const isIssue = (v: Slot | RowIssue): v is RowIssue => "code" in v

function readResultRow(obj: Record<string, unknown>, line: number): ResultRow | RowIssue {
  const slot = readSlot(obj, line)
  if (isIssue(slot)) return slot
  if (!isRecord(obj.metrics)) return { line, code: "bad_metrics", detail: "metrics must be an object" }
  const metrics = dict<number>()
  for (const [name, value] of Object.entries(obj.metrics)) {
    if (!isFiniteNumber(value))
      return { line, code: "non_numeric_metric", detail: `metric ${name} must be a finite number` }
    metrics[name] = value
  }
  const gates = dict<boolean>()
  if (obj.gates !== undefined) {
    if (!isRecord(obj.gates)) return { line, code: "bad_gates", detail: "gates must be an object" }
    for (const [name, value] of Object.entries(obj.gates)) {
      if (typeof value !== "boolean") return { line, code: "non_boolean_gate", detail: `gate ${name} must be a boolean` }
      gates[name] = value
    }
  }
  const status = obj.status === undefined ? "ok" : obj.status
  if (status !== "ok" && status !== "truncated")
    return { line, code: "bad_status", detail: "status must be ok or truncated" }
  const row: ResultRow = { case: slot.case, rep: slot.rep, metrics, gates, status }
  if (obj.model !== undefined && obj.model !== null) {
    if (typeof obj.model !== "string") return { line, code: "bad_model", detail: "model must be a string" }
    row.model = obj.model
  }
  if (obj.usage !== undefined && obj.usage !== null) {
    if (!isRecord(obj.usage)) return { line, code: "bad_usage", detail: "usage must be an object" }
    const usage: Usage = dict<number | undefined>()
    for (const [k, v] of Object.entries(obj.usage)) {
      if (!isFiniteNumber(v) || v < 0)
        return { line, code: "bad_usage", detail: `usage.${k} must be a non-negative number` }
      usage[k] = v
    }
    row.usage = usage
  }
  if (obj.cost_usd !== undefined) {
    if (obj.cost_usd !== null && (!isFiniteNumber(obj.cost_usd) || obj.cost_usd < 0))
      return { line, code: "bad_cost", detail: "cost_usd must be null or a non-negative number" }
    row.cost_usd = obj.cost_usd
  }
  return row
}

/**
 * Parse and validate `results.jsonl`. Every row must match a scheduled slot, and no slot may appear
 * twice. Invalid rows are dropped and reported; the caller decides whether any issue is fatal.
 */
export function parseResultRows(text: string, scheduled: readonly Slot[]): ParsedRows<ResultRow> {
  const wanted = new Set(scheduled.map(slotKey))
  const seen = new Set<string>()
  const rows: ResultRow[] = []
  const issues: RowIssue[] = []
  for (const { line, value, error } of parseJsonLines(text)) {
    if (error !== undefined) {
      issues.push({ line, code: "invalid_json", detail: error })
      continue
    }
    if (!isRecord(value)) {
      issues.push({ line, code: "not_object", detail: "a row must be a JSON object" })
      continue
    }
    const row = readResultRow(value, line)
    if (isIssue(row)) {
      issues.push(row)
      continue
    }
    const key = slotKey(row)
    if (!wanted.has(key)) {
      issues.push({ line, code: "unscheduled_slot", detail: `no scheduled slot for case ${row.case} rep ${row.rep}` })
      continue
    }
    if (seen.has(key)) {
      issues.push({ line, code: "duplicate_slot", detail: `case ${row.case} rep ${row.rep} appears twice` })
      continue
    }
    seen.add(key)
    rows.push(row)
  }
  return { rows, issues }
}

/**
 * Whether the issues of a `results.jsonl` make every row in it untrustworthy. A duplicate slot or a
 * malformed line leaves a surviving row that may not be the one the harness meant. A row for an
 * unscheduled slot cannot change what a scheduled slot holds, so it alone does not.
 */
export function invalidatesResults(issues: readonly RowIssue[]): boolean {
  return issues.some((i) => i.code !== "unscheduled_slot")
}

/** Parse `errors.jsonl`. An error row needs a slot and a `class`. */
export function parseErrorRows(text: string, scheduled: readonly Slot[]): ParsedRows<ErrorRow> {
  const wanted = new Set(scheduled.map(slotKey))
  const rows: ErrorRow[] = []
  const issues: RowIssue[] = []
  for (const { line, value, error } of parseJsonLines(text)) {
    if (error !== undefined) {
      issues.push({ line, code: "invalid_json", detail: error })
      continue
    }
    if (!isRecord(value)) {
      issues.push({ line, code: "not_object", detail: "a row must be a JSON object" })
      continue
    }
    const slot = readSlot(value, line)
    if (isIssue(slot)) {
      issues.push(slot)
      continue
    }
    if (typeof value.class !== "string" || value.class === "") {
      issues.push({ line, code: "bad_class", detail: "class must be a non-empty string" })
      continue
    }
    if (!wanted.has(slotKey(slot))) {
      issues.push({ line, code: "unscheduled_slot", detail: `no scheduled slot for case ${slot.case} rep ${slot.rep}` })
      continue
    }
    const row: ErrorRow = { case: slot.case, rep: slot.rep, class: value.class }
    if (typeof value.message === "string") row.message = value.message
    rows.push(row)
  }
  return { rows, issues }
}

/**
 * Slots that have no scored row. A slot with only errors, or nothing at all, forces a rerun and can
 * never support a keep. A slot with a result row is scored even when an error row exists beside it.
 */
export function missingSlots(scheduled: readonly Slot[], results: readonly ResultRow[]): Slot[] {
  const scored = new Set(results.map(slotKey))
  return scheduled.filter((s) => !scored.has(slotKey(s)))
}

const METRIC_LINE = /^\s*METRIC\s+([^\s=]+)\s*=\s*(\S+)\s*$/
const GATE_LINE = /^\s*GATE\s+([^\s=]+)\s*=\s*(pass|fail)\s*$/

/**
 * Build the one row of a single-case slot from `METRIC <name>=<number>` and `GATE <name>=pass|fail`
 * lines. The exit code becomes the gate `exit_ok`. A later line for the same name wins. A METRIC
 * value that is not a finite number is reported as an issue and skipped.
 */
export function rowFromMetricLines(
  output: string,
  slot: Slot,
  exitCode: number,
): { row: ResultRow; issues: RowIssue[] } {
  const metrics = dict<number>()
  const gates = dict<boolean>()
  const issues: RowIssue[] = []
  output.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "")
    const m = METRIC_LINE.exec(line)
    if (m) {
      const name = m[1] ?? ""
      const text = m[2] ?? ""
      const value = Number(text)
      if (Number.isFinite(value)) metrics[name] = value
      else issues.push({ line: i + 1, code: "non_numeric_metric", detail: `metric ${name} has value ${text}` })
      return
    }
    const g = GATE_LINE.exec(line)
    if (g) {
      gates[g[1] ?? ""] = g[2] === "pass"
    }
  })
  gates.exit_ok = exitCode === 0
  return { row: { case: slot.case, rep: slot.rep, metrics, gates, status: "ok" }, issues }
}

/** Add the runner's own `wall_s` unless the command reported a metric under that name. */
export function withWallSeconds(row: ResultRow, wallSeconds: number): ResultRow {
  if (Object.hasOwn(row.metrics, "wall_s")) return row
  return { ...row, metrics: dictFrom([...Object.entries(row.metrics), ["wall_s", wallSeconds]]) }
}

/** Mean of each metric over the reps of one case, keyed by case then metric. */
export type CaseMeans = Record<string, Record<string, number>>

/**
 * A metric absent from a rep is skipped for that rep. Values are summed in ascending order with
 * compensation, so the mean depends only on the multiset of reps, not on row order.
 */
export function perCaseMeans(rows: readonly ResultRow[]): CaseMeans {
  const values = dict<Record<string, number[]>>()
  for (const row of rows) {
    const perCase = values[row.case] ?? dict<number[]>()
    values[row.case] = perCase
    for (const [name, value] of Object.entries(row.metrics)) {
      const list = perCase[name] ?? []
      perCase[name] = list
      list.push(value)
    }
  }
  const out: CaseMeans = dict<Record<string, number>>()
  for (const [c, metrics] of Object.entries(values)) {
    const means = dict<number>()
    for (const [name, list] of Object.entries(metrics)) means[name] = stableMean(list)
    out[c] = means
  }
  return out
}

/**
 * Names of the gates that fail in at least one scored row, sorted. Zero tolerance. A gate fails when
 * it is `false` or, for a configured gate in `required`, absent from the row.
 */
export function failedGates(rows: readonly ResultRow[], required: readonly string[] = []): string[] {
  const failed = new Set<string>()
  for (const row of rows) {
    for (const [name, ok] of Object.entries(row.gates)) if (!ok) failed.add(name)
    for (const name of required) if (!Object.hasOwn(row.gates, name)) failed.add(name)
  }
  return [...failed].sort()
}
