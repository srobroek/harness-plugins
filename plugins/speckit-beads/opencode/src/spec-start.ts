export const APPROVAL_QUESTION = "Require routine human approval checkpoints for this spec/run? Yes or no."
export const PROFILES = ["speckit-basic", "speckit-lean", "speckit-feature"] as const
export type Approval = "yes" | "no"
export type Profile = (typeof PROFILES)[number]
export interface StartOptions {
  /** NNN-slug; on resume it may be omitted when `root` names the run, whose spec_id supplies it. */
  spec?: string
  workspace: string
  profile?: Profile
  root?: string
  approvals?: Approval
  decision?: string
  migrate?: boolean
  /** The feature epic to nest the run under; otherwise the one open epic with this spec_id. */
  epic?: string
  /** Only after REPARENT_REQUIRED: the user's answer to moving the existing run under its epic. */
  reparent?: boolean
}
type ResolvedOptions = StartOptions & { spec: string }
export type Command = (args: string[]) => Promise<unknown>
interface Link {
  id: string
  status?: string
  dependency_type?: string
}
interface Issue {
  id: string
  title?: string
  description?: string
  status?: string
  issue_type?: string
  spec_id?: string
  await_type?: string
  parent?: string
  metadata?: Record<string, unknown>
  dependencies?: Link[]
}
export interface StartResult {
  status: "READY" | "CHOICE_REQUIRED" | "MIGRATION_REQUIRED" | "REPARENT_REQUIRED"
  question?: string
  root?: string
  epic?: string
  humanApprovals?: Approval
  autonomous?: Approval
  warnings?: string[]
  text: string
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a Beads JSON object")
  return value as Record<string, unknown>
}
export function payload(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && "data" in value) return object(value).data
  return value
}
function issueList(value: unknown): Issue[] {
  const data = payload(value)
  if (!Array.isArray(data)) throw new Error("Expected a Beads issue list")
  return data.map((item) => {
    const row = object(item)
    if (typeof row.id !== "string" || !row.id) throw new Error("Issue has no id")
    return {
      id: row.id,
      title: typeof row.title === "string" ? row.title : undefined,
      description: typeof row.description === "string" ? row.description : undefined,
      status: typeof row.status === "string" ? row.status : undefined,
      issue_type: typeof row.issue_type === "string" ? row.issue_type : undefined,
      spec_id: typeof row.spec_id === "string" ? row.spec_id : undefined,
      await_type: typeof row.await_type === "string" ? row.await_type : undefined,
      parent: typeof row.parent === "string" && row.parent ? row.parent : undefined,
      metadata: row.metadata === undefined || row.metadata === null ? undefined : object(row.metadata),
      dependencies: Array.isArray(row.dependencies)
        ? row.dependencies.map(object).flatMap((link) =>
            typeof link.id === "string"
              ? [
                  {
                    id: link.id,
                    status: typeof link.status === "string" ? link.status : undefined,
                    dependency_type: typeof link.dependency_type === "string" ? link.dependency_type : undefined,
                  },
                ]
              : [],
          )
        : undefined,
    }
  })
}
function approval(value: unknown): Approval | undefined {
  if (value === undefined) return undefined
  if (value !== "yes" && value !== "no") throw new Error("Approval choice must be exactly yes or no")
  return value
}
const inverse = (value: Approval): Approval => (value === "yes" ? "no" : "yes")
const ROUTINE = [
  ["clarify-approval", "clarify approval"],
  ["analyze-approval", "analyze approval"],
  ["verify-signoff", "verify sign-off"],
] as const

/** The title a run root carries: the spec it runs and the profile it was poured from. */
export const runTitle = (spec: string, profile: Profile) => `${spec} (${profile})`

/**
 * The profile of a run root, from its title: `<spec> (<profile>)`, or the bare profile name
 * a pour gave roots before they were titled after their spec.
 */
