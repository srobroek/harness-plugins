import { describe, expect, test } from "bun:test"
import { githubApproval, githubChecks, gitlabApproval, gitlabChecks, readApproval } from "./approval.ts"
import type { CliResult } from "./forge-adapter.ts"

const HEAD = "0123456789abcdef0123456789abcdef01234567"
const OLD = "1111111111111111111111111111111111111111"

describe("githubApproval", () => {
  test("an APPROVED review for the exact head approves", () => {
    const payload = {
      author: { login: "me" },
      reviews: [{ state: "APPROVED", author: { login: "you" }, commit: { oid: HEAD.toUpperCase() } }],
      comments: [],
    }
    expect(githubApproval(payload, HEAD)).toEqual({
      ok: true,
      evidence: { kind: "review", reviewer: "you", commit: HEAD },
    })
  })

  test("an APPROVED review for another head does not", () => {
    const payload = { author: { login: "me" }, reviews: [{ state: "APPROVED", commit: { oid: OLD } }], comments: [] }
    const result = githubApproval(payload, HEAD)
    expect(result.ok).toBe(false)
  })

  test("a VERDICT comment counts only from the author's own account and only naming the head", () => {
    const comment = (login: string, body: string) => ({
      author: { login: "me" },
      reviews: [],
      comments: [{ author: { login }, body }],
    })
    expect(githubApproval(comment("me", `VERDICT: APPROVE — reviewed ${HEAD}`), HEAD).ok).toBe(true)
    expect(githubApproval(comment("someone", `VERDICT: APPROVE ${HEAD}`), HEAD).ok).toBe(false)
    expect(githubApproval(comment("me", `VERDICT: APPROVE ${OLD}`), HEAD).ok).toBe(false)
    expect(githubApproval(comment("me", `looks fine\nVERDICT: APPROVE ${HEAD}`), HEAD).ok).toBe(false)
    expect(githubApproval(comment("me", `VERDICT: REQUEST-CHANGES ${HEAD}`), HEAD).ok).toBe(false)
  })

  test("a payload without the arrays refuses", () => {
    expect(githubApproval({}, HEAD).ok).toBe(false)
    expect(githubApproval(null, HEAD).ok).toBe(false)
  })

  test("on a bot's PR only the Reviewed line binds, even for a commenter passed as a writer", () => {
    const bot = (body: string) => ({ author: { login: "app/renovate", is_bot: true }, reviews: [], comments: [{ author: { login: "srobroek" }, body }] })
    const writers = new Set(["srobroek"])
    expect(githubApproval(bot(`VERDICT: APPROVE\nReviewed ${OLD}.\nNew head ${HEAD} awaits review.`), HEAD, writers).ok).toBe(false)
    expect(githubApproval(bot(`VERDICT: APPROVE\nReviewed ${HEAD}.`), HEAD, writers).ok).toBe(true)
    expect(githubApproval(bot(`VERDICT: APPROVE -- withdrawn\nReviewed ${HEAD}.`), HEAD, writers).ok).toBe(false)
  })

  test("on a bot's PR the bot never approves itself, even when passed as a writer", () => {
    const payload = { author: { login: "app/renovate", is_bot: true }, reviews: [], comments: [{ author: { login: "renovate[bot]" }, body: `VERDICT: APPROVE\nReviewed ${HEAD}.` }] }
    expect(githubApproval(payload, HEAD, new Set(["renovate[bot]"])).ok).toBe(false)
  })
})

