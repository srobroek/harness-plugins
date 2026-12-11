/**
 * The exact-head approval and green-check preconditions `delivery_land` applies when
 * asked (`requireApproval`, `requireGreenChecks`), so the shepherd's checks hold
 * whoever calls the tool.
 *
 * Both are read from the forge, never from a caller's claim, and both are bound to the
 * head the merge will be bound to. A read that fails, or a payload this module cannot
 * read, refuses: an unknown approval is not an approval.
 */

import {
  commitChecks,
  githubChecks,
  isBotAuthor,
  own,
  type Precondition,
  githubApproval as sharedApproval,
  str,
  verdictCommenters,
} from "@srobroek/opencode-lib/pr-approval"
import type { CliResult, CliRunner } from "./forge-adapter.ts"

export { githubChecks, type Precondition }


type Bound = {
  forge: "github" | "gitlab"
  /** `HOST/PATH`, the `--repo` every forge command is given. */
  cliRepo: string
  /** The GitLab project path, for `glab api`. */
  nameWithOwner: string
  forgeHost: string
  number: string
  /** The lower-case whole head oid the merge is bound to. */
  head: string
  env: Readonly<Record<string, string>>
  timeoutMs: number
}

type Parsed = { ok: true; value: unknown } | { ok: false; reason: string }

function parse(argv: readonly string[], result: CliResult, allowExit = false): Parsed {
  const label = argv.join(" ")
  if (!result.ok || result.error !== undefined)
    return { ok: false, reason: `${label}: observed ${result.error ?? "no completion"}, expected exit 0` }
  if (!allowExit && result.exitCode !== 0) {
    const stderr = result.stderr.trim()
    return {
      ok: false,
      reason: `${label}: observed exit ${result.exitCode}, expected exit 0${stderr === "" ? "" : `; stderr: ${stderr.slice(0, 400)}`}`,
    }
  }
  try {
    return { ok: true, value: JSON.parse(result.stdout) }
  } catch {
    return { ok: false, reason: `${label}: observed unparseable output (exit ${result.exitCode}), expected JSON` }
  }
}

/**
 * GitHub approval for exactly `head`: an `APPROVED` review of it, or a `VERDICT: APPROVE` comment naming it.
 * The comment counts from the PR author (GitHub refuses a self-approval), or, on a bot's PR, from one of
 * `writers`: the commenters `readApproval` found to have write or admin access.
 */
export const githubApproval = (payload: unknown, head: string, writers?: ReadonlySet<string>): Precondition =>
  sharedApproval(payload, head, { commentVerdict: true, writers })

/** Repository permissions that may approve a bot's PR by comment. */
const WRITE_PERMISSIONS = new Set(["admin", "write"])

/**
 * The bot-PR verdict commenters with write or admin access, read from
 * `collaborators/<login>/permission`. A failed read leaves that commenter out and is reported, so an
 * unknown permission never approves.
 */
async function readWriters(run: CliRunner, bound: Bound, logins: readonly string[]): Promise<{ writers: Set<string>; failure?: string }> {
  const writers = new Set<string>()
  let failure: string | undefined
  const reads = logins.map(async (who) => {
    const argv = ["gh", "api", `repos/${bound.nameWithOwner}/collaborators/${encodeURIComponent(who)}/permission`, "--hostname", bound.forgeHost]
    const read = parse(argv, await run(argv, { timeoutMs: bound.timeoutMs, env: bound.env }))
    if (!read.ok) failure ??= read.reason
    else if (WRITE_PERMISSIONS.has(str(read.value, "permission") ?? "")) writers.add(who)
  })
  await Promise.all(reads)
  return { writers, failure }
}

/**
 * GitLab approval: the approvals endpoint reports `approved: true` and the merge
 * request's `sha` is the head. GitLab does not bind an approval to a commit; a project
 * that keeps approvals across pushes can therefore pass this with an older review, so the
 * evidence says `exactHead: false` and an unattended merge does not count it as verified.
 */