function profileOf(row: Issue): Profile | undefined {
  const named = PROFILES.find((profile) => profile === row.title)
  if (named) return named
  return PROFILES.find((profile) => row.spec_id !== undefined && row.title === runTitle(row.spec_id, profile))
}

/** A run root: a profile-titled root a pour or bond creates, typed molecule (epic is accepted for legacy runs). */
function isRunRoot(row: Issue): boolean {
  return (row.issue_type === "molecule" || row.issue_type === "epic") && profileOf(row) !== undefined
}

/**
 * The choice recorded on a run root, with every present field validated on its own:
 * `spec_dir` must name this spec, `human_approvals` and `autonomous` must each be exactly
 * yes or no, and a recorded `human_approvals` needs the opposite `autonomous`.
 */
function recordedChoice(root: Issue | undefined, spec: string): { saved?: Approval; mode?: Approval } {
  const metadata = root?.metadata ?? {}
  if (metadata.spec_dir !== undefined && metadata.spec_dir !== `specs/${spec}`)
    throw new Error("Root does not belong to this spec")
  let saved: Approval | undefined
  let mode: Approval | undefined
  try {
    saved = approval(metadata.human_approvals)
    mode = approval(metadata.autonomous)
  } catch {
    throw new Error(
      "Invalid recorded choices: human_approvals and autonomous must be exactly yes or no; explicit correction required",
    )
  }
  if (saved !== undefined && mode !== inverse(saved))
    throw new Error("Contradictory recorded choices; explicit correction required")
  return { saved, mode }
}

interface Graph {
  children: Issue[]
  edges: Record<string, unknown>[]
}
interface Checkpoint {
  name: string
  step: Issue
  gate: Issue
}

async function moleculeGraph(root: Issue, command: Command): Promise<Graph> {
  const graph = object(payload(await command(["mol", "show", root.id])))
  if (!Array.isArray(graph.dependencies)) throw new Error("Molecule graph has no dependency rows")
  return { children: issueList(graph.issues), edges: graph.dependencies.map(object) }
}

function hasEdge(edges: Record<string, unknown>[], type: string, from: string, to: string): boolean {
  return edges.some((edge) => edge.type === type && edge.issue_id === from && edge.depends_on_id === to)
}

/**
 * The routine approval checkpoints of `root`, each verified as a pour creates it: one
 * approval step and one human gate, both children of the root, the step blocked by its
 * gate, at least one consumer waiting on the step, and a step closed only after its gate.
 * With `required` every checkpoint must exist; otherwise a missing step is skipped.
 */
function routineCheckpoints(root: Issue, spec: string, graph: Graph, required: boolean, refusal: string): Checkpoint[] {
  const { children, edges } = graph
  const checkpoints: Checkpoint[] = []
  for (const [name, title] of ROUTINE) {
    const steps = children.filter((row) => row.title === `${title} ${spec}`)
    if (steps.length > 1) throw new Error(`Ambiguous routine step ${name}; ${refusal}`)
    const step = steps[0]
    if (!step) {
      if (required) throw new Error(`Routine step ${name} is missing; ${refusal}`)
      continue
    }
    const gates = children.filter(
      (row) => row.await_type === "human" && row.description === `Async gate for step ${name}`,
    )
    if (gates.length > 1) throw new Error(`Ambiguous routine gate ${name}; ${refusal}`)
    const gate = gates[0]
    if (!gate) throw new Error(`Routine step ${name} has no verified gate; ${refusal}`)
    if (
      !hasEdge(edges, "blocks", step.id, gate.id) ||
      !hasEdge(edges, "parent-child", gate.id, root.id) ||
      !hasEdge(edges, "parent-child", step.id, root.id)
    ) {
      throw new Error(`Unverified routine gate ownership for ${name}; ${refusal}`)
    }
    if (!edges.some((edge) => edge.type === "blocks" && edge.depends_on_id === step.id))
      throw new Error(`Routine step ${name} gates no consumer; ${refusal}`)
    if (gate.status !== "open" && gate.status !== "closed")
      throw new Error(`Routine gate ${name} has status ${gate.status ?? "none"}; ${refusal}`)
    if (step.status === "closed" && gate.status !== "closed")
      throw new Error(`Routine step ${name} is closed while its gate is open; ${refusal}`)
    checkpoints.push({ name, step, gate })
  }
  return checkpoints
}

