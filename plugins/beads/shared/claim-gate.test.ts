import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { resolveBdTargets } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import type { BdRun } from "../opencode/src/gate-admission.ts"
import {
  ancestorReservations,
  CLAIM_GATE,
  closeEvidenceRefusal,
  decideBeadWork,
  EPIC_HOST_GATE,
  EVIDENCE_GATE,
  existingDirectory,
  hasCheckableEvidence,
  heldClaimArgs,
  holdsClaim,
  type IssueRow,
  issueRows,
  RECLAIM_HOST_GATE,
  reclaimRefusal,
  reservedElsewhere,
  unclaimedBeads,
  WRITE_CLAIM_GATE,
  workSites,
  writeClaimRefusal,
} from "./claim-gate.ts"

const root = mkdtempSync(join(tmpdir(), "claim-gate-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const ACTOR = "pi/root"

type Bead = { status: string; assignee?: string; parent?: string; metadata?: Record<string, unknown> | string; dependencies?: unknown }

/** A fake `bd show --json` over a fixed table, in bd 1.3.1's envelope, recording every call. */
function fakeShow(table: Record<string, Bead>, calls: string[][] = []): BdRun {
  return async (_cwd, args) => {
    calls.push(args)
    const ids = args.slice(args.indexOf("show") + 1).filter((arg) => !arg.startsWith("--"))
    const rows = ids.flatMap((id) => {
      const full = Object.keys(table).find((key) => key === id || key.endsWith(`-${id}`))
      return full === undefined ? [] : [{ id: full, title: "t", ...table[full] }]
    })
    if (rows.length === 0) return { failure: "bd exited with code 1: no issues found matching the provided IDs" }
    return { output: JSON.stringify({ schema_version: 1, data: rows }) }
  }
}

async function decide(command: string, table: Record<string, Bead>, calls: string[][] = [], actor = ACTOR, host: string | null = "home") {
  const env = {}
  return decideBeadWork(command, root, {
    actor,
    host: host ?? undefined,
    env,
    deadline: Date.now() + 5_000,
    run: fakeShow(table, calls),
    targets: resolveBdTargets(command, root, env),
  })
}

const EVIDENCE = '--reason "bun test x.test.ts: 3 pass"'

describe("workSites", () => {
  test("a claim is a claim site, in both spellings", () => {
    expect(workSites("bd update ab-1 --claim").map((site) => [site.verb, site.ids])).toEqual([["claim", ["ab-1"]]])
    expect(workSites("bd claim ab-1").map((site) => [site.verb, site.ids])).toEqual([["claim", ["ab-1"]]])
  })
  test("a close names its ids and reasons in every spelling", () => {
    const [site] = workSites(`bd close ab-1 ab-2 --reason "ran bun test" -r=second --reason-file notes.md`)
    expect(site?.verb).toBe("close")
    expect(site?.ids).toEqual(["ab-1", "ab-2"])
    expect(site?.reasons).toEqual([
      { kind: "text", text: "ran bun test" },
      { kind: "text", text: "second" },
      { kind: "file", path: "notes.md" },
    ])
  })

  test("done is a close", () => {
    expect(workSites("bd done ab-1 -r x")[0]?.verb).toBe("close")
  })

  test("a claim is a claim site, not a lifecycle update", () => {
    expect(workSites("bd update ab-1 --claim").map((site) => site.verb)).toEqual(["claim"])
    expect(workSites("bd update ab-1 --claim=true --notes n").map((site) => site.verb)).toEqual(["claim"])
  })

  test("an update skips its option values", () => {
    expect(workSites("bd update ab-1 --status in_progress -a someone --notes ab-9 ab-2")[0]?.ids).toEqual(["ab-1", "ab-2"])
  })

  test("only a status, assignee or defer change is gated; record edits and comments are not", () => {
    for (const command of [
      "bd update ab-1 --status open",
      "bd update ab-1 -s blocked --notes n",
      "bd update ab-1 --assignee=me",
      "bd update ab-1 -a me",
      "bd update ab-1 --defer tomorrow",
    ])
      expect(workSites(command).map((site) => site.verb)).toEqual(["update"])
    for (const command of [
      "bd update ab-1 --append-notes n",
      "bd update ab-1 --notes --status",
      "bd update ab-1 --title t -d desc --add-label x -p 1 --design-file d.md --acceptance a",
      'bd comment ab-1 "fixes ab-2"',
      "bd comments add ab-1 --file notes.md",
    ])
      expect(workSites(command)).toEqual([])
  })

  test("redirections name no bead", () => {
    for (const command of [
      'bd update bhn-1 --status open --append-notes "$(cat /tmp/n.md)" >/dev/null && bd show bhn-1',
      "bd update bhn-1 --status open 2>&1",
      "bd update bhn-1 --status open > /dev/null",
      "bd update bhn-1 --status open 2>/dev/null >>log &>out",
    ])
      expect(workSites(command)[0]?.ids).toEqual(["bhn-1"])
    // A quoted word is data, not a redirection.
    expect(workSites('bd close ab-1 ">x" -r y')[0]?.ids).toEqual(["ab-1", ">x"])
  })

  test("reads, listings and help are not gated", () => {
    expect(workSites("bd show ab-1 && bd comments ab-1 && bd list --json")).toEqual([])
    expect(workSites("bd close --help")).toEqual([])
    expect(workSites("bd create 'x' -t task")).toEqual([])
  })

  test("ids the shell computes are reported, not looked up", () => {
    const [site] = workSites('bd close "$ID" `cat id` ab-1 -r x')
    expect(site?.ids).toEqual(["ab-1"])
    // The structured scanner keeps a backtick substitution as the one word bash gives bd.
    expect(site?.dynamic).toEqual(["$ID", "`cat id`"])
  })

  test("store selectors are replayed on the lookup", () => {
    const [site] = workSites("BEADS_DIR=/s/.beads bd --db /d close ab-1 -C /w -r x")
    expect(site?.dbArgs).toEqual(["--db", "/d", "-C", "/w"])
    expect(site?.beadsDir).toBe("/s/.beads")
  })

  test("every bd in a list is read", () => {
    expect(workSites("bd update ab-1 --status open; cd x && bd close ab-2 -r y").map((site) => site.ids)).toEqual([["ab-1"], ["ab-2"]])
  })
})

describe("hasCheckableEvidence", () => {
  test.each([
    "bun test plugins/beads/shared/claim-gate.test.ts: 40 pass",
    "changed src/index.ts",
    "merged in a1b2c3d",
    "PR #42 merged",
    "https://github.com/o/r/pull/7",
    "`just verify` green",
    "3 tests passed",
    "exit code 0 from the smoke run",
    "updated /etc/x and docs",
    "plugins/beads/README documents it",
    "ran go test ./...",
  ])("accepts %p", (text) => {
    expect(hasCheckableEvidence(text)).toBe(true)
  })

  test.each(["", "   ", "done", "N/A", "and/or finished", "Implement the claim gate", "fixed it", "completed as requested"])(
    "rejects %p",
    (text) => {
      expect(hasCheckableEvidence(text)).toBe(false)
    },
  )

  test("a git command counts by default; a wrapper only when listed in gitWrappers", () => {
    expect(hasCheckableEvidence("ran git push origin topic")).toBe(true)
    expect(hasCheckableEvidence("ran dgit push origin topic")).toBe(false)
    expect(hasCheckableEvidence("ran dgit push origin topic", ["git", "dgit"])).toBe(true)
    expect(hasCheckableEvidence("ran git push origin topic", ["dgit"])).toBe(false)
    expect(hasCheckableEvidence("ran gxt push", ["g.t"])).toBe(false)
  })
})

describe("closeEvidenceRefusal", () => {
  test("a close without a reason is refused", () => {
    expect(closeEvidenceRefusal([], root)).toContain("no --reason")
  })

  test("a reason read from stdin or a computed path cannot be checked first", () => {
    expect(closeEvidenceRefusal([{ kind: "file", path: "-" }], root)).toContain("stdin")
    expect(closeEvidenceRefusal([{ kind: "file", path: "$F" }], root)).toContain("stdin")
  })

  test("a reason file is read and judged", () => {
    writeFileSync(join(root, "good.md"), "ran `bun test`: 12 pass\n")
    writeFileSync(join(root, "bad.md"), "done\n")
    expect(closeEvidenceRefusal([{ kind: "file", path: "good.md" }], root)).toBeUndefined()
    expect(closeEvidenceRefusal([{ kind: "file", path: "bad.md" }], root)).toContain("no checkable evidence")
    expect(closeEvidenceRefusal([{ kind: "file", path: "missing.md" }], root)).toContain("not a small readable file")
  })

  test("every reason must carry evidence", () => {
    expect(
      closeEvidenceRefusal(
        [
          { kind: "text", text: "changed a/b/c.ts" },
          { kind: "text", text: "done" },
        ],
        root,
      ),
    ).toContain('"done"')
  })

  test("gitWrappers reaches every reason", () => {
    writeFileSync(join(root, "wrapped.md"), "dgit push origin topic\n")
    const reasons = [
      { kind: "text" as const, text: "dgit push origin topic" },
      { kind: "file" as const, path: "wrapped.md" },
    ]
    expect(closeEvidenceRefusal(reasons, root)).toContain("no checkable evidence")
    expect(closeEvidenceRefusal(reasons, root, ["git", "dgit"])).toBeUndefined()
  })
})

describe("issueRows", () => {
  test("reads the envelope, a bare list, a bare object and bd's empty null", () => {
    const row = { id: "ab-1", status: "open" }
    expect(issueRows(JSON.stringify({ schema_version: 1, data: [row] }))).toEqual([{ id: "ab-1", status: "open", assignee: "" }])
    expect(issueRows(JSON.stringify([{ ...row, assignee: " x " }]))).toEqual([{ id: "ab-1", status: "open", assignee: "x" }])
    expect(issueRows(JSON.stringify(row))).toEqual([{ id: "ab-1", status: "open", assignee: "" }])
    expect(issueRows("null")).toEqual([])
  })

  test("anything else is no issue list", () => {
    expect(issueRows("not json")).toBeUndefined()
    expect(issueRows(JSON.stringify([{ id: "ab-1" }]))).toBeUndefined()
  })
})

describe("unclaimedBeads", () => {
  const rows = [
    { id: "p-ab-1", status: "in_progress", assignee: "pi/root" },
    { id: "p-ab-2", status: "in_progress", assignee: "pi/root/child" },
    { id: "p-ab-3", status: "in_progress", assignee: "pi/other" },
    { id: "p-ab-4", status: "open", assignee: "" },
    { id: "p-ab-5", status: "in_progress", assignee: "" },
  ]

  test("the session's own claims and its descendants' pass", () => {
    expect(unclaimedBeads("pi/root", ["p-ab-1", "ab-2"], rows)).toEqual([])
  })

  test("a child may not work its parent's bead", () => {
    expect(unclaimedBeads("pi/root/child", ["p-ab-1"], rows)).toEqual(["p-ab-1 (held by pi/root)"])
  })

  test("another holder, an open bead, an unassigned one and a missing one are refused", () => {
    expect(unclaimedBeads("pi/root", ["p-ab-3", "p-ab-4", "p-ab-5", "p-ab-9"], rows)).toEqual([
      "p-ab-3 (held by pi/other)",
      "p-ab-4 (open)",
      "p-ab-5 (in_progress, unassigned)",
      "p-ab-9 (not found)",
    ])
  })
})

describe("decideBeadWork", () => {
  test("only the blocked bead's exact owner may perform a guarded unblock", async () => {
    const table = { "p-1": { status: "blocked", assignee: ACTOR } }
    const command = `bd update p-1 --status open --if-status blocked --if-assignee ${ACTOR}`
    expect(await decide(command, table)).toBeUndefined()
    for (const changed of [
      command.replace("--if-status blocked ", ""),
      command.replace(` --if-assignee ${ACTOR}`, ""),
      command.replace("--status open", "--status deferred"),
      command.replace(ACTOR, `${ACTOR}/child`),
      `${command} --title changed`,
      command.replace("bd update", "bd --db /other update"),
      command.replace("bd update", "bd --database other update"),
      `${command} --status deferred`,
      command.replace("p-1", "p-1 p-2"),
    ]) expect((await decide(changed, table))?.gate).toBe(CLAIM_GATE)
    expect((await decide(command, {}))?.cause).toContain("could not be read")
    for (const row of [
      { status: "deferred", assignee: ACTOR },
      { status: "blocked", assignee: "" },
      { status: "blocked", assignee: `${ACTOR}/child` },
    ]) expect((await decide(command, { "p-1": row }))?.gate).toBe(CLAIM_GATE)
  })

  test("an unclaimed close is refused", async () => {
    const refusal = await decide(`bd close p-ab-1 ${EVIDENCE}`, { "p-ab-1": { status: "open" } })
    expect(refusal?.gate).toBe(CLAIM_GATE)
    expect(refusal?.cause).toContain("p-ab-1 (open)")
    expect(refusal?.cause).toContain(ACTOR)
    expect(refusal?.resolution).toContain("bd update ID --claim")
  })

  test("a close of the session's own claim passes", async () => {
    const calls: string[][] = []
    expect(await decide(`bd close p-ab-1 ${EVIDENCE}`, { "p-ab-1": { status: "in_progress", assignee: ACTOR } }, calls)).toBeUndefined()
    expect(calls).toEqual([["show", "p-ab-1", "--json"]])
  })

  test("a parent closes the bead its child claimed", async () => {
    expect(
      await decide(`bd close p-ab-1 ${EVIDENCE}`, { "p-ab-1": { status: "in_progress", assignee: `${ACTOR}/child` } }),
    ).toBeUndefined()
  })

  test("a lifecycle update needs the claim; notes and comments on another's bead do not", async () => {
    const table = { "p-ab-1": { status: "in_progress", assignee: "pi/other" } }
    expect((await decide("bd update p-ab-1 --status open", table))?.gate).toBe(CLAIM_GATE)
    const calls: string[][] = []
    expect(await decide("bd update p-ab-1 --append-notes n >/dev/null", table, calls)).toBeUndefined()
    expect(await decide('bd comment p-ab-1 "note"', table, calls)).toBeUndefined()
    expect(await decide('bd comments add p-ab-1 "note"', table, calls)).toBeUndefined()
    expect(calls).toEqual([])
  })

  test("the guarded unblock still passes with a redirection", async () => {
    const table = { "p-1": { status: "blocked", assignee: ACTOR } }
    expect(await decide(`bd update p-1 --status open --if-status blocked --if-assignee ${ACTOR} 2>&1`, table)).toBeUndefined()
  })

  test("any session may reopen an in_progress bead nobody holds, guarded on bd's compare-and-set", async () => {
    const table = { "p-1": { status: "in_progress", assignee: "" } }
    const command = "bd update p-1 --status open --if-status in_progress --if-assignee ''"
    expect(await decide(command, table)).toBeUndefined()
    expect(await decide(command.replace("''", '""'), table)).toBeUndefined()
    expect(await decide(`${command} 2>&1`, table, [], `${ACTOR}/child`)).toBeUndefined()
    for (const changed of [
      command.replace("--if-status in_progress ", ""),
      command.replace(" --if-assignee ''", ""),
      command.replace("--if-assignee ''", "--if-assignee pi/other"),
      command.replace("--status open", "--status closed"),
      command.replace("--status open", "--assignee pi/root"),
      `${command} --title changed`,
      `${command} --force`,
      command.replace("bd update", "bd --db /other update"),
      command.replace("p-1", "p-1 p-2"),
    ]) expect((await decide(changed, table))?.gate).toBe(CLAIM_GATE)
    for (const row of [
      { status: "in_progress", assignee: "pi/other" },
      { status: "blocked", assignee: "" },
      { status: "open", assignee: "" },
    ]) expect((await decide(command, { "p-1": row }))?.gate).toBe(CLAIM_GATE)
  })

  test("a refused update on an unowned in_progress bead names the guarded reopen", async () => {
    const refusal = await decide("bd update p-1 --assignee pi/root --force", { "p-1": { status: "in_progress", assignee: "" } })
    expect(refusal?.cause).toContain("p-1 (in_progress, unassigned)")
    expect(refusal?.resolution).toContain("bd update FULL_ID --status open --if-status in_progress --if-assignee ''")
    const close = await decide(`bd close p-1 ${EVIDENCE}`, { "p-1": { status: "in_progress", assignee: "" } })
    expect(close?.gate).toBe(CLAIM_GATE)
    expect(close?.resolution).toContain("--if-assignee ''")
  })

  test("the recovery hint carries an explicit BEADS_DIR into reopen and claim, quoted, and the reopen passes the gate", async () => {
    const dir = "/tmp/my ledger/.beads"
    const prefix = "BEADS_DIR='/tmp/my ledger/.beads' "
    const unowned = { "p-1": { status: "in_progress", assignee: "" } }
    const refusal = await decide(`BEADS_DIR='${dir}' bd update p-1 --assignee pi/root --force`, unowned)
    const reopen = `${prefix}bd update FULL_ID --status open --if-status in_progress --if-assignee ''`
    expect(refusal?.resolution).toContain(`reopen it with ${reopen},`)
    expect(refusal?.resolution).toContain(`claim it with \`${prefix}bd update FULL_ID --claim\``)
    expect(await decide(reopen.replace("FULL_ID", "p-1"), unowned)).toBeUndefined()
    const blocked = await decide(`BEADS_DIR='${dir}' bd update p-1 --title x --status in_progress`, {
      "p-1": { status: "blocked", assignee: ACTOR },
    })
    expect(blocked?.resolution).toContain(`run ${prefix}bd update FULL_ID --status open --if-status blocked --if-assignee ${ACTOR};`)
    const other = await decide(`BEADS_DIR='${dir}' bd close p-1 ${EVIDENCE}`, { "p-1": { status: "in_progress", assignee: "pi/other" } })
    expect(other?.resolution).toContain(`${prefix}bd update ID --claim`)
  })

  test("a --db or -C selector gets no reopen the guard would refuse", async () => {
    const refusal = await decide("bd --db /other/x update p-1 --assignee pi/root --force", { "p-1": { status: "in_progress", assignee: "" } })
    expect(refusal?.resolution).not.toContain("--if-assignee")
    expect(refusal?.resolution).toContain("BEADS_DIR=<ledger>")
    const held = await decide("bd --db /other/x update p-1 --assignee pi/root", { "p-1": { status: "in_progress", assignee: "pi/other" } })
    expect(held?.resolution).toContain("bd --db /other/x update ID --claim")
  })

  test("the hint after `cd sub && BEADS_DIR=../.beads` selects the ledger the lookup read, for reopen and claim", async () => {
    const repo = join(root, "repo")
    mkdirSync(join(repo, ".beads"), { recursive: true })
    mkdirSync(join(repo, "sub"), { recursive: true })
    const real = (p: string) => realpathSync(p)
    const seen: { cwd: string; dir: string | undefined }[] = []
    const run =
      (table: Record<string, Bead>): BdRun =>
      async (cwd, args, _deadline, env) => {
        seen.push({ cwd, dir: env.BEADS_DIR === undefined ? undefined : real(resolve(cwd, env.BEADS_DIR)) })
        return fakeShow(table)(cwd, args, 0, env)
      }
    const at = (command: string, table: Record<string, Bead>) => {
      const env = {}
      return decideBeadWork(command, repo, {
        actor: ACTOR,
        host: "home",
        env,
        deadline: Date.now() + 5_000,
        run: run(table),
        targets: resolveBdTargets(command, repo, env),
      })
    }
    const unowned = { "p-1": { status: "in_progress", assignee: "" } }
    const refusal = await at("cd sub && BEADS_DIR=../.beads bd update p-1 --assignee pi/root --force", unowned)
    const refusedLookup = seen[0]
    expect(refusedLookup?.dir).toBe(real(join(repo, ".beads")))
    const match = /reopen it with (BEADS_DIR=\S+) bd update FULL_ID (.*?), then claim it with `(BEADS_DIR=\S+) bd update FULL_ID --claim`/.exec(
      refusal?.resolution ?? "",
    )
    expect(match).not.toBeNull()
    expect(match?.[1]).not.toContain("..")
    expect(match?.[3]).toBe(match?.[1])
    for (const cmd of [`${match?.[1]} bd update p-1 ${match?.[2]}`, `${match?.[3]} bd update p-1 --assignee pi/root --force`]) {
      seen.length = 0
      await at(cmd, unowned)
      expect(seen[0]?.dir).toBe(refusedLookup?.dir)
    }
    const held = await at("cd sub && BEADS_DIR=../.beads bd close p-1 --reason 'bun test x.test.ts: 3 pass'", {
      "p-1": { status: "in_progress", assignee: "pi/other" },
    })
    const claimDir = /BEADS_DIR=(\S+) bd update ID --claim/.exec(held?.resolution ?? "")?.[1]
    expect(claimDir && real(claimDir)).toBe(refusedLookup?.dir)
  })

  test("a --global reopen names no BEADS_DIR, checkout or command", async () => {
    const refusal = await decide("BEADS_DIR=/x/.beads bd --global update p-1 --assignee pi/root --force", {
      "p-1": { status: "in_progress", assignee: "" },
    })
    expect(refusal?.resolution).toContain("global store")
    expect(refusal?.resolution).not.toContain("BEADS_DIR")
    expect(refusal?.resolution).not.toContain("checkout")
    expect(refusal?.resolution).not.toContain("--if-assignee")
    const held = await decide(`BEADS_DIR=/x/.beads bd --global close p-1 ${EVIDENCE}`, { "p-1": { status: "open" } })
    expect(held?.resolution).toContain("bd --global update ID --claim")
    expect(held?.resolution).not.toContain("BEADS_DIR")
  })

  test("a close without evidence is refused before any lookup", async () => {
    const calls: string[][] = []
    const refusal = await decide('bd close p-ab-1 --reason "done"', { "p-ab-1": { status: "in_progress", assignee: ACTOR } }, calls)
    expect(refusal?.gate).toBe(EVIDENCE_GATE)
    expect(calls).toEqual([])
  })

  test("a computed or missing id is refused without a lookup", async () => {
    const calls: string[][] = []
    expect((await decide(`bd close "$ID" ${EVIDENCE}`, {}, calls))?.cause).toContain("$ID")
    expect((await decide(`bd close ${EVIDENCE}`, {}, calls))?.cause).toContain("names no bead id")
    expect(calls).toEqual([])
  })

  test("a lookup bd cannot answer fails closed", async () => {
    const refusal = await decide(`bd close p-ab-1 ${EVIDENCE}`, {})
    expect(refusal?.gate).toBe(CLAIM_GATE)
    expect(refusal?.cause).toContain("could not be read")
  })

  test("commands without gated work never ask bd", async () => {
    const calls: string[][] = []
    expect(await decide("git status && bd ready --json && bd update p-ab-1 --notes n", {}, calls)).toBeUndefined()
    expect(calls).toEqual([])
  })

  test("a claim reads only the bead it names, for its epic host", async () => {
    const calls: string[][] = []
    expect(await decide("bd update p-ab-1 --claim", { "p-ab-1": { status: "open" } }, calls)).toBeUndefined()
    expect(calls).toEqual([["show", "p-ab-1", "--json"]])
  })
})

describe("reclaim host gate", () => {
  test("refuses a bare --any-replica and lets bd's narrow form and a plain reclaim through", async () => {
    expect((await decide("bd reclaim --any-replica", {}))?.gate).toBe(RECLAIM_HOST_GATE)
    expect(reclaimRefusal("bd reclaim --older-than 0s --any-replica")?.gate).toBe(RECLAIM_HOST_GATE)
    expect(reclaimRefusal("bd reclaim --any-replica --id ab-1")).toBeUndefined()
    expect(reclaimRefusal("bd reclaim --any-replica --id=ab-1")).toBeUndefined()
    expect(reclaimRefusal("bd reclaim")).toBeUndefined()
    expect(reclaimRefusal("bd reclaim --any-replica=false")).toBeUndefined()
    expect(reclaimRefusal("bd reclaim --any-replica --help")).toBeUndefined()
  })

  test.each([
    ["a redirection target spelled as --id", "bd reclaim --any-replica > '--id=ignored'"],
    ["an attached redirection", "bd reclaim --any-replica >--id=x"],
    ["--id as another flag's value", "bd reclaim --any-replica --label --id"],
    ["an empty --id", "bd reclaim --any-replica --id ''"],
    ["an empty inline --id", "bd reclaim --any-replica --id="],
    ["a computed --id", "bd reclaim --any-replica --id $ID"],
    ["--id after --", "bd reclaim --any-replica -- --id=ab-1"],
  ])("refuses %s", (_name, command) => {
    expect(reclaimRefusal(command)?.gate).toBe(RECLAIM_HOST_GATE)
  })
})

describe("claim detection", () => {
  test("a redirect attached to an option is split off before the options are read", async () => {
    const ledger = { "ab-epic": { status: "open", metadata: { remote_workers_host: "lane-b" } }, "ab-task": { status: "open", parent: "ab-epic" } }
    expect((await decide("bd update ab-task --claim>log", ledger))?.gate).toBe(EPIC_HOST_GATE)
    expect((await decide("bd update ab-task --claim 2>&1 >log", ledger))?.gate).toBe(EPIC_HOST_GATE)
    expect(reclaimRefusal("bd reclaim --any-replica>log")?.gate).toBe(RECLAIM_HOST_GATE)
    expect(workSites("bd update ab-task --claim>log").map((site) => site.words)).toEqual([["ab-task", "--claim"]])
  })

  test("--help counts only in an option position", async () => {
    const ledger = { "ab-epic": { status: "open", metadata: { remote_workers_host: "lane-b" } }, "ab-task": { status: "open", parent: "ab-epic" } }
    expect((await decide("bd update ab-task --notes --help --claim", ledger))?.gate).toBe(EPIC_HOST_GATE)
    expect((await decide("bd update ab-task --claim --notes=-h", ledger))?.gate).toBe(EPIC_HOST_GATE)
    expect(reclaimRefusal("bd reclaim --any-replica --label --help")?.gate).toBe(RECLAIM_HOST_GATE)
    expect(workSites("bd update ab-task --claim --help")).toEqual([])
    expect(workSites("bd --help update ab-task --claim")).toEqual([])
    expect(reclaimRefusal("bd reclaim --any-replica -h")).toBeUndefined()
  })

  test("a redirected claim is looked up in the ledger the write planner places it in", async () => {
    const other = join(root, "other-ledger", ".beads")
    mkdirSync(other, { recursive: true })
    const command = `export BEADS_DIR=${other}; bd update ab-free --claim >log`
    const seen: (string | undefined)[] = []
    const env = {}
    const refusal = await decideBeadWork(command, root, {
      actor: ACTOR,
      host: "home",
      env,
      deadline: Date.now() + 5_000,
      run: async (cwd, args, deadline, runEnv) => {
        seen.push(runEnv?.BEADS_DIR)
        return fakeShow({ "ab-free": { status: "open" } })(cwd, args, deadline, runEnv)
      },
      targets: resolveBdTargets(command, root, env),
    })
    expect(refusal).toBeUndefined()
    expect(seen.length).toBeGreaterThan(0)
    for (const dir of seen) expect(realpathSync(dir ?? "")).toBe(realpathSync(other))
  })

  test("a claim whose ledger cannot be placed is refused", async () => {
    const ledger = { "ab-free": { status: "open" } }
    const calls: string[][] = []
    const nested = await decide("bash -c 'bd update ab-free --claim'", ledger, calls)
    expect(nested?.gate).toBe(EPIC_HOST_GATE)
    expect(nested?.cause).toContain("cannot tell which ledger")
    const wrapped = await decide("env bd update ab-free --claim", ledger, calls)
    expect(wrapped?.gate).toBe(CLAIM_GATE)
    expect(wrapped?.cause).toContain("behind a wrapper")
    expect(calls).toEqual([])
  })
  test("bd ready --claim is a claim with no bead, refused before bd is asked", async () => {
    const calls: string[][] = []
    const refusal = await decide("bd ready --claim", {}, calls)
    expect(refusal?.gate).toBe(CLAIM_GATE)
    expect(refusal?.resolution).toContain("bd update ID --claim")
    expect(workSites("bd ready --label x --claim").map((site) => [site.verb, site.ids])).toEqual([["claim", []]])
    expect(calls).toEqual([])
  })

  test("a note whose text is --claim is not a claim", () => {
    expect(workSites("bd update ab-1 --notes --claim")).toEqual([])
    expect(workSites("bd update ab-1 --notes=--claim")).toEqual([])
    expect(workSites("bd ready --label --claim")).toEqual([])
    expect(workSites("bd update ab-1 --claim=false --notes n")).toEqual([])
  })

  test("a claim with no literal id is refused before bd is asked", async () => {
    const calls: string[][] = []
    expect((await decide("bd update --claim", {}, calls))?.gate).toBe(CLAIM_GATE)
    expect((await decide("bd update $ID --claim", {}, calls))?.gate).toBe(CLAIM_GATE)
    expect(calls).toEqual([])
  })
})

describe("epic host gate", () => {
  const ledger: Record<string, Bead> = {
    "ab-epic": { status: "open", metadata: { remote_workers_host: "lane-b" } },
    "ab-feat": { status: "open", parent: "ab-epic" },
    "ab-task": { status: "open", parent: "ab-feat" },
    "ab-free": { status: "open" },
    "ab-text": { status: "open", metadata: '{"remote_workers_host":"lane-b"}' },
    "ab-dep": { status: "open", dependencies: [{ id: "ab-epic", dependency_type: "parent-child" }, { id: "ab-free", dependency_type: "blocks" }] },
    "ab-near": { status: "open", parent: "ab-epic", metadata: { remote_workers_host: "home" } },
  }

  test("refuses a claim under an epic another host owns, naming the owner and the move", async () => {
    const refusal = await decide("bd update ab-task --claim", ledger, [], ACTOR, "home")
    expect(refusal?.gate).toBe(EPIC_HOST_GATE)
    expect(refusal?.cause).toContain("ab-task is under ab-epic, whose remote_workers_host=lane-b")
    expect(refusal?.cause).toContain("runs on home")
    expect(refusal?.resolution).toContain("bd update ab-epic --set-metadata remote_workers_host=home")
  })

  test("lets the owning host claim, whatever the case of its label", async () => {
    expect(await decide("bd update ab-task --claim", ledger, [], ACTOR, "Lane-B")).toBeUndefined()
  })

  test("bd claim and metadata as JSON text are read the same way", async () => {
    expect((await decide("bd claim ab-text", ledger, [], ACTOR, "home"))?.gate).toBe(EPIC_HOST_GATE)
  })

  test("a parent-child dependency is a parent edge", async () => {
    expect((await decide("bd update ab-dep --claim", ledger))?.cause).toContain("under ab-epic")
  })

  test("a nearer bead's remote_workers_host does not override its epic's", async () => {
    const refusal = await decide("bd update ab-near --claim", ledger, [], ACTOR, "home")
    expect(refusal?.cause).toContain("under ab-epic, whose remote_workers_host=lane-b")
  })

  test("an unknown host refuses a reserved bead and claims a free one", async () => {
    const refusal = await decide("bd update ab-task --claim", ledger, [], ACTOR, null)
    expect(refusal?.gate).toBe(EPIC_HOST_GATE)
    expect(refusal?.resolution).toContain("BEADS_NODE_ID")
    expect(await decide("bd update ab-free --claim", ledger, [], ACTOR, null)).toBeUndefined()
  })

  test("a bead with no ancestor is claimed with one lookup", async () => {
    const calls: string[][] = []
    expect(await decide("bd update ab-free --claim", ledger, calls)).toBeUndefined()
    expect(calls).toEqual([["show", "ab-free", "--json"]])
  })

  test.each([
    ["a missing parent row", { "ab-c": { status: "open", parent: "ab-gone" } }],
    ["two parents", { "ab-c": { status: "open", parent: "ab-x", dependencies: [{ id: "ab-y", dependency_type: "parent-child" }] } }],
    ["unreadable dependencies", { "ab-c": { status: "open", dependencies: "x" } }],
    ["unreadable metadata", { "ab-c": { status: "open", metadata: "{not json" } }],
    ["a cycle", { "ab-c": { status: "open", parent: "ab-d" }, "ab-d": { status: "open", parent: "ab-c" } }],
  ] as const)("%s refuses the claim", async (_name, table) => {
    const refusal = await decide("bd update ab-c --claim", table as Record<string, Bead>)
    expect(refusal?.gate).toBe(EPIC_HOST_GATE)
    expect(refusal?.cause).toContain("could not be read in full")
  })

  test("the walk reads exactly maxDepth ancestors and refuses a deeper chain", async () => {
    const chain = (length: number): Record<string, IssueRow> =>
      Object.fromEntries(
        Array.from({ length: length + 1 }, (_, i) => [
          `n${i}`,
          { id: `n${i}`, status: "open", assignee: "", parents: i < length ? [`n${i + 1}`] : [] },
        ]),
      )
    const reads: string[] = []
    const within = chain(3)
    expect(await ancestorReservations(within.n0 as IssueRow, async (id) => (reads.push(id), within[id]), 3)).toEqual({ reservations: [] })
    expect(reads).toEqual(["n1", "n2", "n3"])
    const deeper = chain(4)
    const walk = await ancestorReservations(deeper.n0 as IssueRow, async (id) => deeper[id], 3)
    expect("failure" in walk && walk.failure).toContain("deeper than 3")
  })

  test("reservedElsewhere names the outermost mismatch, and an unknown host matches none", () => {
    const chain = [
      { owner: "task", host: "home" },
      { owner: "epic", host: "lane-b" },
    ]
    expect(reservedElsewhere(chain, "home")?.owner).toBe("epic")
    expect(reservedElsewhere(chain, undefined)?.owner).toBe("epic")
    expect(reservedElsewhere([], undefined)).toBeUndefined()
    expect(reservedElsewhere([{ owner: "epic", host: "home" }], "HOME")).toBeUndefined()
  })
})

describe("child write claim", () => {
  test("asks bd for one in-progress claim under the actor", () => {
    expect(heldClaimArgs("pi/r/c")).toEqual(["list", "--assignee", "pi/r/c", "--status", "in_progress", "--limit", "1", "--json"])
  })

  test("reads bd's answer", () => {
    expect(holdsClaim(JSON.stringify({ schema_version: 1, data: [{ id: "a-1", status: "in_progress" }] }))).toBe(true)
    expect(holdsClaim("null")).toBe(false)
    expect(holdsClaim("[]")).toBe(false)
    expect(holdsClaim("garbage")).toBeUndefined()
  })

  test("the refusal names the store and the fix", () => {
    const refusal = writeClaimRefusal("/w/a.ts", "/w/.beads", "pi/r/c")
    expect(refusal.gate).toBe(WRITE_CLAIM_GATE)
    expect(refusal.resolution).toContain("bd update ID --claim")
    expect(writeClaimRefusal("/w/a.ts", "/w/.beads", "pi/r/c", "bd timed out").cause).toContain("bd timed out")
  })

  test("a new file's store is found from its nearest existing directory", () => {
    expect(existingDirectory(join(root, "new", "deeper", "file.ts"))).toBe(root)
  })
})
