/**
 * Approvals (spec: Approvals). The setup packet, its approval key, stale-approval detection and the
 * dialog channels. The key is the SHA-256 over the canonical JSON of the packet plus the frozen-path
 * content hashes, so any change to either makes an earlier approval stale. The key is a digest, not an
 * authority: only `authority.ts` (in memory, keyed) records that the user approved it.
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
import type { FrozenHashes, WorktreeIdentity } from "./workspace.ts"

export type SetupPacket = Record<string, unknown>

/** The person's answer. `channel` names where it came from; the channel that asked fills it in when it is missing. */
export type ApprovalAnswer = ({ kind: "approve" } | { kind: "revise"; feedback: string } | { kind: "abort" } | { kind: "choose"; member: string }) & { channel?: string }

export type ApprovalRequest = { key: string; packet: SetupPacket; markdown: string }

/** A way to ask the user. `ask` resolves with the person's answer, never the agent's. */
export type ApprovalChannel = { name: string; ask(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer> }

export type ApprovalResult =
  | { status: "approved"; key: string; channel: string }
  | { status: "current"; key: string }
  | { status: "revise"; key: string; feedback: string; channel: string }
  | { status: "chosen"; key: string; member: string; channel: string }
  | { status: "abort"; key: string; channel: string }
  | { status: "no_ui"; key: string }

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

/** What the approval is bound to: the baseline commit and the run worktree. Shown and hashed, so it cannot carry over to another. */
export type BaselineIdentity = { sha: string; worktree: { path: string; identity: WorktreeIdentity } }

export type PacketInput = {
  baseline: BaselineIdentity
  config: RunConfig
  knobs: RigorKnobs
  split: { train: string[]; test: string[] } | null
  pilot: { table: PresetRow[]; baselineMeans: Record<string, number> } | null
  budgets: Record<string, number>
  frozenFiles: Record<string, string>
  /**
   * Where finish pushes and opens the pull request: the forge, the repository and the push URL, or the
   * reason there is none. Null when `pr` is off.
   */
  destination?: string | null
}

/** Build the setup packet from the config, the resolved rigor, the split and the pilot. */
export function buildPacket(input: PacketInput): SetupPacket {
  const { config, knobs } = input
  return {
    run: config.run,
    goal: config.goal,
    baseline: input.baseline,
    process: { command: config.command, batch: config.batch, timeout_s: config.timeoutMs / 1000 },
    cases: { count: config.cases.length, ids: config.cases.slice(0, 50), final: config.finalCases.length },
    concurrency: config.concurrency,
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
    ...(config.policy === "frontier" && config.frontier ? { frontier: config.frontier } : {}),
    rigor: { preset: config.preset, overrides: config.overrides, knobs },
    pilot: input.pilot?.table ?? null,
    stop: config.stop,
    pr: config.pr,
    destination: config.pr === "off" ? null : (input.destination ?? null),
    warnings: knobs.intervals ? [] : ["Intervals are off: a kept change may be noise. Each attempt runs once with a minimum effect."],
  }
}

/** The packet that asks the user to let the pilot run the command. The pilot runs before the setup packet exists. */
export function buildPilotPacket(config: RunConfig, frozenFiles: Record<string, string>, baseline: BaselineIdentity): SetupPacket {
  return {
    stage: "pilot",
    run: config.run,
    baseline,
    command: config.command,
    batch: config.batch,
    timeout_s: config.timeoutMs / 1000,
    concurrency: config.concurrency,
    cases: config.cases,
    change_paths: config.changePaths,
    frozen_paths: config.frozenPaths,
    frozen_files: frozenFiles,
    cost_note: "The pilot runs the command twice for every case. It can spend money if the command calls a model.",
  }
}

function pilotMarkdown(packet: SetupPacket, key: string): string {
  const p = packet as { baseline: BaselineIdentity; run: string; command: string; batch: boolean; timeout_s: number; concurrency: number; cases: string[]; change_paths: string[]; frozen_paths: string[]; frozen_files: Record<string, string>; cost_note: string }
  const lines = [`# Ratchet pilot: ${p.run}`, "", `Approval key: \`${key}\``, "", "The pilot will run this command in the run worktree:", "", `    ${p.command}`, ""]
  lines.push(...baselineLines(p.baseline))
  lines.push(`- Timeout: ${p.timeout_s}s per execution${p.batch ? ", batch mode" : ""}, concurrency ${p.concurrency}`)
  lines.push(`- ${p.cases.length} case${p.cases.length === 1 ? "" : "s"}: ${p.cases.join(", ")}`)
  lines.push(`- Change: ${p.change_paths.join(", ")}`, `- Frozen: ${p.frozen_paths.join(", ") || "none"}`)
  for (const [file, hash] of Object.entries(p.frozen_files)) lines.push(`  - ${file} sha256 ${hash.slice(0, 16)}`)
  lines.push("", p.cost_note, "")
  return lines.join("\n")
}

/** The baseline and the worktree the approval covers, in full. */
function baselineLines(b: BaselineIdentity | undefined): string[] {
  if (!b) return []
  const id = b.worktree.identity
  return [`- Baseline commit: ${b.sha}`, `- Run worktree: ${b.worktree.path} (root ${id.root}, git dir ${id.gitDir}, id ${id.gitDirId})`]
}

const row = (cells: readonly unknown[]): string => `| ${cells.map((c) => String(c ?? "")).join(" | ")} |`

type PacketShape = {
  run: string
  goal: string
  baseline?: BaselineIdentity
  process: { command: string; batch: boolean; timeout_s: number }
  cases: { count: number; ids: string[] }
  split: { train: number; test: number } | null
  metrics: { name: string; role: string; direction: string; budget: string | null; limit: number | null; scale: number | null }[]
  change_paths: string[]
  frozen_paths: string[]
  frozen_files?: Record<string, string>
  policy: string
  frontier?: { cap: number; parent: string; remeasureEvery: number; banditMinChildren: number }
  rigor: { preset: string; knobs: RigorKnobs }
  pilot: PresetRow[] | null
  stop: { plateau: number; maxRounds: number; maxWallMs: number; maxUsd: number | null }
  pr: string
  destination?: string | null
  warnings: string[]
}

type PickShape = { run: string; targets: string[]; members: { id: string; branch: string; sha: string; estimates: number[]; suggested: boolean }[] }

function pickMarkdown(packet: SetupPacket, key: string): string {
  // SAFETY: `pickPacket` is the only producer of a packet with stage "pick", and it has this shape.
  const p = packet as unknown as PickShape
  const lines = [`# Ratchet frontier pick: ${p.run}`, "", `Approval key: \`${key}\``, "", "Choose one member by its id. Abort picks none; the run branch stays at the knee. Only a chosen id picks: free text never does.", ""]
  lines.push(row(["Member", "Branch", "Commit", ...p.targets, "Note"]), row(["---", "---", "---", ...p.targets.map(() => "---"), "---"]))
  for (const m of p.members) lines.push(row([m.id, m.branch, m.sha.slice(0, 10), ...m.estimates.map((e) => Number(e.toPrecision(4))), m.suggested ? "knee" : ""]))
  lines.push("")
  return lines.join("\n")
}

/** The packet as markdown, for the dialog and for `setup.md` in the run directory. */
export function packetMarkdown(packet: SetupPacket, key: string): string {
  if (packet.stage === "pilot") return pilotMarkdown(packet, key)
  if (packet.stage === "pick") return pickMarkdown(packet, key)
  if (!("process" in packet)) return `# Ratchet setup\n\nApproval key: \`${key}\`\n\n\`\`\`json\n${canonicalJson(packet)}\n\`\`\`\n`
  // SAFETY: `buildPacket` is the only producer of a packet with a `process` field, and it has this shape.
  const p = packet as unknown as PacketShape
  const lines = [`# Ratchet setup: ${p.run}`, "", `Approval key: \`${key}\``, ""]
  if (p.goal) lines.push(`Goal: ${p.goal}`, "")
  lines.push("## Process", "", ...baselineLines(p.baseline), `- Command: \`${p.process.command}\``, `- Timeout: ${p.process.timeout_s}s per execution${p.process.batch ? ", batch mode" : ""}`, "")
  lines.push("## Cases", "", `- ${p.cases.count} case${p.cases.count === 1 ? "" : "s"}: ${p.cases.ids.join(", ")}${p.cases.count > p.cases.ids.length ? `, and ${p.cases.count - p.cases.ids.length} more` : ""}`)
  lines.push(p.split ? `- Split: ${p.split.train} train, ${p.split.test} test` : "- Split: none (all cases decide)", "")
  lines.push("## Metrics", "", row(["Name", "Role", "Direction", "Budget", "Limit", "Baseline scale"]), row(["---", "---", "---", "---", "---", "---"]))
  for (const m of p.metrics) lines.push(row([m.name, m.role, m.direction, m.budget, m.limit, m.scale]))
  lines.push("", "## Paths", "", `- Change: ${p.change_paths.join(", ")}`, `- Frozen: ${p.frozen_paths.join(", ") || "none"}`)
  for (const [file, hash] of Object.entries(p.frozen_files ?? {})) lines.push(`  - ${file} sha256 ${hash.slice(0, 16)}`)
  lines.push("")
  lines.push("## Policy and rigor", "", `- Policy: ${p.policy}${p.frontier ? ` (cap ${p.frontier.cap}, parent ${p.frontier.parent}, re-measure every ${p.frontier.remeasureEvery} rounds; the pick at finish goes through this channel)` : ""}`, `- Preset: ${p.rigor.preset}, ${p.rigor.knobs.reps} reps, intervals ${p.rigor.knobs.intervals ? "on" : "off"}, interleave ${p.rigor.knobs.interleave ? "on" : "off"}`, "")
  if (p.pilot) {
    lines.push("## Pilot", "", row(["Preset", "MDE or minimum effect", "Round time (s)", "Round USD", "Run time (s)", "Run USD"]), row(["---", "---", "---", "---", "---", "---"]))
    for (const r of p.pilot) {
      const thr = r.ok ? Object.entries(r.threshold).map(([k, v]) => `${k} ${v === null ? "n/a" : Number(v.toPrecision(3))}`).join(", ") : `refused: ${r.refusal}`
      lines.push(row([r.preset, thr, Math.round(r.roundSeconds), r.roundUsd.toFixed(4), Math.round(r.runSeconds), r.runUsd.toFixed(4)]))
    }
    lines.push("")
  }
  lines.push("## Stop rules and finish", "", `- Plateau ${p.stop.plateau}, max rounds ${p.stop.maxRounds}, max wall ${Math.round(p.stop.maxWallMs / 60000)} min, max USD ${p.stop.maxUsd ?? "none"}`, `- Pull request: ${p.pr}`, ...(p.pr === "off" ? [] : [`- Finish pushes the run branch to, and opens the pull request in: ${p.destination ?? "unknown"}`]), "")
  for (const w of p.warnings) lines.push(`**Warning:** ${w}`, "")
  return lines.join("\n")
}

export type DialogKind = "custom" | "select" | "none"

/** TUI shows a custom view; RPC cannot, so it writes `setup.md` and asks with a select; no UI cannot ask. */
export function dialogKind(ctx: { mode: string; hasUI: boolean }): DialogKind {
  if (!ctx.hasUI) return "none"
  return ctx.mode === "tui" ? "custom" : "select"
}

/** The member ids of a pick packet, in table order. */
export function pickMemberIds(packet: SetupPacket): string[] {
  const members = packet.members
  return Array.isArray(members) ? members.flatMap((m) => (typeof (m as { id?: unknown }).id === "string" ? [(m as { id: string }).id] : [])) : []
}

const APPROVE = "Approve"
const REVISE = "Revise (with feedback)"
const ABORT = "Abort"

export type DialogContext = {
  mode: string
  hasUI: boolean
  ui: {
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>
    input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>
    custom<T>(factory: (tui: unknown, theme: unknown, keys: unknown, done: (r: T) => void) => unknown): Promise<T>
  }
}

/** Break every line to `width` characters, so no part of a long command is cut off. Joined, the pieces give the original text. */
export function wrapLines(lines: readonly string[], width: number): string[] {
  const w = Math.max(10, width)
  return lines.flatMap((l) => {
    if (l.length <= w) return [l]
    const out: string[] = []
    for (let i = 0; i < l.length; i += w) out.push(l.slice(i, i + w))
    return out
  })
}

const VIEW_ROWS = 30

/** A scrollable view of the packet, wrapped to the terminal width. `a` approves, `r` revises, `q` or Esc aborts. */
export function packetView(markdown: string, done: (answer: "approve" | "revise" | "abort") => void) {
  let top = 0
  let lastTotal = 0
  const all = markdown.split("\n")
  return {
    render(width: number): string[] {
      const wrapped = wrapLines(all, width)
      lastTotal = wrapped.length
      top = Math.min(top, Math.max(0, wrapped.length - VIEW_ROWS))
      const body = wrapped.slice(top, top + VIEW_ROWS)
      return [...body, "", `lines ${top + 1}-${Math.min(wrapped.length, top + VIEW_ROWS)} of ${wrapped.length}`, "[a] approve   [r] revise with feedback   [q] abort   [up/down/pgup/pgdn] scroll"]
    },
    handleInput(data: string): void {
      const max = Math.max(0, (lastTotal || all.length) - VIEW_ROWS)
      if (data === "a" || data === "A") done("approve")
      else if (data === "r" || data === "R") done("revise")
      else if (data === "q" || data === "Q" || data === "\u001b") done("abort")
      else if (data === "\u001b[B" || data === "j") top = Math.min(max, top + 1)
      else if (data === "\u001b[A" || data === "k") top = Math.max(0, top - 1)
      else if (data === "\u001b[6~") top = Math.min(max, top + VIEW_ROWS - 2)
      else if (data === "\u001b[5~") top = Math.max(0, top - (VIEW_ROWS - 2))
    },
    invalidate(): void {},
  }
}

/**
 * The text of the RPC confirm: the command, the config summary, the frozen-file hashes, the budgets and
 * the approval digest, in full, whatever the file on disk says later.
 */
export function rpcPrompt(req: ApprovalRequest, auditFile: string): string {
  const frozen = (req.packet.frozen_files ?? {}) as Record<string, string>
  const lines = Object.entries(frozen).map(([f, h]) => `  ${f} sha256 ${h}`)
  return [
    `Ratchet ${String(req.packet.stage ?? "setup")} ${String(req.packet.run)}: approve or not`,
    `Approval digest: ${req.key}`,
    "",
    req.markdown,
    ...(lines.length > 0 ? ["Frozen files (full hashes):", ...lines, ""] : []),
    `Audit copy (not what is approved): ${auditFile}`,
  ].join("\n")
}

/** Resolves with `abort` as soon as the signal fires, whatever the dialog is still doing. */
function raceAbort(p: Promise<ApprovalAnswer>, signal?: AbortSignal): Promise<ApprovalAnswer> {
  if (!signal) return p
  if (signal.aborted) return Promise.resolve({ kind: "abort" })
  return new Promise<ApprovalAnswer>((resolve, reject) => {
    const onAbort = () => resolve({ kind: "abort" })
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(
      (a) => {
        signal.removeEventListener("abort", onAbort)
        resolve(a)
      },
      (e) => {
        signal.removeEventListener("abort", onAbort)
        reject(e)
      },
    )
  })
}

/** The pi dialog channel: a custom view in the TUI, the full packet in the confirm text over RPC. */
export function piDialogChannel(ctx: DialogContext, setupFile: string): ApprovalChannel {
  return {
    name: "pi-dialog",
    async ask(req, signal) {
      const answer = await raceAbort(dialog(req, signal), signal)
      // An answer that arrives after a cancel is not accepted.
      return signal?.aborted ? { kind: "abort" } : answer
    },
  }
  async function dialog(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer> {
    {
      if (req.packet.stage === "pick") {
        // A pick is a structured choice: a select of member ids. Nothing typed ever selects a member.
        const ids = pickMemberIds(req.packet)
        mkdirSync(dirname(setupFile), { recursive: true })
        writeFileSync(setupFile, req.markdown)
        const choice = await ctx.ui.select(rpcPrompt(req, setupFile), [...ids, ABORT], { signal })
        return choice !== undefined && ids.includes(choice) ? { kind: "choose", member: choice } : { kind: "abort" }
      }
      const kind = dialogKind(ctx)
      // Feedback after `revise` is asked with the same signal, so an abort dismisses it too.
      const feedback = async () => (signal?.aborted ? "" : ((await ctx.ui.input("What should change in the setup?", undefined, { signal })) ?? ""))
      if (kind === "custom") {
        // `custom` takes no signal; the view is closed through its own `done` when the signal fires.
        let onAbort: (() => void) | undefined
        const choice = await ctx.ui
          .custom<"approve" | "revise" | "abort" | undefined>((_tui, _theme, _keys, done) => {
            onAbort = () => done("abort")
            if (signal?.aborted) queueMicrotask(onAbort)
            else signal?.addEventListener("abort", onAbort, { once: true })
            return packetView(req.markdown, done)
          })
          .finally(() => {
            if (onAbort) signal?.removeEventListener("abort", onAbort)
          })
        if (signal?.aborted) return { kind: "abort" }
        if (choice === "approve") return { kind: "approve" }
        if (choice === "revise") return { kind: "revise", feedback: await feedback() }
        return { kind: "abort" }
      }
      // The confirm text carries everything the user decides on, so what is approved is what is shown. The file is an audit copy only.
      mkdirSync(dirname(setupFile), { recursive: true })
      writeFileSync(setupFile, req.markdown)
      const choice = await ctx.ui.select(rpcPrompt(req, setupFile), [APPROVE, REVISE, ABORT], { signal })
      if (choice === APPROVE) return { kind: "approve" }
      if (choice === REVISE) return { kind: "revise", feedback: await feedback() }
      return { kind: "abort" }
    }
  }
}

export type RequestOptions = {
  ctx: { mode: string; hasUI: boolean }
  packet: SetupPacket
  frozen: FrozenHashes
  /** The approval key that this process holds a verified approval for, or null. Never a key read from disk. */
  held: string | null
  /** Channels in order of preference; the first that answers wins. */
  channels: readonly ApprovalChannel[]
  /** Aborts the wait for the answer. */
  signal?: AbortSignal
}

/**
 * Ask for approval. An approval that this process holds and that still matches needs no question.
 * Without a UI the plugin can only continue a run whose approval is held, so it refuses (`no_ui`)
 * otherwise, even when a channel is passed.
 */
export async function requestApproval(opts: RequestOptions): Promise<ApprovalResult> {
  const key = approvalKey(opts.packet, opts.frozen)
  if (opts.held === key) return { status: "current", key }
  if (!opts.ctx.hasUI || opts.channels.length === 0) return { status: "no_ui", key }
  const channel = opts.channels[0] as ApprovalChannel
  const answer = await channel.ask({ key, packet: opts.packet, markdown: packetMarkdown(opts.packet, key) }, opts.signal)
  const via = answer.channel ?? channel.name
  if (answer.kind === "approve") return { status: "approved", key, channel: via }
  if (answer.kind === "revise") return { status: "revise", key, feedback: answer.feedback, channel: via }
  if (answer.kind === "choose") return { status: "chosen", key, member: answer.member, channel: via }
  return { status: "abort", key, channel: via }
}
