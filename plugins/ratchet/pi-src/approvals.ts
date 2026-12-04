/**
 * Approvals (spec: Approvals). The setup packet, its approval key, stale-approval detection and the
 * dialog channels. The key is the SHA-256 over the canonical JSON of the packet plus the frozen-path
 * content hashes, so any change to either makes an earlier approval stale.
 *
 * A channel is a small interface (`ApprovalChannel`). The pi dialog is one channel; the Plannotator
 * Inbox channel (a separate change) plugs in through the same interface, ahead of the dialog.
 */

import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { RunConfig } from "./config.ts"
import type { PresetRow } from "./engine/pilot.ts"
import type { RigorKnobs } from "./engine/rigor.ts"
import type { FrozenHashes } from "./workspace.ts"

export type SetupPacket = Record<string, unknown>

export type ApprovalAnswer = { kind: "approve" } | { kind: "revise"; feedback: string } | { kind: "abort" }

export type ApprovalRequest = { key: string; packet: SetupPacket; markdown: string }

/** A way to ask the user. `ask` resolves with the person's answer, never the agent's. */
export type ApprovalChannel = { name: string; ask(req: ApprovalRequest): Promise<ApprovalAnswer> }

export type ApprovalResult =
  | { status: "approved" | "current"; key: string }
  | { status: "revise"; key: string; feedback: string }
  | { status: "abort" | "no_ui"; key: string }

/** JSON with sorted object keys, so equal packets give equal text. */
export function canonicalJson(value: unknown): string {
  type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
  const sort = (v: unknown): Json => {
    if (Array.isArray(v)) return v.map(sort)
    if (typeof v === "object" && v !== null)
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, sort(x)]),
      )
    return v as Json
  }
  return JSON.stringify(sort(value))
}

export function approvalKey(packet: SetupPacket, frozen: FrozenHashes): string {
  return createHash("sha256").update(canonicalJson({ packet, frozen: frozen.files })).digest("hex")
}

export const isApprovalCurrent = (stored: string | null, packet: SetupPacket, frozen: FrozenHashes): boolean =>
  stored !== null && stored === approvalKey(packet, frozen)

export type PacketInput = {
  config: RunConfig
  knobs: RigorKnobs
  split: { train: string[]; test: string[] } | null
  pilot: { table: PresetRow[]; baselineMeans: Record<string, number> } | null
  budgets: Record<string, number>
  frozenFiles: Record<string, string>
}

/** Build the setup packet from the config, the resolved rigor, the split and the pilot. */
export function buildPacket(input: PacketInput): SetupPacket {
  const { config, knobs } = input
  return {
    run: config.run,
    goal: config.goal,
    process: { command: config.command, batch: config.batch, timeout_s: config.timeoutMs / 1000 },
    cases: { count: config.cases.length, ids: config.cases.slice(0, 50), final: config.finalCases.length },
    split: input.split ? { train: input.split.train.length, test: input.split.test.length, test_ids: input.split.test } : null,
    metrics: config.metrics.map((m) => ({
      name: m.name,
      role: m.role,
      direction: m.direction,
      budget: m.budgetText ?? null,
      limit: input.budgets[m.name] ?? null,
      scale: input.pilot?.baselineMeans[m.name] ?? null,
    })),
    change_paths: config.changePaths,
    frozen_paths: config.frozenPaths,
    frozen_files: input.frozenFiles,
    policy: config.policy,
    rigor: { preset: config.preset, overrides: config.overrides, knobs },
    pilot: input.pilot?.table ?? null,
    stop: config.stop,
    pr: config.pr,
    warnings: knobs.intervals ? [] : ["Intervals are off: a kept change may be noise. Each attempt runs once with a minimum effect."],
  }
}

const row = (cells: readonly unknown[]): string => `| ${cells.map((c) => String(c ?? "")).join(" | ")} |`

