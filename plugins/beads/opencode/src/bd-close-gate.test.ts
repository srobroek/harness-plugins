import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveBdTargets } from "@srobroek/opencode-lib/bd-embedded-write-lock"
import { closeInvocations as findCloseInvocations, parse, tokenizeShell } from "@srobroek/opencode-lib/beads-shell"
import { type BdShowRun, decideBdCloseParsed, denyReason, setBdShowRunForTests } from "./bd-close-gate.ts"

const tokenize = (command: string): string[] => tokenizeShell(command).map(({ value }) => value)

/** The close decision for a command line, through the parsed path production uses. */
function decideBdClose(command: string, cwd = process.cwd()) {
  return decideBdCloseParsed(parse(command), cwd)
}

/** Shapes recorded from bd 1.1.2 `bd show --json`. */
function row(id: string, issueType: string): Record<string, unknown> {
  return { id, title: `t ${id}`, status: "open", priority: 2, issue_type: issueType }
}

type Call = { argv: string[]; cwd: string }

/** A fake `bd show` over a fixed id -> issue_type table, recording every call. */
function fakeBd(table: Record<string, string>, calls: Call[] = []): { run: BdShowRun; calls: Call[] } {
  const run: BdShowRun = (argv, cwd) => {
    calls.push({ argv, cwd })
    const ids = argv.slice(argv.indexOf("show") + 1).filter((a) => !a.startsWith("--"))
    const found = ids.filter((id) => id in table)
    if (found.length === 0) {
      return {
        exitCode: 1,
        stdout: JSON.stringify({ error: "no issues found matching the provided IDs" }),
      }
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify(found.map((id) => row(id, table[id] as string))),
    }
  }
  return { run, calls }
}

afterEach(() => {
  setBdShowRunForTests(null)
})

describe("tokenize", () => {
  test("keeps a quoted reason as one token", () => {
    expect(tokenize('bd close a-1 --reason "then bd close b-2"')).toEqual([
      "bd",
      "close",
      "a-1",
      "--reason",
      "then bd close b-2",
    ])
  })

  test("separators become their own tokens", () => {
    expect(tokenize("bd close a-1 && bd close b-2")).toEqual(["bd", "close", "a-1", "&", "&", "bd", "close", "b-2"])
  })
  test("a quoted here-document body is data, not commands", () => {
    const command = "git commit -F - <<'EOF'\nfix: x\n\nrun bd close a-1 after\nEOF\necho done"
    expect(tokenize(command)).toEqual(["git", "commit", "-F", "-", "\n", "echo", "done"])
  })

  test("an unquoted here-document body is executable source", () => {
    const command = "git commit -F - <<EOF\nrun bd close a-1 after\nEOF\necho done"
    expect(tokenize(command)).toEqual([
      "git",
      "commit",
      "-F",
      "-",
      "\n",
      "run",
      "bd",
      "close",
      "a-1",
      "after",
      "\n",
      "echo",
      "done",
    ])
  })

  test("the rest of the redirection's line stays commands", () => {
    const command = "cat <<EOF | bd close a-1\nbd close b-2\nEOF\n"
    expect(tokenize(command)).toEqual(["cat", "|", "bd", "close", "a-1", "\n", "bd", "close", "b-2", "\n"])
  })
  test("<<- strips leading tabs before matching the terminator", () => {
    expect(tokenize("cat <<-EOF\n\tbd close a-1\n\tEOF\nbd close b-2")).toEqual([
      "cat",
      "\n",
      "bd",
      "close",
      "a-1",
      "\n",
      "bd",
      "close",
      "b-2",
    ])
  })
  test("an unterminated unquoted body is still executable source", () => {
    expect(tokenize("cat <<EOF\nbd close a-1")).toEqual(["cat", "\n", "bd", "close", "a-1"])
  })
  test("a here-string is not a here-document", () => {
    expect(tokenize("bd close a-1 <<< x")).toEqual(["bd", "close", "a-1", "<<<", "x"])
  })
})