/**
 * The spec identity recorded on `root`, so a resume can name the run root alone and never
 * settles a new spec id.
 */
async function specOfRoot(id: string | undefined, command: Command): Promise<string> {
  if (!id) throw new Error("Name the spec or an existing run root")
  const root = issueList(await command(["show", id]))[0]
  if (!root || !isRunRoot(root) || !root.spec_id) throw new Error(`${id} is not a SpecKit run root with a spec_id`)
  return root.spec_id
}

async function migrateRoutine(root: Issue, options: ResolvedOptions, command: Command): Promise<void> {
  const graph = await moleculeGraph(root, command)
  const { children, edges } = graph
  const resolutions: { gate: string; step: string; close: boolean; resolve: boolean; blocked: boolean }[] = []
  for (const { name, step, gate } of routineCheckpoints(root, options.spec, graph, false, "migration refused")) {
    const extraGates = edges
      .filter((edge) => edge.type === "blocks" && edge.issue_id === step.id && edge.depends_on_id !== gate.id)
      .map((edge) => children.find((child) => child.id === edge.depends_on_id))
      .filter((child) => child?.await_type !== undefined && child.status !== "closed")
    if (extraGates.length) throw new Error(`Additional safety/provider gate blocks ${name}; migration refused`)
    const prerequisites = edges
      .filter((edge) => edge.type === "blocks" && edge.issue_id === step.id && edge.depends_on_id !== gate.id)
      .map((edge) => edge.depends_on_id)
    const consumers = edges.filter((edge) => edge.type === "blocks" && edge.depends_on_id === step.id)
    if (
      prerequisites.some(
        (pre) =>
          typeof pre !== "string" ||
          !children.some((child) => child.id === pre && child.await_type === undefined) ||
          consumers.some(
            (consumer) =>
              !edges.some(
                (edge) => edge.type === "blocks" && edge.issue_id === consumer.issue_id && edge.depends_on_id === pre,
              ),
          ),
      )
    ) {
      throw new Error(`Cannot waive ${name} without preserving every consumer's verification dependencies`)
    }
    const blocked = prerequisites.some((pre) => children.find((child) => child.id === pre)?.status !== "closed")
    resolutions.push({
      gate: gate.id,
      step: step.id,
      close: step.status !== "closed",
      resolve: gate.status !== "closed",
      blocked,
    })
  }
  await command([
    "update",
    root.id,
    "--append-notes",
    `Explicit routine-approval migration consent: ${options.decision}. Selected gates: ${resolutions.map((row) => row.gate).join(", ") || "none"}. Safety/provider confirmations remain mandatory.`,
  ])
  for (const row of resolutions) {
    if (row.resolve) await command(["gate", "resolve", row.gate])
    // Prerequisite edges stay as history. Every consumer also waits on each prerequisite
    // directly (checked above), so force-closing a still-blocked sign-off releases nothing early.
    if (row.close)
      await command([
        "close",
        row.step,
        ...(row.blocked ? ["--force"] : []),
        "--reason",
        `Explicit routine-approval migration authorized on ${root.id}; gate ${row.gate} resolved. Reviews/tests/safety remain required.`,
      ])
  }
  const after = issueList(object(payload(await command(["mol", "show", root.id]))).issues)
  if (
    resolutions.some(
      (row) =>
        after.find((issue) => issue.id === row.gate)?.status !== "closed" ||
        after.find((issue) => issue.id === row.step)?.status !== "closed",
    )
  )
    throw new Error("Routine migration readback failed; do not record approvals as declined")
}