describe("readApproval on a bot-authored PR", () => {
  const bound = {
    forge: "github" as const,
    cliRepo: "github.com/o/r",
    nameWithOwner: "o/r",
    forgeHost: "github.com",
    number: "13",
    head: HEAD,
    env: {},
    timeoutMs: 1000,
  }
  const ok = (value: unknown): CliResult => ({ ok: true, exitCode: 0, stdout: JSON.stringify(value), stderr: "" })
  const botPr = (...comments: { login: string; body: string }[]) => ({
    author: { login: "app/renovate", is_bot: true },
    reviews: [],
    comments: comments.map(({ login, body }) => ({ author: { login }, body })),
  })
  /** Answers the PR view with `pr`, and each permission read from `permissions` (login to permission or a failed read). */
  function runner(pr: unknown, permissions: Record<string, string | CliResult>) {
    const asked: string[] = []
    const run = (argv: string[]): CliResult => {
      if (argv[1] === "pr" && argv[2] === "view") return ok(pr)
      const who = /^repos\/o\/r\/collaborators\/(.+)\/permission$/.exec(argv[2] ?? "")?.[1]
      if (argv[1] === "api" && who !== undefined) {
        asked.push(decodeURIComponent(who))
        const answer = permissions[decodeURIComponent(who)] ?? "none"
        return typeof answer === "string" ? ok({ permission: answer }) : answer
      }
      throw new Error(`unexpected ${argv.join(" ")}`)
    }
    return { run, asked }
  }

  test("an exact VERDICT line approves with trailing whitespace or CRLF line ends", async () => {
    for (const body of [`VERDICT: APPROVE \t\nReviewed ${HEAD}.`, `VERDICT: APPROVE\r\nReviewed ${HEAD}.\r\n`]) {
      const { run } = runner(botPr({ login: "srobroek", body }), { srobroek: "write" })
      expect((await readApproval(run, bound)).ok).toBe(true)
    }
  })

  test("a writer's VERDICT comment whose Reviewed line names the head approves, for write and admin", async () => {
    for (const permission of ["write", "admin"]) {
      const { run, asked } = runner(botPr({ login: "srobroek", body: `VERDICT: APPROVE\nReviewed ${HEAD}.\n\nNo findings.` }), { srobroek: permission })
      expect(await readApproval(run, bound)).toEqual({
        ok: true,
        evidence: { kind: "verdict-comment", reviewer: "srobroek", commit: HEAD, botAuthor: "app/renovate" },
      })
      expect(asked).toEqual(["srobroek"])
    }
  })

  test("an edited comment that reviewed an older head and mentions the new head elsewhere does not count", async () => {
    const body = `VERDICT: APPROVE\nReviewed ${OLD}.\n\nEdit: the head is now ${HEAD}, which still awaits review.`
    const { run, asked } = runner(botPr({ login: "srobroek", body }), { srobroek: "admin" })
    expect((await readApproval(run, bound)).ok).toBe(false)
    expect(asked).toEqual([])
  })

  test("the head counts only on the second line, as exactly Reviewed <40-char sha>.", async () => {
    for (const body of [
      `VERDICT: APPROVE ${HEAD}`,
      `VERDICT: APPROVE\n\nReviewed ${HEAD}.`,
      `VERDICT: APPROVE\nReviewed ${HEAD}`,
      `VERDICT: APPROVE\nReviewed ${HEAD.slice(0, 12)}.`,
      `VERDICT: APPROVE\nI reviewed ${HEAD}.`,
      `VERDICT: REQUEST_CHANGES\nReviewed ${HEAD}.`,
      `VERDICT: APPROVE -- withdrawn\nReviewed ${HEAD}.`,
      `VERDICT: APPROVE (withdrawn)\nReviewed ${HEAD}.`,
      `VERDICT:APPROVE\nReviewed ${HEAD}.`,
    ]) {
      const { run, asked } = runner(botPr({ login: "srobroek", body }), { srobroek: "admin" })
      expect((await readApproval(run, bound)).ok).toBe(false)
      expect(asked).toEqual([])
    }
  })

  test("the bot's own VERDICT comment does not count, and its permission is never read", async () => {
    for (const login of ["app/renovate", "renovate[bot]", "Renovate"]) {
      const { run, asked } = runner(botPr({ login, body: `VERDICT: APPROVE\nReviewed ${HEAD}.` }), { [login]: "admin" })
      const result = await readApproval(run, bound)
      expect(result).toEqual({
        ok: false,
        reason: `approval: observed 0 APPROVED review(s), none for head ${HEAD}, and no "VERDICT: APPROVE" comment with "Reviewed ${HEAD}." as its second line by an account with write access (the PR author app/renovate is a bot, so its own comments do not count); expected an approval artifact on the PR for the exact head`,
      })
      expect(asked).toEqual([])
    }
  })

  test("a writer's VERDICT comment naming another head does not count", async () => {
    const { run, asked } = runner(botPr({ login: "srobroek", body: `VERDICT: APPROVE\nReviewed ${OLD}.` }), { srobroek: "admin" })
    expect((await readApproval(run, bound)).ok).toBe(false)
    expect(asked).toEqual([])
  })

  test("a VERDICT comment from an account without write access does not count", async () => {
    for (const permission of ["read", "none"]) {
      const { run, asked } = runner(botPr({ login: "visitor", body: `VERDICT: APPROVE\nReviewed ${HEAD}.` }), { visitor: permission })
      expect((await readApproval(run, bound)).ok).toBe(false)
      expect(asked).toEqual(["visitor"])
    }
  })

  test("a failed permission read refuses and says so", async () => {
    const failed: CliResult = { ok: true, exitCode: 1, stdout: "", stderr: "HTTP 502" }
    const { run } = runner(botPr({ login: "srobroek", body: `VERDICT: APPROVE\nReviewed ${HEAD}.` }), { srobroek: failed })
    const result = await readApproval(run, bound)
    expect(result.ok).toBe(false)
    expect(result.ok ? "" : result.reason).toContain("collaborators/srobroek/permission --hostname github.com: observed exit 1, expected exit 0; stderr: HTTP 502")
  })

  test("on a human's PR the author's comment still counts and no permission is read", async () => {
    const pr = { author: { login: "srobroek", is_bot: false }, reviews: [], comments: [{ author: { login: "srobroek" }, body: `VERDICT: APPROVE ${HEAD}` }] }
    const { run, asked } = runner(pr, {})
    expect(await readApproval(run, bound)).toEqual({ ok: true, evidence: { kind: "verdict-comment", reviewer: "srobroek", commit: HEAD } })
    expect(asked).toEqual([])
  })
})