describe("findCloseInvocations", () => {
  test("plain close", () => {
    expect(findCloseInvocations("bd close bdp-47b")).toEqual([{ ids: ["bdp-47b"], dbArgs: [] }])
  })

  test("multiple ids in one close", () => {
    expect(findCloseInvocations("bd close bdp-1a bdp-2b bdp-3c --reason done")).toEqual([
      { ids: ["bdp-1a", "bdp-2b", "bdp-3c"], dbArgs: [] },
    ])
  })

  test("done is an alias for close", () => {
    expect(findCloseInvocations("bd done bdp-47b")).toEqual([{ ids: ["bdp-47b"], dbArgs: [] }])
  })

  test("-C before the verb is captured as a db selector", () => {
    expect(findCloseInvocations("bd -C /repo close bdp-47b")).toEqual([{ ids: ["bdp-47b"], dbArgs: ["-C", "/repo"] }])
  })

  test("db selectors after the verb, long and = forms", () => {
    expect(findCloseInvocations("bd close bdp-47b --db=/tmp/x.db --global")).toEqual([
      { ids: ["bdp-47b"], dbArgs: ["--db=/tmp/x.db", "--global"] },
    ])
    expect(findCloseInvocations("bd close bdp-47b --directory /repo")).toEqual([
      { ids: ["bdp-47b"], dbArgs: ["--directory", "/repo"] },
    ])
  })

  test("a value flag never contributes its value as an id", () => {
    expect(findCloseInvocations("bd close bdp-47b --reason gate-done")).toEqual([{ ids: ["bdp-47b"], dbArgs: [] }])
    expect(findCloseInvocations("bd close bdp-47b -r some-reason --session s-1")).toEqual([
      { ids: ["bdp-47b"], dbArgs: [] },
    ])
  })

  test("boolean close flags pass through", () => {
    expect(findCloseInvocations("bd close bdp-47b --force --suggest-next")).toEqual([{ ids: ["bdp-47b"], dbArgs: [] }])
  })

  test("an unquoted heredoc body exposes bd close", () => {
    expect(findCloseInvocations("cat <<EOF\nbd close gate-1\nEOF")).toEqual([{ ids: ["gate-1"], dbArgs: [] }])
    expect(findCloseInvocations("cat <<'EOF'\nbd close gate-1\nEOF")).toEqual([])
  })

  test("other bd verbs are not close", () => {
    for (const cmd of [
      "bd show bdp-47b",
      "bd gate resolve bdp-47b",
      "bd gate check",
      "bd list --json",
      "bd update bdp-47b --status open",
      "git commit -m 'close bdp-47b'",
    ]) {
      expect(findCloseInvocations(cmd)).toEqual([])
    }
  })

  test("a quoted close inside a reason is not a second invocation", () => {
    expect(findCloseInvocations('bd close a-1 --reason "do not bd close b-2"')).toEqual([{ ids: ["a-1"], dbArgs: [] }])
  })

  test("no literal id: close with a variable, or with none at all", () => {
    expect(findCloseInvocations("bd close $GATE_ID")).toEqual([{ ids: [], dbArgs: [] }])
    expect(findCloseInvocations("bd close --reason done")).toEqual([{ ids: [], dbArgs: [] }])
  })
})

describe("gate lookup", () => {
  test("finds the gate among mixed types", async () => {
    const { run } = fakeBd({ "bdp-1a": "task", "bdp-2b": "gate", "bdp-3c": "epic" })
    setBdShowRunForTests(run)
    const reason = (await decideBdClose("bd close bdp-1a bdp-2b bdp-3c"))?.reason ?? ""
    expect(reason).toContain("bdp-2b")
    expect(reason).not.toContain("bdp-1a")
    expect(reason).not.toContain("bdp-3c")
  })

  test("close decisions use the selected database rather than a same-id local bead", async () => {
    setBdShowRunForTests((argv, cwd) => {
      let database = cwd
      for (let i = 1; i < argv.indexOf("show"); i++) {
        const arg = argv[i] as string
        if (["-C", "--directory", "--db"].includes(arg)) database = argv[++i] as string
        else if (arg.startsWith("--db=")) database = arg.slice("--db=".length)
      }
      return { exitCode: 0, stdout: JSON.stringify([row("bdp-1a", database === "/gates" ? "gate" : "task")]) }
    })
    expect(await decideBdClose("bd close bdp-1a", "/tasks")).toBeUndefined()
    expect((await decideBdClose("bd close bdp-1a", "/gates"))?.block).toBe(true)
    for (const command of [
      "bd -C /gates close bdp-1a",
      "bd --actor test --db=/gates close bdp-1a",
      "bd close bdp-1a --directory /gates",
      "echo bd close bdp-1a; env MODE=test command bd --db /gates done bdp-1a",
      "sudo -u user bd --db /gates close bdp-1a",
    ])
      expect((await decideBdClose(command, "/tasks"))?.block).toBe(true)
    expect(await decideBdClose("bd --db /tasks close bdp-1a", "/gates")).toBeUndefined()
  })

  test("no ids means no spawn", async () => {
    const { run, calls } = fakeBd({})
    setBdShowRunForTests(run)
    expect(await decideBdClose("bd close $GATE_ID")).toBeUndefined()
    expect(await decideBdClose("bd close --reason done")).toBeUndefined()
    expect(calls).toEqual([])
  })

  test("non-zero exit fails closed", async () => {
    setBdShowRunForTests(() => ({ exitCode: 1, stdout: "" }))
    await expect(decideBdClose("bd close bdp-1a")).rejects.toThrow("bd show lookup failed")
  })

  test("unparseable stdout reports uncertainty", async () => {
    setBdShowRunForTests(() => ({ exitCode: 0, stdout: "bd: command not found" }))
    await expect(decideBdClose("bd close bdp-1a")).rejects.toThrow("unreadable JSON")
  })

  test("the error object shape reports uncertainty", async () => {
    setBdShowRunForTests(() => ({
      exitCode: 0,
      stdout: JSON.stringify({ error: "no issues found", schema_version: 1 }),
    }))
    await expect(decideBdClose("bd close bdp-1a")).rejects.toThrow("gate types remain unverified")
  })

  test("a throwing seam is not swallowed here", async () => {
    setBdShowRunForTests(() => {
      throw new Error("spawn failed")
    })
    await expect(decideBdClose("bd close bdp-2b")).rejects.toThrow("spawn failed")
  })
})

