/** No-questions policy and write lanes while a run is armed. Pure. */

import { commitChecks, own, requiredContexts, reviewApproval, str, usesMergeQueue } from "@srobroek/opencode-lib/pr-approval"

/** Tools that ask the user something and wait. */
export const ASK_TOOLS: ReadonlySet<string> = new Set(["question", "parley_ask", "parley_wait", "parley_end", "ask_user", "ask_followup_question"])

/** Whether `tool` (direct or a Code Mode path such as `parley.ask`) asks the user. */
export function isAskTool(tool: string): boolean {
  const name = tool.replace(/^tools\./, "").replace(/[.-]/g, "_").toLowerCase()
  return ASK_TOOLS.has(name)
}

export const DENY_QUESTION =
  "autopilot is armed: never ask the user. Decide reversible items, log them with autopilot_log (type decision), park irreversible ones as a blocker, and continue."

const ASKING = [/\?\s*$/, /\b(should I|shall I|do you want|would you like|let me know|which (one|option) do you)\b/i]

/** Whether the final text of a turn hands a question to the user. */
export function endsWithQuestion(text: string): boolean {
  const paragraphs = text.trim().split(/\n\s*\n/)
  const last = paragraphs.at(-1)?.trim() ?? ""
  if (last === "") return false
  return ASKING.some((pattern) => pattern.test(last))
}

export const REPROMPT =
  "autopilot is armed and the user is away: do not ask. Pick the most likely answer for anything reversible and log it with autopilot_log (type decision); log irreversible or outward-facing items as a blocker with parked: true. Then continue with the next item."

/** Agents that never write to a checkout, so they run without a write lane. */
export const READ_ONLY_AGENTS: ReadonlySet<string> = new Set([
  "explore",
  "researcher",
  "code-reviewer",
  "pr-reviewer",
  "security-auditor",
  "adversarial-challenger",
  "seance",
  "debug",
  "operator",
  "plan",
])

/** Whether a subagent of `agent` takes one of the run's write lanes. An unknown agent does. */
export function holdsLane(agent: string | undefined): boolean {
  return agent === undefined || !READ_ONLY_AGENTS.has(agent)
}

// --- permission auto-allow ---------------------------------------------------------------------

/** The kinds of effect the permission hook sees. */
export type Effect = "allow" | "deny" | "ask"

/** Resolves a path to its real path, or `undefined` when it does not exist. */
export type Canon = (path: string) => string | undefined

export const EXTERNAL_DIRECTORY = "external_directory"
export const MERGE_ACTION = "autopilot_merge"
/** delivery's landing tool, whose pi form asks autopilot before its own merge dialog. */
export const LAND_ACTION = "delivery_land"

/**
 * Whether an `external_directory` ask is for exactly `<root>/*` of one of the run's confirmed
 * worktree `roots`. Both sides are compared by real path, so an alias of a root matches and a
 * sibling that shares the prefix, a path under the root, or a symlink leading outside does not.
 * Only an `ask` is ever turned into an allow.
 */
export function ownWorktreeAsk(input: { action: string; effect: Effect; resources: ReadonlyArray<string>; roots: readonly string[]; canon: Canon }): boolean {
  if (input.effect !== "ask" || input.action !== EXTERNAL_DIRECTORY) return false
  if (input.resources.length === 0 || input.roots.length === 0) return false
  const real = new Set(input.roots.flatMap((root) => input.canon(root) ?? []))
  return input.resources.every((resource) => {
    if (!resource.endsWith("/*")) return false
    const root = resource.slice(0, -2)
    if (!root.startsWith("/") || /[*?]/.test(root)) return false
    const resolved = input.canon(root)
    return resolved !== undefined && real.has(resolved)
  })
}

