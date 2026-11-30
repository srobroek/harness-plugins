import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { writeExecutable } from "../lib/src/executable-fixture.ts"
import { parseSkillFile } from "../lib/src/skill-files.ts"
import { SKILL_DESCRIPTION } from "./check-descriptions.ts"
import {
  ALLOW_DOWNLOAD_ENV,
  HARNESSES,
  IMPECCABLE_DESCRIPTION,
  IMPECCABLE_VERSION,
  mergeForms,
  type PackFile,
  patchCmdLauncher,
  patchShLauncher,
  rewriteProjectPaths,
  rewriteSkillFrontmatter,
  VENDOR_DIR,
  variantName,
} from "./vendor-impeccable.ts"

// The launcher runs a handful of shell builtins and exits; measured under 1 s, the
// default 5 s leaves no room for a first-exec endpoint scan of /bin/sh.
setDefaultTimeout(30_000)

const DESIGN = path.join(import.meta.dir, "..", "plugins", "design")
const file = (contents: string, executable = false): PackFile => ({ contents: Buffer.from(contents), executable })

test("the description keeps the trigger words within the listing limit", () => {
  expect(IMPECCABLE_DESCRIPTION.length).toBeLessThanOrEqual(SKILL_DESCRIPTION)
  for (const word of ["design", "redesign", "critique", "audit", "polish", "DESIGN.md"]) expect(IMPECCABLE_DESCRIPTION).toContain(word)
})

test("rewriteSkillFrontmatter replaces the description and hides the skill from the OpenCode listing", () => {
  const out = rewriteSkillFrontmatter('---\nname: impeccable\ndescription: "long"\nversion: 1.0.0\n---\nbody\n')
  const skill = parseSkillFile(out)
  expect(skill.description).toBe(IMPECCABLE_DESCRIPTION)
  expect(skill.autoinvoke).toBe(false)
  expect(skill.content).toBe("body\n")
})

test("rewriteProjectPaths makes the pi and OpenCode paths relative to the skill directory", () => {
  expect(rewriteProjectPaths("run `.pi/skills/impeccable/scripts/impeccable shot`", "pi")).toBe("run `<skill-base-dir>/scripts/impeccable shot`")
  expect(rewriteProjectPaths(".opencode/skills/impeccable/scripts/impeccable", "opencode")).toBe("<skill-base-dir>/scripts/impeccable")
  const claude = '"$' + '{CLAUDE_SKILL_DIR}/scripts/impeccable"'
  expect(rewriteProjectPaths(claude, "claude")).toBe(claude)
})

test("mergeForms writes a shared file once and a differing one as harness-kit variants", () => {
  const forms = {
    opencode: new Map([
      ["a.md", file("same")],
      ["SKILL.md", file("generic")],
    ]),
    claude: new Map([
      ["a.md", file("same")],
      ["SKILL.md", file("claude")],
    ]),
    pi: new Map([
      ["a.md", file("same")],
      ["SKILL.md", file("generic")],
    ]),
  }
  const merged = mergeForms(forms)
  expect([...merged.keys()].sort()).toEqual(["SKILL.claude.md", "SKILL.md", "a.md"])
  expect(merged.get("SKILL.md")?.contents.toString()).toBe("generic")
  expect(merged.get("SKILL.claude.md")?.contents.toString()).toBe("claude")
  expect(variantName("reference/live.md", "pi")).toBe("reference/live.pi.md")
})

test("mergeForms refuses a file one form lacks", () => {
  const forms = { opencode: new Map([["a.md", file("x")]]), claude: new Map<string, PackFile>(), pi: new Map([["a.md", file("x")]]) }
  expect(() => mergeForms(forms)).toThrow("missing from the claude form")
})

test("the launcher patches fail loudly when the upstream anchor moves", () => {
  expect(() => patchShLauncher("#!/bin/sh\necho moved\n")).toThrow("anchor moved")
  expect(() => patchCmdLauncher("@echo off\r\n")).toThrow(":download label moved")
})