describe("decideBdCloseParsed", () => {
  test("blocks a gate id", async () => {
    const { run } = fakeBd({ "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    const decision = await decideBdClose("bd close bdp-2b --reason approved")
    expect(decision).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("bdp-2b") }))
    expect(decision?.reason).toContain("bd gate check")
    expect(decision?.reason).toContain("bd gate resolve")
  })

  test("blocks when a gate hides among ordinary ids", async () => {
    const { run } = fakeBd({ "bdp-1a": "task", "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    expect((await decideBdClose("bd close bdp-1a bdp-2b"))?.block).toBe(true)
  })

  test("blocks even with --force", async () => {
    const { run } = fakeBd({ "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    expect((await decideBdClose("bd close bdp-2b --force"))?.block).toBe(true)
    expect((await decideBdClose("bd close bdp-2b -f"))?.block).toBe(true)
  })

  test("blocks the second of two chained closes", async () => {
    const { run } = fakeBd({ "bdp-1a": "task", "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    expect((await decideBdClose("bd close bdp-1a && bd close bdp-2b"))?.block).toBe(true)
  })

  test("names every gate once", async () => {
    const { run } = fakeBd({ "bdp-2b": "gate", "bdp-3c": "gate" })
    setBdShowRunForTests(run)
    const reason = (await decideBdClose("bd close bdp-2b bdp-3c && bd close bdp-2b"))?.reason ?? ""
    expect(reason).toContain("bdp-2b, bdp-3c")
  })

  test("allows an ordinary bead", async () => {
    const { run } = fakeBd({ "bdp-1a": "task" })
    setBdShowRunForTests(run)
    expect(await decideBdClose("bd close bdp-1a --reason done")).toBeUndefined()
  })

  test("allows the sanctioned resolution sequence", async () => {
    const { run, calls } = fakeBd({ "bdp-2b": "gate", "bdp-9z": "task" })
    setBdShowRunForTests(run)
    expect(await decideBdClose("bd gate resolve bdp-2b")).toBeUndefined()
    expect(await decideBdClose("bd gate check")).toBeUndefined()
    expect(calls).toEqual([])
    expect(await decideBdClose("bd close bdp-9z --reason 'gate answered'")).toBeUndefined()
  })

  test("mentions never query gates but a following real close still does", async () => {
    const { run, calls } = fakeBd({ "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    for (const command of [
      "echo bd close bdp-2b",
      "printf '%s' bd close bdp-2b",
      "env printf '%s' bd close bdp-2b",
      "command echo bd close bdp-2b",
    ])
      expect(await decideBdClose(command)).toBeUndefined()
    expect(calls).toEqual([])
    expect((await decideBdClose("echo bd close bdp-2b && command bd close bdp-2b"))?.block).toBe(true)
  })

  test("a real substitution between quoted literals in a parameter default is still read", async () => {
    const { run } = fakeBd({ "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    const blocked = await decideBdClose("echo ${X:-'<('$(bd close bdp-2b)')'}")
    expect(blocked?.block).toBe(true)
    expect((await decideBdClose("echo ${X:- #$(bd close bdp-2b)}"))?.block).toBe(true)
    expect((await decideBdClose("bash 3<<<'bd close bdp-2b' 0<&3"))?.block).toBe(true)
    expect((await decideBdClose(`echo \${X:-"\${Y:-'$(bd close bdp-2b)'}"}`))?.block).toBe(true)
  })

  test("a quoted here-document fed to a shell is read as commands", async () => {
    const { run } = fakeBd({ "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    const blocked = await decideBdClose("bash <<'EOF'\nbd close bdp-2b\nEOF")
    expect(blocked?.block).toBe(true)
    expect(await decideBdClose("cat <<'EOF'\nbd close bdp-2b\nEOF")).toBeUndefined()
  })

  test("unrelated commands never reach the seam", async () => {
    const { run, calls } = fakeBd({ "bdp-2b": "gate" })
    setBdShowRunForTests(run)
    for (const cmd of ["git status", "bd ready --json", "echo close", ""]) {
      expect(await decideBdClose(cmd)).toBeUndefined()
    }
    expect(calls).toEqual([])
  })

  test("a command-local BEADS_DIR selects the store the lookup reads", async () => {
    const stores: (string | undefined)[] = []
    setBdShowRunForTests((_argv, _cwd, _deadline, env) => {
      stores.push(env?.BEADS_DIR)
      return { exitCode: 0, stdout: JSON.stringify([row("x-1", "task")]) }
    })
    const decision = await decideBdCloseParsed(parse("BEADS_DIR=/b/.beads bd close x-1"), "/a", undefined, {
      BEADS_DIR: "/a/.beads",
    })
    expect(decision).toBeUndefined()
    expect(stores).toEqual(["/b/.beads"])
  })

  test("reports the existing uncertainty refusal when the shared deadline has lapsed", async () => {
    setBdShowRunForTests(() => ({ exitCode: 0, stdout: JSON.stringify([row("bdp-1a", "task")]) }))
    await expect(decideBdCloseParsed(parse("bd close bdp-1a bdp-2b"), "/repo", Date.now() - 1)).rejects.toThrow(
      "gate types remain unverified",
    )
  })

  test("decisions use the bash cwd", async () => {
    setBdShowRunForTests((_argv, cwd) => ({
      exitCode: 0,
      stdout: JSON.stringify([row("bdp-2b", cwd === "/other/repo" ? "gate" : "task")]),
    }))
    expect(await decideBdClose("bd close bdp-2b", "/other/repo")).toEqual(expect.objectContaining({ block: true }))
    expect(await decideBdClose("bd close bdp-2b", process.cwd())).toBeUndefined()
  })

  test("a close with a redirection is looked up in the directory the command changes to", async () => {
    // The command-position parser keeps `2>&1`, `2>/dev/null` and `> file` among a close's
    // words; the write planner does not. The target must still match, or the lookup falls back
    // to the session's directory, where there may be no ledger.
    const repo = mkdtempSync(join(tmpdir(), "close-gate-redirect-"))
    try {
      mkdirSync(join(repo, ".beads"))
      writeFileSync(join(repo, ".beads", "metadata.json"), '{"backend":"dolt","dolt_mode":"embedded"}')
      const store = realpathSync(join(repo, ".beads"))
      const seen: { cwd: string; store: string | undefined }[] = []
      setBdShowRunForTests((_argv, cwd, _deadline, env) => {
        seen.push({ cwd, store: env?.BEADS_DIR })
        return { exitCode: 0, stdout: JSON.stringify([row("x-1", "task")]) }
      })
      for (const tail of ["2>&1 | tail -1", "2>/dev/null", "> out.txt", "2> err.txt | grep -v Warning"]) {
        const command = `cd ${repo} && bd close x-1 --reason "done, see log" ${tail}`
        const targets = resolveBdTargets(command, "/session/elsewhere", {})
        expect(await decideBdCloseParsed(parse(command), "/session/elsewhere", undefined, {}, targets)).toBeUndefined()
      }
      expect(seen).toEqual(Array(4).fill({ cwd: realpathSync(repo), store }))
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  describe("closes are looked up as the write planner reads them", () => {
    /** Two checkouts with embedded stores, and the `bd show` calls the gate makes. */
    function twoRepos(): { a: string; b: string; seen: { cwd: string; ids: string[] }[]; done: () => void } {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "close-gate-planner-")))
      for (const name of ["a", "b"]) {
        mkdirSync(join(root, name, ".beads"), { recursive: true })
        writeFileSync(join(root, name, ".beads", "metadata.json"), '{"backend":"dolt","dolt_mode":"embedded"}')
      }
      const seen: { cwd: string; ids: string[] }[] = []
      setBdShowRunForTests((argv, cwd) => {
        const ids = argv.slice(argv.indexOf("show") + 1).filter((word) => !word.startsWith("--"))
        seen.push({ cwd, ids })
        return { exitCode: 0, stdout: JSON.stringify(ids.map((id) => row(id, cwd.endsWith("/b") ? "gate" : "task"))) }
      })
      return { a: join(root, "a"), b: join(root, "b"), seen, done: () => rmSync(root, { recursive: true, force: true }) }
    }

    async function decide(command: string) {
      const targets = resolveBdTargets(command, "/session/elsewhere", {})
      return decideBdCloseParsed(parse(command), "/session/elsewhere", undefined, {}, targets)
    }

    test("arguments after `2>&1` still reach the close's own target", async () => {
      const { a, seen, done } = twoRepos()
      try {
        expect(await decide(`cd ${a} && bd close x-1 2>&1 --reason "done" | tail -1`)).toBeUndefined()
        expect(seen).toEqual([{ cwd: a, ids: ["x-1"] }])
      } finally {
        done()
      }
    })

    test("the same id closed in two directories is looked up in both", async () => {
      const { a, b, seen, done } = twoRepos()
      try {
        const decision = await decide(`cd ${a} && bd close x-1 2>&1 --reason one; cd ${b} && bd close x-1 --reason two`)
        expect(decision).toEqual(expect.objectContaining({ block: true }))
        expect(seen).toEqual([
          { cwd: a, ids: ["x-1"] },
          { cwd: b, ids: ["x-1"] },
        ])
      } finally {
        done()
      }
    })

    test("an id-shaped redirection target is not looked up", async () => {
      const { a, seen, done } = twoRepos()
      try {
        expect(await decide(`cd ${a} && bd close x-1 --reason done > log-2`)).toBeUndefined()
        expect(seen).toEqual([{ cwd: a, ids: ["x-1"] }])
      } finally {
        done()
      }
    })

    test("a close the planner cannot place is refused when the command can select another store", async () => {
      const { a, seen, done } = twoRepos()
      try {
        await expect(decide(`cd ${a} && env bd close x-1 --reason done`)).rejects.toThrow("gate types remain unverified")
        expect(seen).toEqual([])
      } finally {
        done()
      }
    })

    test("a launcher close of an id a planned close also names is still checked", async () => {
      const { a, b, done } = twoRepos()
      try {
        const command = `cd ${a} && bd close x-1 --reason one; BEADS_DIR=${b}/.beads env bd close x-1 --reason two`
        await expect(decide(command)).rejects.toThrow("gate types remain unverified")
      } finally {
        done()
      }
    })

    test("a launcher close in a command that selects no store is looked up in the session's directory", async () => {
      const { seen, done } = twoRepos()
      try {
        expect(await decide("bd close x-1 --reason one; env bd close y-2 --reason two")).toBeUndefined()
        expect(seen).toEqual([
          { cwd: "/session/elsewhere", ids: ["x-1"] },
          { cwd: "/session/elsewhere", ids: ["y-2"] },
        ])
      } finally {
        done()
      }
    })

    test("a planned close without a literal id is not taken for an unplaced one", async () => {
      const { a, seen, done } = twoRepos()
      try {
        expect(await decide(`cd ${a} && bd close "$ID" --reason done`)).toBeUndefined()
        expect(seen).toEqual([])
      } finally {
        done()
      }
    })
    test("a close that writes nothing (--help) is not taken for an unplaced one", async () => {
      const { seen, done } = twoRepos()
      try {
        expect(await decide("bd -C . close --help")).toBeUndefined()
        expect(await decide("bd -C . close 2>&1 --help")).toBeUndefined()
        expect(await decide("cd . && command -v bd close")).toBeUndefined()
        expect(await decide("cd . && command -pv bd close")).toBeUndefined()
        expect(await decide("cd . && command -p -V bd close")).toBeUndefined()
        expect(seen).toEqual([])
      } finally {
        done()
      }
    })

    test("a runner-rewritten close is looked up at its store, not refused", async () => {
      const { a, seen, done } = twoRepos()
      try {
        const store = join(a, ".beads")
        const runner = `/opt/bun /p/bd-embedded-write-runner.ts --beads-store ${store} --beads-store-selected ${store} --beads-wait-ms 20000 --`
        expect(await decide(`BEADS_DIR=${store} ${runner} bd close x-1 --reason done`)).toBeUndefined()
        expect(seen.map((call) => call.ids)).toEqual([["x-1"]])
      } finally {
        done()
      }
    })
  })
})

describe("denyReason", () => {
  test("names the gates and both resolution paths", () => {
    const reason = denyReason(["g-1", "g-2"])
    expect(reason).toContain("g-1, g-2")
    expect(reason).toContain("bd gate resolve")
    expect(reason).toContain("bd gate check")
    expect(reason).toContain("--force")
  })
})