/**
 * Whether an `external_directory` ask is for `<dir>/*` where `dir` is `root`, the real path of the
 * one export directory the run made last (already checked to be a plain directory), or a directory
 * under it. A host may ask for the directory that holds a file, so a reader of an exported file may
 * ask for a subdirectory; the host's types give the resource only as an opaque string, so both
 * forms are accepted and both stay inside that one directory. Real paths are compared, so a symlink
 * inside the export that leads outside, a `..` climb and a sibling sharing the prefix all fail. Only
 * an `ask` is ever turned into an allow.
 *
 * This is a directory grant, not a read grant: the ask carries no read/write distinction (see
 * `PermissionEvaluation`: action, resources, metadata, the originating tool call id), and when the
 * user's rules allow `edit` for paths, `external_directory` is the only prompt between a model and a
 * write there. The directory is therefore model-writable, and the integrity of what a reviewer reads
 * comes from the export's manifest (`verifyExport`), never from this permission.
 */
export function reviewExportAsk(input: { action: string; effect: Effect; resources: ReadonlyArray<string>; root: string | undefined; canon: Canon }): boolean {
  const { root } = input
  if (input.effect !== "ask" || input.action !== EXTERNAL_DIRECTORY || root === undefined || input.resources.length === 0) return false
  return input.resources.every((resource) => {
    if (!resource.endsWith("/*")) return false
    const dir = resource.slice(0, -2)
    if (!dir.startsWith("/") || /[*?]/.test(dir)) return false
    const resolved = input.canon(dir)
    return resolved !== undefined && (resolved === root || resolved.startsWith(`${root}/`))
  })
}

const FULL_SHA = /^[0-9a-f]{40}$/

/** The permission resource of one merge: `<pr>@<sha>`. */
export function mergeResource(pr: number | string, sha: string): string {
  return `${pr}@${sha}`
}

/** Whether an `autopilot_merge` ask for one `<pr>@<sha>` is covered by the `merge` grant. */
export function grantedMergeAsk(input: { action: string; effect: Effect; resources: ReadonlyArray<string>; allow: readonly string[] }): boolean {
  if (input.effect !== "ask" || input.action !== MERGE_ACTION || !input.allow.includes("merge")) return false
  const [resource, ...rest] = input.resources
  return rest.length === 0 && resource !== undefined && /^\d+@[0-9a-f]{40}$/.test(resource)
}

/**
 * Whether a `delivery_land` ask is covered by the `merge` grant: one `<owner>/<name>#<number>@<sha>` resource, a
 * merge (not only the proof of a MERGED request), no deletion-on-merge setting, and the facts delivery checked on
 * the forge for that head: an approval and green checks, the same bar `autopilot_merge` holds a merge to.
 */
