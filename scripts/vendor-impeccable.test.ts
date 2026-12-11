import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { writeExecutable } from "../lib/src/executable-fixture.ts"
import { parseSkillFile } from "../lib/src/skill-files.ts"
import { SKILL_DESCRIPTION } from "./check-descriptions.ts"
import {
  ALLOW_DOWNLOAD_ENV,
  addOverridesPointer,
  approvedDigest,
  HARNESSES,
  IMPECCABLE_DESCRIPTION,
  IMPECCABLE_VERSION,
  mergeForms,
  OVERRIDES_POINTER,
  type PackFile,
  PINS_FILE,
  PLATFORM_LICENSE_FILE,
  parseArgs,
  patchCmdLauncher,
  patchShLauncher,
  pinSites,
  rewriteProjectPaths,
  rewriteSkillFrontmatter,
  syncPins,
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
  expect(() => patchCmdLauncher("@echo off\r\n")).toThrow(":download_start label moved")
})

const SH_PROBE = 'if [ -n "$probing" ]; then\n  # Inside another launcher\'s probe: no download, fail fast and quiet.\n  exit 127\nfi\nif [ -n "$openai_plugin_root" ] && [ "$openai_plugin_local" = 0 ] && openai_plugin_confirmed_web; then\n  openai_plugin_sandbox_fallback "$@" || :\nfi\n\n'
const SH_BODY = 'if [ -n "$version" ] && [ "$os" != unknown ] && [ "$arch" != unknown ]; then\n'
const CMD_HEAD = "@echo off\r\ngoto download\r\n\r\n:download\r\nrem Hooks.\r\n:download_start\r\nrem Last resort.\r\n"
const CMD_PROBE = "if defined IMPECCABLE_LAUNCHER_PROBE exit /b 127\r\n"
const CMD_BODY = "if not defined version goto fail\r\ncurl.exe -o x %url%\r\n"

test("the launcher guards sit between the probe exit and the start of the download body", () => {
  const sh = patchShLauncher(`#!/bin/sh\n${SH_PROBE}${SH_BODY}  curl "$url"\nfi\n`)
  expect(sh.indexOf(ALLOW_DOWNLOAD_ENV)).toBeGreaterThan(sh.indexOf("exit 127"))
  expect(sh.indexOf(ALLOW_DOWNLOAD_ENV)).toBeLessThan(sh.indexOf("curl"))
  const cmd = patchCmdLauncher(`${CMD_HEAD}${CMD_PROBE}${CMD_BODY}`)
  const guard = cmd.indexOf(`goto download_refused`)
  expect(guard).toBeGreaterThan(cmd.indexOf(CMD_PROBE))
  expect(guard).toBeLessThan(cmd.indexOf("curl.exe"))
  expect(cmd.indexOf(":download_refused")).toBeLessThan(cmd.indexOf("\r\n:download_start\r\n"))
})

test("a probe exit kept but moved below a fetch is refused, not patched too late", () => {
  expect(() => patchCmdLauncher(`${CMD_HEAD}curl.exe -o x %url%\r\n${CMD_PROBE}if not defined version goto fail\r\n`)).toThrow(
    "no longer opens the download body",
  )
  expect(() => patchCmdLauncher(`${CMD_HEAD}${CMD_PROBE}curl.exe -o x %url%\r\nif not defined version goto fail\r\n`)).toThrow(
    "no longer opens the download body",
  )
  expect(() => patchShLauncher(`#!/bin/sh\n${SH_PROBE}curl "$url"\n${SH_BODY}fi\n`)).toThrow("anchor moved")
})

const DIGEST = "a".repeat(64)
const OTHER = "b".repeat(64)

test("approvedDigest accepts a tarball only at its approved sha256", () => {
  expect(approvedDigest("1.0.0", DIGEST, { "1.0.0": DIGEST })).toBe(DIGEST)
  expect(approvedDigest("2.0.0", DIGEST, {}, DIGEST)).toBe(DIGEST)
})

test("approvedDigest refuses a mismatched tarball before extraction", () => {
  expect(() => approvedDigest("1.0.0", OTHER, { "1.0.0": DIGEST })).toThrow(`not the approved ${DIGEST}; refusing to extract it`)
  expect(() => approvedDigest("2.0.0", OTHER, {}, DIGEST)).toThrow("refusing to extract it")
  expect(() => approvedDigest("2.0.0", DIGEST, {})).toThrow("rerun with --approve <sha256>")
  expect(() => approvedDigest("1.0.0", OTHER, { "1.0.0": DIGEST }, OTHER)).toThrow("--approve cannot replace a pin")
  expect(() => approvedDigest("2.0.0", DIGEST, {}, "not-a-digest")).toThrow("is not a lowercase sha256")
})

test("parseArgs reads the version and --approve", () => {
  expect(parseArgs([])).toEqual({ version: IMPECCABLE_VERSION })
  expect(parseArgs(["4.13.0", "--approve", DIGEST])).toEqual({ version: "4.13.0", approve: DIGEST })
  expect(() => parseArgs(["4.13.0", "--approve"])).toThrow("needs a sha256")
  expect(() => parseArgs(["latest"])).toThrow("is not X.Y.Z")
})