type PacketShape = {
  run: string
  goal: string
  process: { command: string; batch: boolean; timeout_s: number }
  cases: { count: number; ids: string[] }
  split: { train: number; test: number } | null
  metrics: { name: string; role: string; direction: string; budget: string | null; limit: number | null; scale: number | null }[]
  change_paths: string[]
  frozen_paths: string[]
  policy: string
  rigor: { preset: string; knobs: RigorKnobs }
  pilot: PresetRow[] | null
  stop: { plateau: number; maxRounds: number; maxWallMs: number; maxUsd: number | null }
  pr: string
  warnings: string[]
}

/** The packet as markdown, for the dialog and for `.ratchet/<run>/setup.md`. */
export function packetMarkdown(packet: SetupPacket, key: string): string {
  if (!("process" in packet)) return `# Ratchet setup\n\nApproval key: \`${key}\`\n\n\`\`\`json\n${canonicalJson(packet)}\n\`\`\`\n`
  // SAFETY: `buildPacket` is the only producer of a packet with a `process` field, and it has this shape.
  const p = packet as unknown as PacketShape
  const lines = [`# Ratchet setup: ${p.run}`, "", `Approval key: \`${key}\``, ""]
  if (p.goal) lines.push(`Goal: ${p.goal}`, "")
  lines.push("## Process", "", `- Command: \`${p.process.command}\``, `- Timeout: ${p.process.timeout_s}s per execution${p.process.batch ? ", batch mode" : ""}`, "")
  lines.push("## Cases", "", `- ${p.cases.count} case${p.cases.count === 1 ? "" : "s"}: ${p.cases.ids.join(", ")}`)
  lines.push(p.split ? `- Split: ${p.split.train} train, ${p.split.test} test` : "- Split: none (all cases decide)", "")
  lines.push("## Metrics", "", row(["Name", "Role", "Direction", "Budget", "Limit", "Baseline scale"]), row(["---", "---", "---", "---", "---", "---"]))
  for (const m of p.metrics) lines.push(row([m.name, m.role, m.direction, m.budget, m.limit, m.scale]))
  lines.push("", "## Paths", "", `- Change: ${p.change_paths.join(", ")}`, `- Frozen: ${p.frozen_paths.join(", ") || "none"}`, "")
  lines.push("## Policy and rigor", "", `- Policy: ${p.policy}`, `- Preset: ${p.rigor.preset}, ${p.rigor.knobs.reps} reps, intervals ${p.rigor.knobs.intervals ? "on" : "off"}, interleave ${p.rigor.knobs.interleave ? "on" : "off"}`, "")
  if (p.pilot) {
    lines.push("## Pilot", "", row(["Preset", "MDE or minimum effect", "Round time (s)", "Round USD", "Run time (s)", "Run USD"]), row(["---", "---", "---", "---", "---", "---"]))
    for (const r of p.pilot) {
      const thr = r.ok ? Object.entries(r.threshold).map(([k, v]) => `${k} ${v === null ? "n/a" : Number(v.toPrecision(3))}`).join(", ") : `refused: ${r.refusal}`
      lines.push(row([r.preset, thr, Math.round(r.roundSeconds), r.roundUsd.toFixed(4), Math.round(r.runSeconds), r.runUsd.toFixed(4)]))
    }
    lines.push("")
  }
  lines.push("## Stop rules and finish", "", `- Plateau ${p.stop.plateau}, max rounds ${p.stop.maxRounds}, max wall ${Math.round(p.stop.maxWallMs / 60000)} min, max USD ${p.stop.maxUsd ?? "none"}`, `- Pull request: ${p.pr}`, "")
  for (const w of p.warnings) lines.push(`**Warning:** ${w}`, "")
  return lines.join("\n")
}

export type DialogKind = "custom" | "select" | "none"

/** TUI shows a custom view; RPC cannot, so it writes `setup.md` and asks with a select; no UI cannot ask. */
export function dialogKind(ctx: { mode: string; hasUI: boolean }): DialogKind {
  if (!ctx.hasUI) return "none"
  return ctx.mode === "tui" ? "custom" : "select"
}