describe("githubChecks", () => {
  test("pass and skipping are green", () => {
    expect(githubChecks([{ bucket: "pass" }, { bucket: "skipping" }])).toEqual({ ok: true, evidence: { checks: 2 } })
  })

  test("pending, failing, or no checks refuse", () => {
    expect(githubChecks([{ name: "a", bucket: "pending" }])).toMatchObject({ ok: false })
    expect(githubChecks([{ name: "a", bucket: "fail" }])).toMatchObject({ ok: false })
    expect(githubChecks([])).toMatchObject({ ok: false })
    expect(githubChecks({})).toMatchObject({ ok: false })
  })
})

describe("gitlab", () => {
  test("approvals need approved true at the head", () => {
    expect(gitlabApproval({ approved: true, sha: HEAD, approved_by: [{ user: { username: "you" } }] }, HEAD)).toEqual({
      ok: true,
      evidence: { kind: "gitlab-approvals", approvedBy: ["you"], exactHead: false },
    })
    expect(gitlabApproval({ approved: false, sha: HEAD }, HEAD).ok).toBe(false)
    expect(gitlabApproval({ approved: true, sha: OLD }, HEAD).ok).toBe(false)
  })

  test("checks need a successful head pipeline on the head", () => {
    expect(gitlabChecks({ head_pipeline: { id: 7, status: "success", sha: HEAD } }, HEAD)).toEqual({
      ok: true,
      evidence: { pipeline: 7 },
    })
    expect(gitlabChecks({ head_pipeline: { status: "running", sha: HEAD } }, HEAD).ok).toBe(false)
    expect(gitlabChecks({ head_pipeline: { status: "success", sha: OLD } }, HEAD).ok).toBe(false)
    expect(gitlabChecks({}, HEAD).ok).toBe(false)
  })
})