test("the design plugin's departures from impeccable live in its own steering, which the router and agents load", () => {
  const design = path.join(import.meta.dir, "..", "plugins", "design")
  const overrides = readFileSync(path.join(design, "common", "skills", "design-guide", "references", "impeccable-overrides.md"), "utf8")
  for (const route of ["## harden", "## layout and typeset", "## doctor and updates", "## hooks", "## Sign-in", "## Critique by a subagent"])
    expect(overrides).toContain(route)
  expect(readFileSync(path.join(design, "common", "skills", "design-guide", "SKILL.md"), "utf8")).toContain("references/impeccable-overrides.md")
  for (const agent of ["ui-implementer", "ui-ux-specialist"])
    expect(readFileSync(path.join(design, "agents.src", `${agent}.md`), "utf8"), agent).toContain("references/impeccable-overrides.md")
  expect(readFileSync(path.join(design, "agents.src", "design-critic.md"), "utf8")).toContain("not the `impeccable`\nskill's `critique` route")
})

test("a re-vendor after a constant-only Renovate bump still moves the prerequisite and README pins", () => {
  const files = new Map(pinSites("9.9.9").map(([file]) => [file, readFileSync(file, "utf8")]))
  const [constant] = pinSites("9.9.9")
  files.set(constant![0], files.get(constant![0])!.replace(/IMPECCABLE_VERSION = "[\d.]+"/, 'IMPECCABLE_VERSION = "9.9.9"'))
  syncPins("9.9.9", (file) => files.get(file)!, (file, text) => files.set(file as string, text as string))
  for (const [file, , text] of pinSites("9.9.9")) expect(files.get(file), `${file}: ${text}`).toContain(text)
  expect(pinSites("9.9.9").map(([, , text]) => text)).toEqual(['IMPECCABLE_VERSION = "9.9.9"', '"version": ">=9.9.9"', "`impeccable` 9.9.9 or later", "release `skill-v9.9.9`"])
})

test("SKILL.md sends every reader to the design plugin's overrides first", () => {
  const out = addOverridesPointer("---\nname: impeccable\n---\n# Body\n")
  expect(out).toBe(`---\nname: impeccable\n---\n\n${OVERRIDES_POINTER}\n# Body\n`)
  for (const dir of [VENDOR_DIR, path.join(DESIGN, "pi", "skills", "impeccable"), path.join(DESIGN, "claude", "skills", "impeccable"), path.join(DESIGN, "opencode", "skills", "impeccable")])
    expect(readFileSync(path.join(dir, "SKILL.md"), "utf8"), dir).toContain(OVERRIDES_POINTER)
  for (const agent of ["ui-implementer", "ui-ux-specialist"])
    expect(readFileSync(path.join(DESIGN, "common", "agents", `${agent}.pi.md`), "utf8"), agent).toContain("references/impeccable-overrides.md")
  expect(readFileSync(path.join(DESIGN, "common", "agents", "design-critic.pi.md"), "utf8")).toContain("skill's `critique` route")
})

test("the pinned release is vendored (a Renovate bump PR fails here until it is)", () => {
  const pins = JSON.parse(readFileSync(PINS_FILE, "utf8")) as Record<string, string>
  const fix = `run bun scripts/vendor-impeccable.ts ${IMPECCABLE_VERSION} --approve <sha256 of your own download of the skill-v${IMPECCABLE_VERSION} tarball>`
  expect(pins[IMPECCABLE_VERSION], `impeccable ${IMPECCABLE_VERSION} has no approved sha256: ${fix}`).toBeString()
  expect(readFileSync(path.join(VENDOR_DIR, "SKILL.md"), "utf8").includes(`\nversion: ${IMPECCABLE_VERSION}\n`), `the vendored pack is not ${IMPECCABLE_VERSION}: ${fix}`).toBeTrue()
})

test("the vendored pack records its pin, licence and both launcher guards", () => {
  const notice = readFileSync(path.join(VENDOR_DIR, "NOTICE"), "utf8")
  expect(notice).toContain(`skill-v${IMPECCABLE_VERSION}`)
  const pins = JSON.parse(readFileSync(PINS_FILE, "utf8")) as Record<string, string>
  expect(notice).toContain(`sha256 ${pins[IMPECCABLE_VERSION]}`)
  expect(readFileSync(path.join(VENDOR_DIR, "LICENSE"), "utf8")).toContain("Apache License")
  expect(readFileSync(path.join(VENDOR_DIR, PLATFORM_LICENSE_FILE), "utf8")).toStartWith("MIT License")
  const reuse = readFileSync(path.join(VENDOR_DIR, "REUSE.toml"), "utf8")
  expect(reuse).toContain('SPDX-License-Identifier = "Apache-2.0"')
  expect(reuse).toContain('SPDX-License-Identifier = "Apache-2.0 AND MIT"')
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
