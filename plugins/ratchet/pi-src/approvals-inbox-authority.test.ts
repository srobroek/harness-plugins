// An Inbox answer feeds the same in-memory approval record as the pi dialog. The Inbox is a fake runner.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InboxResult } from "./approvals-inbox.ts"
import { ApprovalAuthority } from "./authority.ts"
import { type Deps, Run } from "./controller.ts"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ratchet-inbox-auth-"))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

/** A fake `plannotator` that answers every question it is sent with `answer`. */
function fakeInbox(answer: "Approve" | "Abort", onRead?: () => void) {
  const sent: string[] = []
  let prompt = ""
  const run = async (args: string[]): Promise<InboxResult> => {
    if (args[0] === "--version") return { code: 0, stdout: "plannotator 0.29.17\n", stderr: "" }
    const action = args[2]
    const payload = JSON.parse(args[3] as string) as { body?: string }
    if (action === "send_message") {
      sent.push(payload.body ?? "")
      prompt = /:::question\n(.*)\n/.exec(payload.body ?? "")?.[1] ?? ""
      return { code: 0, stdout: JSON.stringify({ message_id: "m1", thread_id: "t1", replayed: false, cursor: "c0", questions: [{ key: "q-1", kind: "choice", prompt }] }), stderr: "" }
    }
    onRead?.()
    const messages = [{ id: "m1", questions: [{ key: "q-1", kind: "choice", prompt, state: "sent", answer: { selected: [answer] }, message_id: "m1" }] }]
    return { code: 0, stdout: JSON.stringify({ thread: { messages }, cursor: "c1" }), stderr: "" }
  }
  return { run, sent }
}

function setup(name: string, answer: "Approve" | "Abort", onRead?: () => void) {
  const dir = join(root, name)
  mkdirSync(join(dir, "src"), { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "t@t")
  git(dir, "config", "user.name", "t")
  writeFileSync(join(dir, "src", "a.txt"), "1\n")
  writeFileSync(join(dir, "bench.sh"), 'echo "METRIC score=10"\n')
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
    const inbox = fakeInbox(answer, onRead)
  const launched: unknown[] = []
  const deps: Deps = { now: () => 1_000_000, authority: new ApprovalAuthority(), launch: (s) => (launched.push(s), {}), useWt: false, worktreeRoot: join(root, `${name}-wt`), inbox: inbox.run }
  const r = Run.init({ run: name, command: "sh bench.sh", change_paths: ["src/**"], frozen_paths: ["bench.sh"], metrics: [{ name: "score", role: "target", direction: "higher" }], rigor: "light" }, dir, deps)
  if (!r.ok) throw new Error(r.errors.join("; "))
  const s = r.run.state()
  s.pilot = { baselineMeans: { score: 10 }, table: [], at: 0 }
  s.phase = "piloted"
  r.run.save(s)
  return { run: r.run, deps, inbox, launched }
}

// A UI is present, but no pi dialog may be needed: a dialog that is asked fails the test.
const ctx = { mode: "rpc", hasUI: true, ui: { select: async () => { throw new Error("the pi dialog must not be asked") }, input: async () => "", custom: async () => undefined as never } }

describe("Inbox approval and the in-memory authority", () => {
  test("an Inbox answer of Approve records the approval in this process and starts the baseline", async () => {
    const { run, deps, inbox, launched } = setup("ia1", "Approve")
    expect(deps.authority.verify("ia1", "run")).toBeUndefined()
    const out = await run.approve(ctx as never)
    expect(out.ok).toBe(true)
    expect(inbox.sent.length).toBe(1)
    expect(deps.authority.verify("ia1", "run")?.packetKey).toMatch(/^[0-9a-f]{64}$/)
    // The record says the approval rests on the Inbox.
    expect(run.state().approval?.channel).toBe("inbox")
    expect(launched).toHaveLength(1)
  })
  test("an Inbox answer of Abort records nothing and launches nothing", async () => {
    const { run, deps, launched } = setup("ia2", "Abort")
    const out = await run.approve(ctx as never)
    expect(out.ok).toBe(false)
    expect(deps.authority.verify("ia2", "run")).toBeUndefined()
    expect(launched).toHaveLength(0)
  })
  test("a late Approve does not reopen a run that finished while the Inbox question was open", async () => {
    let finish = () => {}
    const { run, deps, launched } = setup("ia4", "Approve", () => finish())
    finish = () => {
      const s = run.state()
      s.phase = "finished"
      run.save(s)
    }
    const out = await run.approve(ctx as never)
    expect(out.ok).toBe(false)
    expect(out.text).toContain("finished")
    expect(run.state().phase).toBe("finished")
    expect(run.state().approval).toBeFalsy()
    expect(deps.authority.verify("ia4", "run")).toBeUndefined()
    expect(launched).toHaveLength(0)
  })
  test("726b.2#4: a late pilot Approve after the run finished runs no pilot and records nothing", async () => {
    let finish = () => {}
    const { run, deps, launched } = setup("ia5", "Approve", () => finish())
    const pilotBefore = run.state().pilot
    finish = () => {
      const s = run.state()
      s.phase = "finished"
      run.save(s)
    }
    const out = await run.pilot(ctx as never)
    expect(out.ok).toBe(false)
    expect(out.text).toContain("late answer is ignored")
    expect(deps.authority.verify("ia5", "pilot")).toBeUndefined()
    expect(run.state().pilot).toEqual(pilotBefore)
    expect(launched).toHaveLength(0)
  })
  test("726b.2#4: an Approve for this setup while another setup was approved meanwhile is refused", async () => {
    let approveOther = () => {}
    const { run, deps, launched } = setup("ia6", "Approve", () => approveOther())
    approveOther = () => {
      // Another session approved a different setup key and started the run while the question was open.
      const s = run.state()
      s.phase = "running"
      s.approval = { key: "f".repeat(64), atMs: 1 }
      run.save(s)
    }
    const out = await run.approve(ctx as never)
    expect(out.ok).toBe(false)
    expect(out.text).toContain("differs from the one this run was approved with")
    expect(run.state().approval?.key).toBe("f".repeat(64))
    expect(deps.authority.verify("ia6", "run")).toBeUndefined()
    expect(launched).toHaveLength(0)
  })
  test("after a reload the Inbox is asked again, and its answer restores the approval without a new baseline", async () => {
    const { run, deps, launched } = setup("ia3", "Approve")
    await run.approve(ctx as never)
    const s = run.state()
    s.phase = "running"
    s.baseline.measured = true
    s.pending = null
    run.save(s)
    const fresh = new Run(run.worktree, run.run, { ...deps, authority: new ApprovalAuthority() })
    expect(fresh.needsApproval()).toBe(true)
    const before = launched.length
    const out = await fresh.approve(ctx as never)
    expect(out.text).toContain("restored")
    expect(fresh.needsApproval()).toBe(false)
    expect(launched).toHaveLength(before)
  })
})