export function grantedLandAsk(input: {
  action: string
  effect: Effect
  resources: ReadonlyArray<string>
  facts?: Readonly<Record<string, unknown>> | undefined
  allow: readonly string[]
}): boolean {
  if (input.effect !== "ask" || input.action !== LAND_ACTION || !input.allow.includes("merge")) return false
  const [resource, ...rest] = input.resources
  if (rest.length !== 0 || resource === undefined || !/^[^\s#@]+#\d+@[0-9a-f]{40}$/.test(resource)) return false
  const facts = input.facts ?? {}
  return typeof facts.merge === "string" && facts.setupAutoDelete === false && facts.approvalVerified === true && facts.checksVerified === true
}

const text = (holder: unknown, key: string): string | undefined => str(holder, key) ?? undefined

export const MERGE_METHODS = ["squash", "rebase", "merge"] as const
export type MergeMethod = (typeof MERGE_METHODS)[number]

/** Why `method` may not be used on the repository, from `gh repo view --json squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed`. */
function methodRefusal(repo: unknown, method: string): string | undefined {
  if (!(MERGE_METHODS as readonly string[]).includes(method)) return `method must be one of ${MERGE_METHODS.join(", ")}`
  const flag = { squash: "squashMergeAllowed", rebase: "rebaseMergeAllowed", merge: "mergeCommitAllowed" }[method as MergeMethod]
  return own(repo, flag) === true ? undefined : `method ${method} is not allowed by the repository (or its settings were unreadable)`
}

/**
 * What the plugin's own review says about a merge: `granted` is the `self-review` grant, and
 * `approvedSha` the head a verified review record approved (`undefined` when there is none).
 */
export type Witnessed = { granted: boolean; approvedSha: string | undefined }

/** Whether a witnessed review stands in for the forge approval of `sha`: the grant is set and the record approves exactly that head. */
export function witnessedApproval(witnessed: Witnessed | undefined, sha: string): boolean {
  return witnessed?.granted === true && witnessed.approvedSha !== undefined && witnessed.approvedSha.toLowerCase() === sha.toLowerCase()
}

/**
 * Why a PR may not be merged at `sha` with `method`, or `undefined` when it may. `view` is `gh pr
 * view --json state,headRefOid,baseRefName,author`; `reviews`, `comments`, `runs` and `status` are
 * the REST payloads for the PR's reviews, its issue comments and the commit's check runs and status; `protection` and `rules` are
 * the base branch's required-status-checks protection and rulesets, `undefined` when unreadable (which refuses). Approval is a review by someone other than the
 * author on exactly `sha`, or the author's own `VERDICT: APPROVE` comment naming `sha`: the tool
 * runs only under the user's `merge` grant, so that grant, not a second account, authorizes the
 * merge, and the comment records which head was reviewed. A request for changes still refuses. A
 * `witnessed` review under the `self-review` grant replaces that approval and nothing else.
 * Anything unreadable refuses.
 */
export function mergeRefusal(input: {
  sha: string
  method: string
  view: unknown
  reviews: unknown
  comments: unknown
  runs: unknown
  status: unknown
  protection: unknown
  rules: unknown
  repo: unknown
  witnessed?: Witnessed
}): string | undefined {
  const sha = input.sha.toLowerCase()
  if (!FULL_SHA.test(sha)) return "sha must be the full 40-digit head commit"
  const head = text(input.view, "headRefOid")?.toLowerCase()
  if (head !== sha) return `PR head is ${head ?? "unreadable"}, not the reviewed ${sha}; review the new head first`
  const state = text(input.view, "state")
  if (state !== "OPEN") return `PR state is ${state ?? "unreadable"}, expected OPEN`
  const method = methodRefusal(input.repo, input.method)
  if (method !== undefined) return method
  // The only requirement a witnessed review replaces is the forge's approval; everything else still applies.
  if (!witnessedApproval(input.witnessed, sha)) {
    const approval = reviewApproval(input.reviews, text(own(input.view, "author"), "login") ?? null, sha, { comments: input.comments })
    if (!approval.ok) return approval.reason
  }
  if (usesMergeQueue(input.rules)) return "the base branch uses a merge queue; merge queues unsupported"
  const required = requiredContexts(input.protection, input.rules, { requireBoth: true })
  const checks = commitChecks({ runs: input.runs, status: input.status, required, requireKnown: true })
  return checks.ok ? undefined : checks.reason
}

// --- recorded worktree roots -------------------------------------------------------------------

/** A recorded worktree root: where it was, what it resolved to, and which inode it was. */
export type RootIdentity = { path: string; real: string; dev: string; ino: string }

/** What `lstat` says about a path (the last component is not followed). */
export type Probe = { isDirectory: boolean; isSymbolicLink: boolean; dev: string; ino: string }
export type Lstat = (path: string) => Probe | undefined

/** The identity of `path` when it is a plain directory (not a symlink), else `undefined`. */
export function identifyRoot(path: string, lstat: Lstat, canon: Canon): RootIdentity | undefined {
  const stat = lstat(path)
  const resolved = canon(path)
  if (stat === undefined || resolved === undefined || !stat.isDirectory || stat.isSymbolicLink) return undefined
  return { path, real: resolved, dev: stat.dev, ino: stat.ino }
}

/** Whether `root` is still the directory that was recorded: same inode, same device, same real path, still not a symlink. */
export function rootIntact(root: RootIdentity, lstat: Lstat, canon: Canon): boolean {
  const now = identifyRoot(root.path, lstat, canon)
  return now !== undefined && now.real === root.real && now.dev === root.dev && now.ino === root.ino
}

/**
 * Whether a child session's directory is a worktree the run may record: the child can write
 * (not a read-only agent), the project lists the directory, it is not the primary checkout, and it
 * carries the linked-worktree marker.
 */
export function recordableLane(input: { agent: string | undefined; directory: string; listed: ReadonlySet<string>; primary: ReadonlySet<string>; canon: Canon; linked: (directory: string) => boolean }): boolean {
  if (!holdsLane(input.agent)) return false
  const resolved = input.canon(input.directory)
  return resolved !== undefined && input.listed.has(resolved) && !input.primary.has(resolved) && input.linked(input.directory)
}

/**
 * Whether the PR really merged at `sha`. `view` is `gh pr view --json
 * state,headRefOid,mergeCommit,autoMergeRequest` read after the merge call. Success needs MERGED, the
 * reviewed head, a merge commit and no auto-merge request.
 */
export function mergeOutcome(view: unknown, sha: string): { ok: true } | { ok: false; reason: string } {
  const state = text(view, "state")
  const head = text(view, "headRefOid")?.toLowerCase()
  if (view === undefined) return { ok: false, reason: "could not read the PR after merging, so the merge is unconfirmed" }
  if (state !== "MERGED") return { ok: false, reason: `PR is ${state ?? "unreadable"} after the merge call, not MERGED` }
  if (head !== sha) return { ok: false, reason: `PR merged at ${head ?? "an unreadable head"}, not the reviewed ${sha}` }
  if (own(view, "mergeCommit") == null) return { ok: false, reason: "PR is MERGED but has no merge commit" }
  if (own(view, "autoMergeRequest") != null) return { ok: false, reason: "PR is MERGED but an auto-merge request is still recorded" }
  return { ok: true }
}

/** Why the PR no longer matches what was checked, from a re-read of `baseRefName,headRefOid` just before the merge; `undefined` when it still does. */
export function mergeDrift(input: { view: unknown; base: string; sha: string }): string | undefined {
  const base = text(input.view, "baseRefName")
  const head = text(input.view, "headRefOid")?.toLowerCase()
  if (base === undefined || head === undefined) return "PR base or head unreadable just before merging"
  if (base !== input.base) return `PR base changed from ${input.base} to ${base} after its protection was read`
  if (head !== input.sha) return `PR head is ${head}, not the reviewed ${input.sha}`
  return undefined
}

/** The result of `gh api -X PUT repos/{o}/{r}/pulls/{n}/merge`: success needs `merged: true` and a `sha`; any non-2xx is a refusal with its status and message. */
export function mergeResponse(result: { ok: boolean; stdout: string; stderr: string }): { ok: true; sha: string } | { ok: false; reason: string } {
  let body: unknown
  try {
    body = JSON.parse(result.stdout)
  } catch {
    body = undefined
  }
  if (!result.ok) {
    const status = /HTTP (\d{3})/.exec(result.stderr)?.[1]
    const message = text(body, "message") ?? result.stderr.trim().slice(0, 300)
    return { ok: false, reason: status === undefined ? `merge failed: ${message}` : `merge refused by GitHub (HTTP ${status}): ${message}` }
  }
  if (body === undefined) return { ok: false, reason: "merge response unreadable" }
  if (own(body, "merged") !== true) return { ok: false, reason: `merge response did not say merged: ${text(body, "message") ?? "no message"}` }
  const sha = text(body, "sha")
  return sha === undefined ? { ok: false, reason: "merge response carried no sha" } : { ok: true, sha }
}