/**
 * The open feature epic a run is already nested under, so a resume that names no epic keeps
 * the run's own parent even when that epic carries no spec_id. Another kind of parent, or a
 * closed epic, leaves the choice to the spec lookup.
 */
async function recordedEpic(root: Issue | undefined, command: Command): Promise<Issue | undefined> {
  if (root?.parent === undefined) return undefined
  const parent = issueList(await command(["show", root.parent]))[0]
  return parent?.issue_type === "epic" && !isRunRoot(parent) && parent.status !== "closed" ? parent : undefined
}

/**
 * The feature epic a run nests under: the named `epic`, or the epic an existing run already
 * sits under, or else the one open epic that carries this spec_id among `rows`. Several
 * candidates need an explicit choice; none leaves the run without a parent, as before.
 */
async function specEpic(spec: string, named: string | undefined, rows: Issue[], root: Issue | undefined, command: Command) {
  const recorded = named === undefined ? await recordedEpic(root, command) : undefined
  const id =
    named ??
    recorded?.id ??
    (() => {
      const open = rows.filter((row) => row.issue_type === "epic" && !isRunRoot(row) && row.status !== "closed")
      if (open.length > 1)
        throw new Error(
          `Several open epics carry spec_id ${spec} (${open.map((row) => row.id).join(", ")}); pass epic to choose one`,
        )
      return open[0]?.id
    })()
  if (id === undefined) return undefined
  const epic = recorded ?? issueList(await command(["show", id]))[0]
  if (epic?.issue_type !== "epic" || isRunRoot(epic)) throw new Error(`${id} is not a feature epic`)
  if (epic.status === "closed") throw new Error(`Epic ${id} is closed; reopen it or pass another epic`)
  if (epic.spec_id !== undefined && epic.spec_id !== spec)
    throw new Error(`Epic ${id} belongs to spec ${epic.spec_id}, not ${spec}`)
  return epic
}

const blocksOf = (epic: Issue) => (epic.dependencies ?? []).filter((link) => link.dependency_type === "blocks")

/**
 * Refuses an epic that already waits on a step of the run it would parent: that edge makes the
 * reparent a cycle, and nesting the run is what replaces it.
 */
function refuseBlocksOnRun(epic: Issue, run: Graph, root: string) {
  const steps = new Set([root, ...run.children.map((row) => row.id)])
  const onRun = blocksOf(epic).filter((link) => steps.has(link.id))
  if (onRun.length)
    throw new Error(
      `Epic ${epic.id} blocks on ${onRun.map((link) => link.id).join(", ")} of run ${root}, so nesting the run under it would be a cycle. Remove that edge first (bd dep remove ${epic.id} ${onRun[0]?.id}); the run's tasks under its implement step carry the order.`,
    )
}

/** Why an epic's open `blocks` edges would hide the run's steps, or nothing when it has none. */
function blockedEpicWarning(epic: Issue): string | undefined {
  const open = blocksOf(epic).filter((link) => link.status !== "closed")
  if (!open.length) return undefined
  return `Epic ${epic.id} waits on open ${open.map((link) => link.id).join(", ")} (blocks). bd marks every child of a blocked epic blocked, so no step of this run reaches bd ready until those close. Order specced epics with related edges and put the real order on task edges.`
}

/** The first free `--ref` for a run bonded under `epic`: `speckit`, then `speckit-2`, and so on. */
async function runRef(epic: string, command: Command): Promise<string> {
  const taken = new Set(issueList(await command(["list", "--parent", epic, "--all", "--limit", "0"])).map((row) => row.id))
  let ref = "speckit"
  for (let n = 2; taken.has(`${epic}.${ref}`); n++) ref = `speckit-${n}`
  return ref
}

type Placement = { kind: "ask"; result: StartResult } | { kind: "place"; move?: { title: string; parent: string } }

/**
 * Where an existing run goes once its epic is known. A run already under it stays; one under
 * another parent is refused; an unparented one moves, with its spec title, only after the
 * user's yes to REPARENT_REQUIRED. A no is recorded so the question is not asked again.
 */