const APPROVE = "Approve"
const REVISE = "Revise (with feedback)"
const ABORT = "Abort"

export type DialogContext = {
  mode: string
  hasUI: boolean
  ui: {
    select(title: string, options: string[]): Promise<string | undefined>
    input(title: string, placeholder?: string): Promise<string | undefined>
    custom<T>(factory: (tui: unknown, theme: unknown, keys: unknown, done: (r: T) => void) => unknown): Promise<T>
  }
}

/** A scrollable view of the packet. `a` approves, `r` revises, `q` or Esc aborts. */
function packetView(markdown: string, done: (answer: "approve" | "revise" | "abort") => void) {
  let top = 0
  const all = markdown.split("\n")
  return {
    render(width: number): string[] {
      const w = Math.max(20, width)
      const body = all.slice(top, top + 30).map((l) => (l.length > w ? `${l.slice(0, w - 1)}…` : l))
      return [...body, "", "[a] approve   [r] revise with feedback   [q] abort   [up/down] scroll"]
    },
    handleInput(data: string): void {
      if (data === "a" || data === "A") done("approve")
      else if (data === "r" || data === "R") done("revise")
      else if (data === "q" || data === "Q" || data === "\u001b") done("abort")
      else if (data === "\u001b[B" || data === "j") top = Math.min(Math.max(0, all.length - 30), top + 1)
      else if (data === "\u001b[A" || data === "k") top = Math.max(0, top - 1)
    },
    invalidate(): void {},
  }
}

/** The pi dialog channel: a custom view in the TUI, `setup.md` plus a select in RPC. */
export function piDialogChannel(ctx: DialogContext, setupFile: string): ApprovalChannel {
  return {
    name: "pi-dialog",
    async ask(req) {
      const kind = dialogKind(ctx)
      if (kind === "custom") {
        const choice = await ctx.ui.custom<"approve" | "revise" | "abort" | undefined>((_tui, _theme, _keys, done) => packetView(req.markdown, done))
        if (choice === "approve") return { kind: "approve" }
        if (choice === "revise") return { kind: "revise", feedback: (await ctx.ui.input("What should change in the setup?")) ?? "" }
        return { kind: "abort" }
      }
      mkdirSync(dirname(setupFile), { recursive: true })
      writeFileSync(setupFile, req.markdown)
      const choice = await ctx.ui.select(`Ratchet setup ${String(req.packet.run)}: read ${setupFile}, then choose`, [APPROVE, REVISE, ABORT])
      if (choice === APPROVE) return { kind: "approve" }
      if (choice === REVISE) return { kind: "revise", feedback: (await ctx.ui.input("What should change in the setup?")) ?? "" }
      return { kind: "abort" }
    },
  }
}

export type RequestOptions = {
  ctx: { mode: string; hasUI: boolean }
  packet: SetupPacket
  frozen: FrozenHashes
  /** The approval key stored in state, or null. */
  stored: string | null
  /** Channels in order of preference; the first that answers wins. */
  channels: readonly ApprovalChannel[]
}

/**
 * Ask for approval. A current approval needs no question. Without a UI the plugin can only continue a
 * run whose approval is current, so it refuses (`no_ui`) otherwise, even when a channel is passed.
 */
export async function requestApproval(opts: RequestOptions): Promise<ApprovalResult> {
  const key = approvalKey(opts.packet, opts.frozen)
  if (opts.stored === key) return { status: "current", key }
  if (!opts.ctx.hasUI || opts.channels.length === 0) return { status: "no_ui", key }
  const channel = opts.channels[0] as ApprovalChannel
  const answer = await channel.ask({ key, packet: opts.packet, markdown: packetMarkdown(opts.packet, key) })
  if (answer.kind === "approve") return { status: "approved", key }
  if (answer.kind === "revise") return { status: "revise", key, feedback: answer.feedback }
  return { status: "abort", key }
}
