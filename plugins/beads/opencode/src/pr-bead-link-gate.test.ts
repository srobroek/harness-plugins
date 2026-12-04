import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "@srobroek/opencode-lib/beads-shell"
import { writeExecutable } from "@srobroek/opencode-lib/executable-fixture"

import {
  beadsActive,
  controlFromTargetView,
  controlledByViewerPermission,
  decidePrBeadLink,
  type PrBeadLinkDeps,
  type RepositoryControl,
  readBodyFile,
  repositoryControlFor,
  repositoryControlled,
  sameRepository,
  type TargetLookups,
  type TargetView,
  targetRepositoryControl,
} from "./pr-bead-link-gate.ts"
import { ACCEPTED_FORMS, MAX_BODY_BYTES, mayCreatePr, TRAILER_RULE, validRepository } from "./pr-create-form.ts"

describe("repository subprocess contract", () => {
  test("uses gh repo view's viewerPermission output contract", () => {
    const dir = mkdtempSync(join(tmpdir(), "beads-gh-"))
    const gh = join(dir, "gh")
    const args = join(dir, "args")
    writeExecutable(gh, '#!/bin/sh\nprintf "%s\\n" "$@" > "$GH_ARGS_FILE"\nprintf "%s\\n" "${' + 'GH_PERMISSION:-WRITE}"\n')
    const previousPath = process.env.PATH
    const previousArgsFile = process.env.GH_ARGS_FILE
    const previousPermission = process.env.GH_PERMISSION
    process.env.PATH = `${dir}:${previousPath ?? ""}`
    process.env.GH_ARGS_FILE = args
    process.env.GH_PERMISSION = "WRITE"
    try {
      expect(repositoryControlled("owner/repo")).toEqual({ kind: "controlled" })
      process.env.GH_PERMISSION = "READ"
      expect(repositoryControlled("owner/repo")).toEqual({ kind: "uncontrolled" })
      expect(readFileSync(args, "utf8").trim().split("\n")).toEqual([
        "repo",
        "view",
        "owner/repo",
        "--json",
        "viewerPermission",
        "--jq",
        ".viewerPermission",
      ])
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      if (previousPermission === undefined) delete process.env.GH_PERMISSION
      else process.env.GH_PERMISSION = previousPermission
      if (previousArgsFile === undefined) delete process.env.GH_ARGS_FILE
      else process.env.GH_ARGS_FILE = previousArgsFile
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("refuses when the permission lookup fails and names the failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "beads-gh-failure-"))
    const gh = join(dir, "gh")
    writeExecutable(gh, '#!/bin/sh\nprintf "%s" "permission lookup failed" >&2\nexit 1\n')
    const previousPath = process.env.PATH
    process.env.PATH = `${dir}:${previousPath ?? ""}`
    try {
      const control = repositoryControlled("owner/repo")
      expect(control.kind).toBe("unknown")
      const decision = decidePrBeadLink(parse("gh pr create --title t --body x"), dir, { control: () => control })
      expect(decision?.block).toBe(true)
      expect(decision?.reason).toContain("Repository permission could not be determined")
      expect(decision?.reason).toContain("permission lookup failed")
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("repository control", () => {
  test.each(["--json", "-R", "a", "a/b/c/d", "a/..", "a b/c"])("a repository name %p fails closed without running gh", (name) => {
    const dir = mkdtempSync(join(tmpdir(), "beads-gh-"))
    const ran = join(dir, "ran")
    writeExecutable(join(dir, "gh"), `#!/bin/sh\ntouch '${ran}'\necho WRITE\n`)
    const previousPath = process.env.PATH
    process.env.PATH = `${dir}:${previousPath ?? ""}`
    try {
      expect(repositoryControlled(name).kind).toBe("unknown")
      expect(existsSync(ran)).toBe(false)
    } finally {
      process.env.PATH = previousPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("only write-capable viewer permissions control", () => {
    for (const permission of ["WRITE", "MAINTAIN", "ADMIN"]) expect(controlledByViewerPermission(permission)).toBe(true)
    for (const permission of ["READ", "TRIAGE", null, undefined, ""])
      expect(controlledByViewerPermission(permission)).toBe(false)
  })
})

describe("a PR for another repository", () => {
  const live = mkdtempSync(join(tmpdir(), "beads-live-"))
  mkdirSync(join(live, ".beads"))
  afterAll(() => rmSync(live, { recursive: true, force: true }))
  const lookups = (checkout: string | null, target: (repo: string) => boolean | RepositoryControl) => {
    const asked: string[] = []
    return {
      asked,
      deps: {
        checkout: () => checkout,
        target: (repo: string) => {
          asked.push(repo)
          return target(repo)
        },
      } satisfies TargetLookups,
    }
  }

  test("is judged by the target's own ledger, not the session directory's", () => {
    const { asked, deps } = lookups("srobroek/harness-plugins", () => false)
    expect(repositoryControlFor("srobroek/dotfiles", live, deps)).toBe(false)
    expect(asked).toEqual(["srobroek/dotfiles"])
  })

  test("a live target ledger is still gated, and a failed lookup fails closed", () => {
    expect(repositoryControlFor("other/repo", live, lookups("me/here", () => ({ kind: "controlled" })).deps)).toEqual({ kind: "controlled" })
    const unknown = { kind: "unknown", reason: "lookup failed" } as const
    expect(repositoryControlFor("other/repo", live, lookups("me/here", () => unknown).deps)).toEqual(unknown)
  })

  test("the checkout's own repository, in any spelling, keeps the session ledger", () => {
    for (const repo of ["me/here", "ME/Here", "github.com/me/here"]) {
      const { asked, deps } = lookups("me/here", () => false)
      expect(repositoryControlFor(repo, mkdtempSync(join(tmpdir(), "beads-none-")), deps)).toBe(false)
      expect(asked).toEqual([])
    }
  })

  test("an unreadable checkout keeps the session ledger rather than trusting the named repository", () => {
    const { asked, deps } = lookups(null, () => false)
    repositoryControlFor("other/repo", live, deps)
    expect(asked).toEqual([])
  })

  test("another repository is judged by its own ledger even when the session directory has none", () => {
    const none = mkdtempSync(join(tmpdir(), "beads-none-"))
    try {
      expect(repositoryControlFor("other/repo", none, lookups("me/here", () => ({ kind: "controlled" })).deps)).toEqual({ kind: "controlled" })
      expect(repositoryControlFor("other/repo", none, lookups("me/here", () => false).deps)).toBe(false)
      // The checkout's own repository, or no repository at all, still follows the session directory.
      expect(repositoryControlFor("me/here", none, lookups("me/here", () => ({ kind: "controlled" })).deps)).toBe(false)
      expect(repositoryControlFor(null, none, lookups("me/here", () => ({ kind: "controlled" })).deps)).toBe(false)
    } finally {
      rmSync(none, { recursive: true, force: true })
    }
  })

  test("reads the target view: no .beads, a RETIRED file, a live ledger, an unreadable repository", () => {
    type Beads = NonNullable<NonNullable<TargetView["data"]>["repository"]>["object"]
    const repo = (object: Beads, viewerPermission: unknown = "WRITE"): TargetView => ({ data: { repository: { viewerPermission, object } } })
    expect(controlFromTargetView(repo(null))).toBe(false)
    expect(controlFromTargetView(repo({ entries: [{ name: "RETIRED", type: "blob" }] }))).toBe(false)
    expect(controlFromTargetView(repo({ entries: [{ name: "RETIRED", type: "tree" }] }))).toEqual({ kind: "controlled" })
    expect(controlFromTargetView(repo({ entries: [{ name: "config.yaml", type: "blob" }] }, "READ"))).toEqual({ kind: "uncontrolled" })
    expect(controlFromTargetView({ data: { repository: null } })).toMatchObject({ kind: "unknown" })
  })

  test("asks GitHub for the target's permission and .beads tree in one graphql call", () => {
    const dir = mkdtempSync(join(tmpdir(), "beads-gh-target-"))
    const args = join(dir, "args")
    const view = JSON.stringify({ data: { repository: { viewerPermission: "WRITE", object: { entries: [{ name: "RETIRED", type: "blob" }] } } } })
    writeExecutable(join(dir, "gh"), `#!/bin/sh\nprintf "%s\\n" "$@" > '${args}'\nprintf '%s' '${view}'\n`)
    const previousPath = process.env.PATH
    process.env.PATH = `${dir}:${previousPath ?? ""}`
    try {
      expect(targetRepositoryControl("ghe.example.com/owner/repo")).toBe(false)
      const argv = readFileSync(args, "utf8").trim().split("\n")
      expect(argv.slice(0, 4)).toEqual(["api", "graphql", "--hostname", "ghe.example.com"])
      expect(argv).toContain("owner=owner")
      expect(argv).toContain("name=repo")
      expect(targetRepositoryControl("-R/x")).toMatchObject({ kind: "unknown" })
    } finally {
      process.env.PATH = previousPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("sameRepository ignores case and the default host only", () => {
    expect(sameRepository("A/B", "github.com/a/b")).toBe(true)
    expect(sameRepository("ghe.example.com/a/b", "a/b")).toBe(false)
    expect(sameRepository("a/b", "a/c")).toBe(false)
  })
})

describe("beads activity", () => {
  test("allows bead-less bodies for a regular-file RETIRED sentinel", () => {
    const root = mkdtempSync(join(tmpdir(), "beads-retired-"))
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, ".beads", "RETIRED"), "")
    try {
      expect(beadsActive(root)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test("requires beads for ordinary and malformed RETIRED paths", () => {
    for (const retired of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), "beads-live-"))
      mkdirSync(join(root, ".beads"))
      if (retired) mkdirSync(join(root, ".beads", "RETIRED"))
      try {
        expect(beadsActive(root)).toBe(true)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })
  test("keeps a symlink RETIRED marker active even when it targets a file", () => {
    const root = mkdtempSync(join(tmpdir(), "beads-retired-link-"))
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, "marker"), "")
    symlinkSync(join(root, "marker"), join(root, ".beads", "RETIRED"))
    try {
      expect(beadsActive(root)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test("does not inherit an ancestor sentinel past a nearer live ledger", () => {
    const root = mkdtempSync(join(tmpdir(), "beads-shadow-"))
    mkdirSync(join(root, ".beads"))
    writeFileSync(join(root, ".beads", "RETIRED"), "")
    const child = join(root, "child")
    mkdirSync(join(child, ".beads"), { recursive: true })
    try {
      expect(beadsActive(child)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("readBodyFile", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "beads-bodyfile-"))
    mkdirSync(join(dir, "sub"))
    writeFileSync(join(dir, "ok.md"), "Adds a thing.\n\nBead: a-1\n")
    writeFileSync(join(dir, "sub", "ok.md"), "in sub")
    writeFileSync(join(dir, "edge.md"), "x".repeat(MAX_BODY_BYTES))
    writeFileSync(join(dir, "big.md"), "x".repeat(MAX_BODY_BYTES + 1))
    writeFileSync(join(dir, "bad.md"), Buffer.from([0x42, 0xff, 0xfe]))
    writeFileSync(join(dir, "nul.md"), "a\0b")
    writeFileSync(join(dir, "bom.md"), "\uFEFFBead: a-1")
    mkdirSync(join(dir, "d"))
    symlinkSync(join(dir, "sub"), join(dir, "l"))
    symlinkSync(join(dir, "ok.md"), join(dir, "link.md"))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("reads a regular file relative to the working directory", () => {
    expect(readBodyFile(dir)("ok.md")).toEqual({ ok: true, text: "Adds a thing.\n\nBead: a-1\n" })
    expect(readBodyFile(dir)("sub/ok.md")).toEqual({ ok: true, text: "in sub" })
    expect(readBodyFile(join(dir, "sub"))("ok.md")).toEqual({ ok: true, text: "in sub" })
  })

  test("reads a file of exactly the cap", () => {
    expect(readBodyFile(dir)("edge.md")).toMatchObject({ ok: true })
  })

  test("keeps a BOM in the text, so it still hides a trailer from beadIn", () => {
    expect(readBodyFile(dir)("bom.md")).toEqual({ ok: true, text: "\uFEFFBead: a-1" })
  })

  test.each([
    ["a file over the cap", "big.md", "larger than"],
    ["invalid UTF-8", "bad.md", "not valid UTF-8"],
    ["a NUL byte", "nul.md", "NUL"],
    ["a directory", "d", "not a regular file"],
    ["a symlinked directory", "l/ok.md", "symlink"],
    ["a symlinked final file", "link.md", "could not be opened"],
    ["a missing file", "nope.md", "could not be opened"],
  ])("refuses %s", (_name, path, reason) => {
    const read = readBodyFile(dir)(path)
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.reason).toContain(reason)
  })

  test("an open failure keeps the caught error as its cause and shows only the errno code", () => {
    const read = readBodyFile(dir)("nope.md")
    expect(read.ok).toBe(false)
    if (read.ok) return
    expect(read.cause).toBeInstanceOf(Error)
    expect((read.cause as NodeJS.ErrnoException).code).toBe("ENOENT")
    expect(read.reason).toContain("(ENOENT)")
    expect(read.reason).not.toContain((read.cause as Error).message)
  })

  test("a refusal for a file's content has no cause", () => {
    const read = readBodyFile(dir)("bad.md")
    expect(read).not.toHaveProperty("cause")
  })

  // The test took 0.2 s alone (3 runs); 15 s covers the 10 s child deadline plus load.
  test("refuses a FIFO without blocking", { timeout: 15_000 }, () => {
    const made = spawnSync("mkfifo", [join(dir, "pipe")])
    if (made.status !== 0) {
      console.warn("SKIPPED: mkfifo is unavailable")
      return
    }
    const gate = join(import.meta.dir, "pr-bead-link-gate.ts")
    const script = `import { readBodyFile } from ${JSON.stringify(gate)}
console.log(JSON.stringify(readBodyFile(process.env.DIR ?? "")("pipe")))`
    const child = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, DIR: dir }, timeout: 10_000, encoding: "utf8" })
    expect(child.error).toBeUndefined()
    expect(JSON.parse(child.stdout)).toMatchObject({ ok: false, reason: expect.stringContaining("not a regular file") })
  })
})

describe("decidePrBeadLink", () => {
  const controlled: PrBeadLinkDeps = { control: () => ({ kind: "controlled" }) }
  const decide = (command: string, deps: PrBeadLinkDeps = controlled, cwd = tmpdir()) => decidePrBeadLink(parse(command), cwd, deps)

  test("passes a command that cannot create a PR without asking anything", () => {
    const deps: PrBeadLinkDeps = {
      control: () => {
        throw new Error("lookup")
      },
      note: () => {
        throw new Error("note")
      },
    }
    expect(decide("gh pr list --state open", deps)).toBeNull()
    expect(decide("git push origin main", deps)).toBeNull()
  })

  describe("only a gh in command position that names, or may name, pr create counts", () => {
    const passes = [
      'gh release list --repo o/r --json tagName --jq ".[0]" && echo "$(date)"',
      "gh search issues --repo o/r foo $(echo bar)",
      'gh issue view 12 --repo o/r --json title --jq .title; echo "$HOME"',
      "gh pr view $(git branch --show-current) --json state",
      "gh pr checks $NUM",
      "gh run list --limit $N",
      "gh pr view 1 --web",
      "GH_BROWSER=$X gh pr view 1 --web",
      "gh pr list | head -n 3 && echo $(date)",
      "gh extension list $X",
      "env gh release list $X",
      "timeout 5 gh release list $X",
      "echo gh pr create",
      "grep 'gh pr create' notes.md $X",
      "git commit -m 'run gh pr create later' $X",
      "cat <<'EOF'\nuses $(date) and mentions nothing\nEOF",
      "cat <<EOF\nrun at $(date) and write it up\nEOF",
      "bun -e \"$(cat probe.ts)\" <<'EOF'\nconst pr = new Map(); create(pr)\nEOF",
      "cat > probe.ts <<EOF\nthe pr create step is new at $(date)\nEOF",
      "if gh pr view 1; then :; fi",
      "gh -R o/r release list $(date)",
      "gh --repo o/r pr view $(date)",
    ]
    for (const command of passes) {
      test(`passes ${JSON.stringify(command)}`, () => {
        expect(mayCreatePr(parse(command))).toBe(false)
      })
    }
    test("a gh search that only mentions the words as text passes", () => {
      expect(mayCreatePr(parse('gh search issues --repo o/r "pr create" --json number $(echo x)'))).toBe(false)
    })
    for (const command of [
      "gh pr create --title t",
      "gh pr new --title t",
      "gh $SUB create --title t",
      "gh pr $VERB --title t",
      "gh $(echo pr) create",
      "gh pr `echo create`",
      "$GH pr create",
      "FOO=1 gh pr create --title t",
      "gh -R o/r pr create --title t",
      "gh --repo o/r pr create --title t",
      "gh --repo=o/r pr new --title t",
      "gh --hostname h pr create --title t",
      "gh pr -R o/r create --title t",
      "gh pr --repo=o/r new --title t",
      "gh pr --hostname h create --title t",
      "gh -R o/r pr $VERB",
      "gh -R $R pr create",
      "if gh pr create --title t; then echo ok; fi",
      "while ! gh pr create --title t; do sleep 1; done",
      "time gh pr create --title t",
      "! gh pr create --title t",
      "{ gh pr create --title t; }",
      "( gh pr create --title t )",
      "true; if x; then gh pr create --title t; else :; fi",
      "git push && gh pr create --title t",
      "gh api repos/o/r/pulls -X POST $X",
    ]) {
      test(`still refuses ${JSON.stringify(command)}`, () => {
        expect(mayCreatePr(parse(command))).toBe(true)
      })
    }
    test("a literal create without a Bead line is refused with the form it read", () => {
      expect(decide("gh pr create --title t --body 'No bead here'")?.reason).toContain("This PR names no bead.")
    })
  })

  test("passes an exact form that names a bead without a repository lookup or a note", () => {
    const deps: PrBeadLinkDeps = {
      control: () => {
        throw new Error("lookup")
      },
      note: () => {
        throw new Error("note")
      },
    }
    expect(decide("gh pr create --title t --body 'Bead: a-1'", deps)).toBeNull()
  })

  test("a bead-less exact form is refused with the old reason, the source it read and the accepted forms", () => {
    const decision = decide("gh pr create --title t --body 'Adds a fish alias.'")
    expect(decision?.reason).toContain("This PR names no bead.")
    expect(decision?.reason).toContain("Looked at the --body text, not the branch or the title.")
    expect(decision?.resolution).toBe(`${ACCEPTED_FORMS} ${TRAILER_RULE}`)
  })

  test("a form the gate cannot read is refused naming its one rule, and the body is never echoed", () => {
    const decision = decide("gh pr create --title t --body 'SECRET-TEXT Bead: a-1' extra")
    expect(decision?.reason).toContain("the word at position 8 is not a flag or a flag's value")
    expect(decision?.reason).not.toContain("SECRET-TEXT")
    expect(decision?.resolution).toBe(`${ACCEPTED_FORMS} ${TRAILER_RULE}`)
  })

  test("a body file is read from the working directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "beads-pr-link-"))
    try {
      writeFileSync(join(dir, "none.md"), "Adds a thing.\n")
      writeFileSync(join(dir, "ok.md"), "Adds a thing.\n\nBead: a-1\n")
      expect(decide("gh pr create --title t -F none.md", controlled, dir)?.reason).toContain("Looked at --body-file none.md")
      expect(decide("gh pr create --title t -F ok.md", controlled, dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe("a literal `cd DIR &&` prefix", () => {
    test("reads the body file from DIR and passes a form that names a bead", () => {
      const session = mkdtempSync(join(tmpdir(), "beads-pr-session-"))
      const repo = mkdtempSync(join(tmpdir(), "beads-pr-repo-"))
      try {
        writeFileSync(join(repo, "ok.md"), "Adds a thing.\n\nBead: a-1\n")
        expect(decide(`cd ${repo} && gh pr create --title t -F ok.md`, controlled, session)).toBeNull()
        expect(decide(`cd ${repo} && gh pr create --title t -F ok.md`, controlled, repo)).toBeNull()
      } finally {
        rmSync(session, { recursive: true, force: true })
        rmSync(repo, { recursive: true, force: true })
      }
    })

    test("asks for control and the ledger note at DIR, not at the session directory", () => {
      const dirs: string[] = []
      const deps: PrBeadLinkDeps = {
        control: (_repo, dir) => {
          dirs.push(dir)
          return { kind: "controlled" }
        },
        note: (dir) => {
          dirs.push(`note:${dir}`)
          return undefined
        },
      }
      expect(decide("cd /work/other && gh pr create --title t --body x", deps, "/work/session")?.block).toBe(true)
      expect(dirs).toEqual(["/work/other", "note:/work/other"])
    })

    test("a relative DIR resolves against the session directory", () => {
      const dirs: string[] = []
      const control: PrBeadLinkDeps["control"] = (_repo, dir) => {
        dirs.push(dir)
        return false
      }
      decide("cd sub && gh pr create --title t --body x", { control }, "/work")
      expect(dirs).toEqual(["/work/sub"])
    })

    test("anything after the gh pr create form is still refused", () => {
      expect(decide("cd /work/other && gh pr create --title t --body x | tail -3", controlled, "/work")?.reason).toContain("not the only command")
    })
  })

  test("the repository lookup gets the --repo of the form, or null when the form is refused", () => {
    const seen: (string | null)[] = []
    const deps: PrBeadLinkDeps = {
      control: (repo) => {
        seen.push(repo)
        return false
      },
    }
    decide("gh pr create --title t -R o/r --body x", deps)
    decide("gh pr create -R o/r --fill", deps)
    expect(seen).toEqual(["o/r", null])
  })

  describe("GH_REPO from the session environment", () => {
    const seen: (string | null)[] = []
    const spy = (env: NodeJS.ProcessEnv): PrBeadLinkDeps => ({
      env,
      control: (repo) => {
        seen.push(repo)
        return false
      },
    })
    test.each<[string, string, NodeJS.ProcessEnv, string | null]>([
      ["names no repository", "gh pr create --title t --body x", { GH_REPO: "o/r" }, "o/r"],
      ["names no repository, host form", "gh pr create --title t --body x", { GH_REPO: "h.example/o/r" }, "h.example/o/r"],
      ["has --repo, which wins", "gh pr create -R a/b --body x", { GH_REPO: "o/r" }, "a/b"],
      ["is unreadable", "gh pr create -R o/r --fill", { GH_REPO: "x/y" }, "x/y"],
      ["is empty", "gh pr create --title t --body x", { GH_REPO: "" }, null],
      ["is unset", "gh pr create --title t --body x", {}, null],
      ["is invalid, so the lookup sees it and fails closed", "gh pr create --body x", { GH_REPO: "--json" }, "--json"],
    ])("the lookup gets it when the form %s", (_name, command, env, expected) => {
      seen.length = 0
      decide(command, spy(env))
      expect(seen).toEqual([expected])
    })

    test("a bead-less PR is refused when GH_REPO is controlled and the checkout's repository is not", () => {
      const control: PrBeadLinkDeps["control"] = (repo) => (repo === "o/r" ? { kind: "controlled" } : { kind: "uncontrolled" })
      expect(decide("gh pr create --title t --body x", { env: { GH_REPO: "o/r" }, control })).not.toBeNull()
      expect(decide("gh pr create --title t --body x", { env: {}, control })).toBeNull()
    })
  })

  describe("a gh api call is judged by the repository it targets", () => {
    const api = "gh api repos/o/r/pulls -f title=t"
    /** Write access to the repositories named; everything else is read-only. */
    const writeTo = (...names: string[]): PrBeadLinkDeps["control"] => (repo) =>
      repo !== null && names.includes(repo) ? { kind: "controlled" } : { kind: "uncontrolled" }
    const gate = (command: string, control: PrBeadLinkDeps["control"], env: NodeJS.ProcessEnv = {}) =>
      decide(command, { control, env })

    test("the endpoint's repository decides, not GH_REPO", () => {
      expect(gate(api, writeTo("github.com/o/r"), { GH_REPO: "x/y" })).not.toBeNull()
      expect(gate(api, writeTo("github.com/x/y", "x/y"), { GH_REPO: "x/y" })).toBeNull()
    })

    test("placeholders resolve through GH_REPO, as gh does", () => {
      const placeholders = "gh api 'repos/{owner}/{repo}/pulls' -f title=t"
      expect(gate(placeholders, writeTo("github.com/x/y"), { GH_REPO: "x/y" })).not.toBeNull()
      expect(gate(placeholders, writeTo("github.com/o/r"), { GH_REPO: "x/y" })).toBeNull()
    })

    test("placeholders take only the owner and name from GH_REPO and keep the endpoint's host", () => {
      const command = "gh api --hostname ghe.example 'repos/{owner}/{repo}/pulls' -f title=t"
      expect(gate(command, writeTo("ghe.example/x/y"), { GH_REPO: "x/y" })).not.toBeNull()
      expect(gate(command, writeTo("x/y", "github.com/x/y"), { GH_REPO: "x/y" })).toBeNull()
      expect(gate(command, writeTo("ghe.example/x/y"), { GH_REPO: "ghe.example/x/y" })).not.toBeNull()
    })

    test("placeholders whose GH_REPO names another host fail closed", () => {
      const seen: (string | null)[] = []
      decide("gh api 'repos/{owner}/{repo}/pulls' -f title=t", { env: { GH_REPO: "ghe.example/x/y" }, control: (repo) => (seen.push(repo), false) })
      expect(seen).toHaveLength(1)
      expect(validRepository(seen[0] as string)).toBe(false)
    })

    test("an explicit github.com endpoint is looked up on github.com whatever GH_HOST says", () => {
      const env = { GH_HOST: "ghe.example" }
      for (const command of ["gh api -f t=1 https://api.github.com/repos/o/r/pulls", "gh api --hostname github.com -f t=1 repos/o/r/pulls"]) {
        expect(gate(command, writeTo("github.com/o/r"), env)).not.toBeNull()
        expect(gate(command, writeTo("ghe.example/o/r", "o/r"), env)).toBeNull()
      }
    })

    test("placeholders without GH_REPO resolve through the checkout (null)", () => {
      const seen: (string | null)[] = []
      decide("gh api 'repos/{owner}/{repo}/pulls' -f title=t", { control: (repo) => (seen.push(repo), false) })
      expect(seen).toEqual([null])
    })

    test.each([
      ["--hostname", "gh api --hostname ghe.example repos/o/r/pulls -f t=1", {}],
      ["GH_HOST", api, { GH_HOST: "ghe.example" }],
      ["a GHES URL", "gh api -f t=1 https://ghe.example/api/v3/repos/o/r/pulls", {}],
    ])("the host comes from %s", (_name, command, env) => {
      expect(gate(command, writeTo("ghe.example/o/r"), env)).not.toBeNull()
      expect(gate(command, writeTo("github.com/o/r", "o/r"), env)).toBeNull()
    })

    test("an unresolved destination is looked up under a name that fails closed", () => {
      const seen: (string | null)[] = []
      decide("gh api $EP -f t=1", { control: (repo) => (seen.push(repo), false) })
      expect(seen).toHaveLength(1)
      expect(seen[0]).not.toBeNull()
      expect(repositoryControlled(seen[0] as string).kind).toBe("unknown")
    })

    test("a pr create beside the api call is judged against its own repository too", () => {
      const command = `${api} && gh pr create --body x`
      expect(gate(command, writeTo("x/y"), { GH_REPO: "x/y" })).not.toBeNull()
      expect(gate(command, writeTo("github.com/o/r"), { GH_REPO: "x/y" })).not.toBeNull()
      expect(gate(command, writeTo("z/z"), { GH_REPO: "x/y" })).toBeNull()
    })
  })

  test("an api call that creates a PR is refused as a form the gate cannot read", () => {
    const decision = decide("gh api repos/o/r/pulls -f title=t")
    expect(decision?.reason).toContain("the command is not `gh pr create` or `gh pr new`")
  })

  test.each<[string, PrBeadLinkDeps["control"]]>([
    ["no ledger", () => false],
    ["an uncontrolled repository", () => ({ kind: "uncontrolled" })],
  ])("a bead-less PR passes for %s", (_name, control) => {
    expect(decide("gh pr create --title t --body x", { control })).toBeNull()
    expect(decide("env -S 'gh pr create'", { control })).toBeNull()
  })

  test("a bead-less PR is refused when the control is plain true", () => {
    expect(decide("gh pr create --title t --body x", { control: () => true })).not.toBeNull()
  })
})