async function placeExisting(
  root: Issue,
  epic: Issue,
  options: ResolvedOptions & { profile: Profile },
  command: Command,
): Promise<Placement> {
  const current = issueList(await command(["show", root.id]))[0] ?? root
  if (current.parent === epic.id || current.metadata?.reparent === "declined") return { kind: "place" }
  if (current.parent !== undefined)
    throw new Error(`Run ${root.id} is under ${current.parent}, not epic ${epic.id}; move it by hand or pass that epic`)
  refuseBlocksOnRun(epic, await moleculeGraph(root, command), root.id)
  const title = runTitle(options.spec, profileOf(current) ?? options.profile)
  if (options.reparent === undefined) {
    const question = `Move existing run ${root.id} under epic ${epic.id} and retitle it "${title}", so the spec's work shows under its epic? Yes or no.`
    return { kind: "ask", result: { status: "REPARENT_REQUIRED", root: root.id, epic: epic.id, question, text: question } }
  }
  if (options.reparent) return { kind: "place", move: { title, parent: epic.id } }
  await command([
    "update",
    root.id,
    "--set-metadata",
    "reparent=declined",
    "--append-notes",
    `Declined moving this run under epic ${epic.id}.`,
  ])
  return { kind: "place" }
}

/**
 * A new run: bonded as a parallel child of `epic`, so the root is the epic's child in the same
 * write and no blocks edge joins them, or poured on its own when the spec has no epic.
 */
async function createRun(spec: string, profile: Profile, mode: Approval, epic: Issue | undefined, command: Command) {
  const vars = ["--var", `feature=${spec}`, "--var", `autonomous=${mode}`, "--var", `title=${runTitle(spec, profile)}`]
  if (epic) {
    const ref = await runRef(epic.id, command)
    const bonded = object(
      payload(await command(["mol", "bond", profile, epic.id, "--type", "parallel", "--pour", "--ref", ref, ...vars])),
    )
    const id = bonded.id_mapping === undefined ? undefined : object(bonded.id_mapping)[profile]
    if (typeof id !== "string") throw new Error("Bond returned no root id; inspect the epic's children before retrying")
    return { id }
  }
  const poured = object(payload(await command(["mol", "pour", profile, ...vars])))
  if (typeof poured.new_epic_id !== "string")
    throw new Error("Pour returned no new_epic_id; inspect the created run before retrying")
  return { id: poured.new_epic_id }
}

/** Confirms the title and parent this start wrote, when it wrote them. */
function readBackPlacement(confirmed: Issue, title: string | undefined, parent: string | undefined) {
  if (title !== undefined && confirmed.title !== title)
    throw new Error(`Title readback failed for ${confirmed.id}; do not advance`)
  if (parent !== undefined && confirmed.parent !== parent)
    throw new Error(`Parent readback failed for ${confirmed.id}: expected epic ${parent}; do not advance`)
}