test("the vendored pack records its pin, licence and both launcher guards", () => {
  const notice = readFileSync(path.join(VENDOR_DIR, "NOTICE"), "utf8")
  expect(notice).toContain(`skill-v${IMPECCABLE_VERSION}`)
  expect(readFileSync(path.join(VENDOR_DIR, "LICENSE"), "utf8")).toContain("Apache License")
  expect(readFileSync(path.join(VENDOR_DIR, "REUSE.toml"), "utf8")).toContain('SPDX-License-Identifier = "Apache-2.0"')
  expect(readFileSync(path.join(VENDOR_DIR, "SKILL.md"), "utf8")).toContain(`\nversion: ${IMPECCABLE_VERSION}\n`)
  expect(readFileSync(path.join(VENDOR_DIR, "scripts", "impeccable"), "utf8")).toContain(`"$` + `{${ALLOW_DOWNLOAD_ENV}:-}" != 1`)
  expect(readFileSync(path.join(VENDOR_DIR, "scripts", "impeccable.cmd"), "utf8")).toContain(`"%${ALLOW_DOWNLOAD_ENV}%"=="1"`)
  const manifest = JSON.parse(readFileSync(path.join(DESIGN, "package.json"), "utf8"))
  const prerequisite = manifest["agent-plugins"].prerequisites.find((entry: { bin: string }) => entry.bin === "impeccable")
  expect(prerequisite.version).toBe(`>=${IMPECCABLE_VERSION}`)
})

function walk(dir: string, prefix = ""): string[] {
  return readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    return entry.isDirectory() ? walk(dir, rel) : [rel]
  })
}

for (const harness of HARNESSES) {
  test(`the ${harness} tree ships the impeccable skill with its launcher and no project install path`, () => {
    const dir = path.join(DESIGN, harness, "skills", "impeccable")
    for (const name of ["SKILL.md", "LICENSE", "NOTICE", "REUSE.toml", "scripts/impeccable.cmd", "scripts/engine-checksums.txt"])
      expect(existsSync(path.join(dir, name)), `${harness}/${name}`).toBe(true)
    expect(statSync(path.join(dir, "scripts", "impeccable")).mode & 0o100).not.toBe(0)
    const skill = parseSkillFile(readFileSync(path.join(dir, "SKILL.md"), "utf8"))
    expect(skill.name).toBe("impeccable")
    expect(skill.description).toBe(IMPECCABLE_DESCRIPTION)
    const files = walk(dir)
    expect(files.filter((name) => /\.(?:claude|opencode|pi|omp)\.[^./]+$/.test(name))).toEqual([])
    for (const name of files.filter((entry) => entry.endsWith(".md")))
      expect(readFileSync(path.join(dir, name), "utf8"), `${harness}/${name}`).not.toMatch(/\.(?:pi|opencode|claude)\/skills\/impeccable\/scripts/)
  })
}

test("the vendored launcher refuses the engine download without consent and touches no network", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "impeccable-launcher-"))
  try {
    const bin = path.join(scratch, "bin")
    mkdirSync(bin)
    const calls = path.join(scratch, "fetch-calls")
    // curl and wget stand-ins record any fetch; /usr/bin and /bin hold no impeccable.
    for (const fetcher of ["curl", "wget"]) writeExecutable(path.join(bin, fetcher), `echo ${fetcher} "$@" >> "${calls}"\nexit 7\n`)
    const launcher = path.join(DESIGN, "pi", "skills", "impeccable", "scripts", "impeccable")
    const child = Bun.spawn(["/bin/sh", launcher, "detect", "--json", "."], {
      cwd: scratch,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: path.join(scratch, "home"), IMPECCABLE_HOME: path.join(scratch, "cache") },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(code).toBe(127)
    expect(stderr).toContain("mise use -g npm:impeccable")
    expect(stderr).toContain(`${ALLOW_DOWNLOAD_ENV}=1`)
    expect(existsSync(calls)).toBe(false)
    expect(existsSync(path.join(scratch, "cache"))).toBe(false)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