export function gitlabApproval(approvals: unknown, head: string): Precondition {
  const sha = str(approvals, "sha")?.trim().toLowerCase()
  if (own(approvals, "approved") !== true)
    return { ok: false, reason: "approval: observed approved false, expected an approved merge request" }
  if (sha !== undefined && sha !== head)
    return { ok: false, reason: `approval: observed sha ${sha}, expected head ${head}` }
  const by = own(approvals, "approved_by")
  const names = Array.isArray(by) ? by.map((entry) => str(own(entry, "user"), "username")).filter(Boolean) : []
  return { ok: true, evidence: { kind: "gitlab-approvals", approvedBy: names, exactHead: false } }
}

/** GitLab checks: the head pipeline succeeded and ran on the head. Pure: takes the merge request payload. */
export function gitlabChecks(mr: unknown, head: string): Precondition {
  const pipeline = own(mr, "head_pipeline")
  const status = str(pipeline, "status")
  const sha = str(pipeline, "sha")?.trim().toLowerCase()
  if (status !== "success")
    return { ok: false, reason: `checks: observed head pipeline status ${JSON.stringify(status)}, expected "success"` }
  if (sha !== head)
    return { ok: false, reason: `checks: observed head pipeline sha ${JSON.stringify(sha ?? null)}, expected ${head}` }
  return { ok: true, evidence: { pipeline: own(pipeline, "id") ?? null } }
}

/** Read and judge the approval artifact for the bound head. */
export async function readApproval(run: CliRunner, bound: Bound): Promise<Precondition> {
  if (bound.forge === "github") {
    const argv = ["gh", "pr", "view", bound.number, "--repo", bound.cliRepo, "--json", "author,reviews,comments"]
    const payload = parse(argv, await run(argv, { timeoutMs: bound.timeoutMs, env: bound.env }))
    if (!payload.ok) return payload
    if (!isBotAuthor(payload.value)) return githubApproval(payload.value, bound.head)
    // shortcut: write access is read when landing, not when the comment was posted; a reviewer who has
    // lost access since no longer counts, and one granted access since does. Guards an honest mistake, not a hostile writer.
    const { writers, failure } = await readWriters(run, bound, verdictCommenters(payload.value, bound.head))
    const result = githubApproval(payload.value, bound.head, writers)
    return result.ok || failure === undefined ? result : { ok: false, reason: `${result.reason}; ${failure}` }
  }
  const project = encodeURIComponent(bound.nameWithOwner)
  const argv = [
    "glab",
    "api",
    `projects/${project}/merge_requests/${bound.number}/approvals`,
    "--hostname",
    bound.forgeHost,
  ]
  const payload = parse(argv, await run(argv, { timeoutMs: bound.timeoutMs, env: bound.env }))
  return payload.ok ? gitlabApproval(payload.value, bound.head) : payload
}

/** Read and judge the checks for the bound head. */
export async function readChecks(run: CliRunner, bound: Bound): Promise<Precondition> {
  if (bound.forge === "github") {
    // Read by commit, not by PR number: `gh pr checks` reports whatever head the PR has when it runs, which a push
    // after the head was bound can change.
    const read = async (endpoint: "check-runs" | "status"): Promise<Parsed> => {
      const argv = ["gh", "api", `repos/${bound.nameWithOwner}/commits/${bound.head}/${endpoint}`, "--hostname", bound.forgeHost, "--paginate", "--slurp"]
      return parse(argv, await run(argv, { timeoutMs: bound.timeoutMs, env: bound.env }))
    }
    const [runs, status] = await Promise.all([read("check-runs"), read("status")])
    if (!runs.ok) return runs
    if (!status.ok) return status
    return commitChecks({ runs: runs.value, status: status.value, required: undefined })
  }
  const project = encodeURIComponent(bound.nameWithOwner)
  const argv = ["glab", "api", `projects/${project}/merge_requests/${bound.number}`, "--hostname", bound.forgeHost]
  const payload = parse(argv, await run(argv, { timeoutMs: bound.timeoutMs, env: bound.env }))
  return payload.ok ? gitlabChecks(payload.value, bound.head) : payload
}