export async function startSpec(input: StartOptions, command: Command): Promise<StartResult> {
  const options = { ...input, spec: input.spec ?? (await specOfRoot(input.root, command)) }
  if (!/^[0-9]{3}-[a-z0-9-]+$/.test(options.spec)) throw new Error("Spec must be NNN-slug")
  const profile = options.profile ?? "speckit-feature"
  if (!PROFILES.includes(profile)) throw new Error("Unknown SpecKit profile")
  const requested = approval(options.approvals)
  // Migration only ever drops routine approvals, so its consent travels with the pending no.
  if (options.migrate !== undefined && requested !== "no")
    throw new Error(
      "migrate answers MIGRATION_REQUIRED only: send it with approvals=no (the pending choice) and the returned root, never the migration answer as approvals",
    )
  // Candidates by spec identity alone, so a legacy root without spec_dir is still found;
  // its metadata is validated only after one root is selected.
  const rows = issueList(await command(["query", `spec_id="${options.spec}"`, "--limit", "0"]))
  const roots = rows.filter(isRunRoot)
  if (roots.length > 1 && !options.root) throw new Error("Multiple runs exist; select an explicit root")
  let root = options.root ? issueList(await command(["show", options.root]))[0] : roots[0]
  if (options.root && (!root || root.spec_id !== options.spec || !isRunRoot(root)))
    throw new Error("Root does not belong to this spec")
  const { saved, mode: recordedMode } = recordedChoice(root, options.spec)
  const recorded = saved ?? (recordedMode === undefined ? undefined : inverse(recordedMode))
  if (recorded === "no" && requested === "yes")
    throw new Error("Cannot add approval gates to an existing ungated graph; start a new explicitly approved run")
  const selected = requested ?? saved
  if (!selected)
    return { status: "CHOICE_REQUIRED", root: root?.id, question: APPROVAL_QUESTION, text: APPROVAL_QUESTION }
  const migration = root !== undefined && selected === "no" && saved !== "no"
  if (root && saved === undefined && selected === "yes") {
    routineCheckpoints(
      root,
      options.spec,
      await moleculeGraph(root, command),
      true,
      "legacy run cannot claim approvals are enabled",
    )
  }
  if (root && migration && options.migrate !== true) {
    const question = `Explicitly migrate existing run ${root.id} to omit routine approvals, resolving only its routine formula approval gates while preserving history? Yes or no.`
    return { status: "MIGRATION_REQUIRED", root: root.id, question, text: question }
  }
  const epic = await specEpic(options.spec, options.epic, rows, root, command)
  const warnings = [epic && blockedEpicWarning(epic)].filter((warning): warning is string => !!warning)
  const placed = root && epic ? await placeExisting(root, epic, { ...options, profile }, command) : undefined
  if (placed?.kind === "ask") return placed.result
  const move = placed?.move
  if ((saved === undefined || migration) && !options.decision?.trim())
    throw new Error("Record the explicit user decision before creating or migrating a workflow")
  if (root && migration) await migrateRoutine(root, options, command)
  const mode = selected === "yes" ? "no" : "yes"
  const fresh = !root
  root ??= await createRun(options.spec, profile, mode, epic, command)
  const title = fresh ? runTitle(options.spec, profile) : move?.title
  if (move)
    await command([
      "update",
      root.id,
      "--parent",
      move.parent,
      "--title",
      move.title,
      "--append-notes",
      `Moved under epic ${move.parent} and retitled with the user's consent.`,
    ])
  if (saved === undefined || migration)
    await command([
      "update",
      root.id,
      "--spec-id",
      options.spec,
      "--set-metadata",
      `spec_dir=specs/${options.spec}`,
      "--set-metadata",
      `human_approvals=${selected}`,
      "--set-metadata",
      `autonomous=${mode}`,
      "--append-notes",
      `Routine approvals: ${selected}. Explicit user decision: ${options.decision}`,
    ])
  const confirmed = issueList(await command(["show", root.id]))[0]
  if (confirmed?.metadata?.human_approvals !== selected || confirmed.metadata.autonomous !== mode)
    throw new Error(`Approval choice readback failed for ${root.id}; do not advance`)
  readBackPlacement(confirmed, title, fresh ? epic?.id : move?.parent)
  const nested = epic && confirmed.parent === epic.id ? ` under epic ${epic.id}` : ""
  const notes = warnings.map((warning) => ` Warning: ${warning}`).join("")
  return {
    status: "READY",
    root: root.id,
    ...(epic ? { epic: epic.id } : {}),
    humanApprovals: selected,
    autonomous: mode,
    ...(warnings.length ? { warnings } : {}),
    text: `${options.spec} / ${root.id}${nested}: human approvals=${selected}; autonomous=${mode}. Routine clarify, analyze, and verification sign-offs ${selected === "yes" ? "enabled" : "omitted"}. Reviews, verification, tests, and consequential safety/provider confirmations remain required. Only actual dependency consumers wait.${notes}`,
  }
}
