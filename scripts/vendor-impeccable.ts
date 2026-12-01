#!/usr/bin/env bun
/**
 * Vendor the upstream impeccable skill pack into the design plugin, one compiled form per
 * harness, from the `skill-v<version>` tag of github.com/pbakaus/impeccable.
 *
 * The tag commits each provider's compiled pack. Claude Code takes `plugin/skills/impeccable`,
 * upstream's own plugin form, whose paths use `${CLAUDE_SKILL_DIR}`. OpenCode and pi take
 * `.opencode/skills/impeccable` and `.pi/skills/impeccable`, which name the project install path
 * (`.pi/skills/impeccable/scripts/impeccable`); in a plugin install that path does not exist, so
 * it becomes upstream's own placeholder `<skill-base-dir>`. A file all three forms share is
 * written once; a file that differs becomes harness-kit variants (`x.claude.md` replaces `x.md`
 * in that harness alone). The launchers refuse the engine download unless
 * `IMPECCABLE_ALLOW_DOWNLOAD=1`, so nothing is fetched unasked.
 *
 * The whole of plugins/design/common/skills/impeccable/ is written by this script; do not edit it.
 *
 * Every release tarball is checked against the sha256 that scripts/impeccable-pins.json approves
 * for it before anything is extracted. A version with no pin needs `--approve <sha256>`: take the
 * digest from your own download of the tarball, never from this script's error message.
 *
 *   bun scripts/vendor-impeccable.ts [version]                      rewrite the pack from a pinned release
 *   bun scripts/vendor-impeccable.ts <version> --approve <sha256>   pin a new release, then rewrite
 */

import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/** The vendored upstream release; `bun scripts/vendor-impeccable.ts <version>` moves it. */
export const IMPECCABLE_VERSION = "4.12.0"

export const HARNESSES = ["opencode", "claude", "pi"] as const
export type Harness = (typeof HARNESSES)[number]

/** Where each harness's compiled form sits in the upstream tag. */
export const UPSTREAM_FORMS: Record<Harness, string> = {
  opencode: ".opencode/skills/impeccable",
  claude: "plugin/skills/impeccable",
  pi: ".pi/skills/impeccable",
}

/** The project install path each form hard-codes, replaced by upstream's placeholder. */
const PROJECT_PATHS: Partial<Record<Harness, string>> = {
  opencode: ".opencode/skills/impeccable/",
  pi: ".pi/skills/impeccable/",
}
const SKILL_BASE_DIR = "<skill-base-dir>/"

/**
 * The listed description, cut to the 160-character limit of `bun run descriptions`. It keeps
 * upstream's trigger words: design, redesign, critique, audit, polish and DESIGN.md.
 */
export const IMPECCABLE_DESCRIPTION =
  "Use to design, redesign, critique, audit, polish or animate a frontend: pages, dashboards, app UI, components, native screens or a design system (DESIGN.md)."

export const ALLOW_DOWNLOAD_ENV = "IMPECCABLE_ALLOW_DOWNLOAD"
export const ENGINE_INSTALL = "mise use -g npm:impeccable"

const NOTE_LINE = (version: string) =>
  `<!-- Vendored from pbakaus/impeccable skill-v${version} (Apache-2.0) and modified by the design plugin; see NOTICE. Written by scripts/vendor-impeccable.ts; do not edit. -->`

/** `<!-- ... -->` after the frontmatter, or at the top when there is none: Apache-2.0 4(b). */
export function withModificationNote(text: string, version: string): string {
  const note = NOTE_LINE(version)
  const front = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)
  return front ? `${front[0]}\n${note}\n${text.slice(front[0].length)}` : `${note}\n\n${text}`
}

/** A pi or OpenCode form with its project install path made relative to the skill directory. */
export function rewriteProjectPaths(text: string, harness: Harness): string {
  const project = PROJECT_PATHS[harness]
  return project === undefined ? text : text.split(project).join(SKILL_BASE_DIR)
}

/**
 * The `SKILL.md` frontmatter with the short description, and `opencode/autoinvoke: false` so
 * OpenCode lists it only through the `design-guide` router (other harnesses ignore the key).
 */
export function rewriteSkillFrontmatter(text: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  if (!front) throw new Error("impeccable SKILL.md has no frontmatter")
  const lines = (front[1] ?? "").split(/\r?\n/)
  const at = lines.findIndex((line) => line.startsWith("description:"))
  if (at < 0) throw new Error("impeccable SKILL.md frontmatter has no description line")
  lines[at] = `description: ${JSON.stringify(IMPECCABLE_DESCRIPTION)}`
  if (lines.some((line) => line.startsWith("metadata:"))) throw new Error("impeccable SKILL.md already has a metadata block; merge opencode/autoinvoke by hand")
  lines.push("metadata:", "  opencode/autoinvoke: false")
  return `---\n${lines.join("\n")}\n---\n${text.slice(front[0].length)}`
}

const SH_ANCHOR = `if [ -n "$probing" ]; then
  # Inside another launcher's probe: no download, fail fast and quiet.
  exit 127
fi
`
/** The first line of the download body; the guard goes between the probe exit and it. */
const SH_DOWNLOAD_START = `if [ -n "$version" ] && [ "$os" != unknown ] && [ "$arch" != unknown ]; then
`
const SH_GUARD = `# Modified by the harness-plugins design plugin (see ../NOTICE): the engine is
# downloaded only after the user agreed to it, signalled by ${ALLOW_DOWNLOAD_ENV}=1.
if [ "\${${ALLOW_DOWNLOAD_ENV}:-}" != 1 ]; then
  echo "impeccable: no engine found: no impeccable on PATH and none in $cache_root/bin/$version." >&2
  echo "Install the CLI with '${ENGINE_INSTALL}', or ask the user before downloading engine $version from the github.com/pbakaus/impeccable releases; once they agree, rerun with ${ALLOW_DOWNLOAD_ENV}=1." >&2
  exit 127
fi
`

/** The POSIX launcher with its last-resort engine download behind `IMPECCABLE_ALLOW_DOWNLOAD=1`. */
export function patchShLauncher(text: string): string {
  const block = `${SH_ANCHOR}${SH_DOWNLOAD_START}`
  if (text.split(block).length !== 2) throw new Error("scripts/impeccable: the download anchor moved; update SH_ANCHOR in scripts/vendor-impeccable.ts")
  return text.replace(block, `${SH_ANCHOR}${SH_GUARD}${SH_DOWNLOAD_START}`)
}

const CMD_LABEL = ":download\r\n"
/**
 * The `:download` label, only `rem` lines, the probe exit, then the first line of the download
 * body: the guard must sit between the probe exit and any fetch.
 */
const CMD_BLOCK = /\r\n(:download\r\n(?:rem [^\r\n]*\r\n)*if defined IMPECCABLE_LAUNCHER_PROBE exit \/b 127\r\n)(if not defined version goto fail\r\n)/g
const CMD_REFUSED = [
  ":download_refused",
  "rem Modified by the harness-plugins design plugin (see ..\\NOTICE): the engine is",
  `rem downloaded only after the user agreed to it, signalled by ${ALLOW_DOWNLOAD_ENV}=1.`,
  "echo impeccable: no engine found: no impeccable on PATH and none in the version cache. 1>&2",
  `echo Install the CLI with "${ENGINE_INSTALL}", or ask the user before downloading engine %version% from the github.com/pbakaus/impeccable releases; once they agree, rerun with ${ALLOW_DOWNLOAD_ENV}=1. 1>&2`,
  "exit /b 127",
  "",
  "",
].join("\r\n")
const CMD_GUARD = `if not "%${ALLOW_DOWNLOAD_ENV}%"=="1" goto download_refused\r\n`

/** The Windows launcher with the same guard: a refusal label before `:download`, a goto inside it. */
export function patchCmdLauncher(text: string): string {
  if (text.split(`\n${CMD_LABEL}`).length !== 2)
    throw new Error("scripts/impeccable.cmd: the :download label moved; update CMD_LABEL in scripts/vendor-impeccable.ts")
  const blocks = [...text.matchAll(CMD_BLOCK)]
  if (blocks.length !== 1)
    throw new Error("scripts/impeccable.cmd: the probe exit no longer opens the download body; update CMD_BLOCK in scripts/vendor-impeccable.ts")
  const [whole, head, body] = blocks[0] as RegExpMatchArray
  return text.replace(whole, `\r\n${CMD_REFUSED}${head}${CMD_GUARD}${body}`)
}

/** harness-kit's variant name: `x.md` gives `x.<harness>.md`. */
export function variantName(file: string, harness: Harness): string {
  const base = path.posix.basename(file)
  const dot = base.lastIndexOf(".")
  if (dot <= 0) throw new Error(`${file} differs between harnesses but has no extension, so harness-kit cannot vary it`)
  return path.posix.join(path.posix.dirname(file), `${base.slice(0, dot)}.${harness}${base.slice(dot)}`)
}

const VARIANT_LIKE = new RegExp(`\\.(?:${[...HARNESSES, "omp"].join("|")})\\.[^./]+$`)

export type PackFile = { contents: Buffer; executable: boolean }

/**
 * Merge the per-harness forms into one common tree. A file every form shares is written once
 * under its plain name; otherwise the content most forms share (the earlier harness on a tie)
 * takes the plain name and each other form gets its variant.
 */
export function mergeForms(forms: Record<Harness, Map<string, PackFile>>): Map<string, PackFile> {
  const names = new Set(HARNESSES.flatMap((harness) => [...forms[harness].keys()]))
  const merged = new Map<string, PackFile>()
  for (const name of [...names].sort()) {
    if (VARIANT_LIKE.test(name)) throw new Error(`${name} already reads as a harness-kit variant`)
    const missing = HARNESSES.filter((harness) => !forms[harness].has(name))
    if (missing.length > 0) throw new Error(`${name} is missing from the ${missing.join(", ")} form`)
    const files = HARNESSES.map((harness) => forms[harness].get(name) as PackFile)
    const key = (file: PackFile) => `${file.executable}:${file.contents.toString("base64")}`
    const counts = new Map<string, number>()
    for (const file of files) counts.set(key(file), (counts.get(key(file)) ?? 0) + 1)
    const top = Math.max(...counts.values())
    const plain = files.find((file) => counts.get(key(file)) === top) as PackFile
    merged.set(name, plain)
    HARNESSES.forEach((harness, index) => {
      const file = files[index] as PackFile
      if (key(file) !== key(plain)) merged.set(variantName(name, harness), file)
    })
  }
  return merged
}

/** One harness's form, read from the upstream tree and rewritten for a plugin install. */
export function harnessForm(root: string, harness: Harness, version: string): Map<string, PackFile> {
  const dir = path.join(root, UPSTREAM_FORMS[harness])
  const form = new Map<string, PackFile>()
  for (const name of listFiles(dir)) {
    const file = path.join(dir, name)
    const raw = readFileSync(file)
    const executable = (statSync(file).mode & 0o100) !== 0
    let contents: Buffer = raw
    if (name === "scripts/impeccable") contents = Buffer.from(patchShLauncher(raw.toString("utf8")))
    else if (name === "scripts/impeccable.cmd") contents = Buffer.from(patchCmdLauncher(raw.toString("utf8")))
    else if (name.endsWith(".md")) {
      const text = raw.toString("utf8")
      let next = rewriteProjectPaths(text, harness)
      if (harness !== "claude") next = rewritePluginReference(name, next)
      if (name === "SKILL.md") next = rewriteSkillFrontmatter(next)
      if (next !== text) next = withModificationNote(next, version)
      contents = Buffer.from(next)
    }
    form.set(name, { contents, executable })
  }
  return form
}

/** `reference/hooks.md` for OpenCode and pi: upstream's describes the Claude Code and other harness hooks. */
export const PLUGIN_HOOKS_REFERENCE = `# /impeccable hooks

The design plugin does not install impeccable's automatic detector hook on this harness. The
hook would run this skill's launcher after every UI file edit; the plugin runs the detector on
request instead.

## Scan route

Once the changed UI is finished, run the \`design_impeccable_scan\` tool on the changed files
or the served URL, or \`<skill-base-dir>/scripts/impeccable detect --json <targets>\`. Treat
its findings as a corroborating signal and confirm each one on the rendered surface.

Neither route downloads unasked. The tool runs the impeccable on \`PATH\`. Without it, on
OpenCode it uses an engine cached in \`~/.impeccable\`, or refuses at once and never downloads;
on pi it asks before npx fetches impeccable, and refuses when the session cannot ask. The
launcher uses the engine on \`PATH\` or in \`~/.impeccable\` and downloads one only with
\`${ALLOW_DOWNLOAD_ENV}=1\`.

## Routing

The first argument is the action. Defaults to \`status\`.

| Action | What to do |
|---|---|
| \`status\` | Say the design plugin wires no hook here, then run \`<skill-base-dir>/scripts/impeccable hooks status\` and print its output for the detector ignores. |
| \`on\` | Do not run \`hooks on\` and do not edit harness settings. Say the plugin has no per-edit hook here and name the scan route above. |
| \`off\`, \`reset\` | Run \`<skill-base-dir>/scripts/impeccable hooks <action>\` and print its output. |
| \`ignore-rule\`, \`ignore-file\`, \`ignore-value\` | Run \`<skill-base-dir>/scripts/impeccable hooks <action> [args...]\` and print its output. These edit the detector ignores in \`.impeccable/config.json\`, which \`design_impeccable_scan\` and manual \`detect\` runs read too; add \`--local\` only when the user asks for a private exception. |

When the launcher exits 127, the engine is missing: report it and its install,
\`${ENGINE_INSTALL}\`, and do not rerun it with \`${ALLOW_DOWNLOAD_ENV}=1\` unless the user agrees.
`

const DOCTOR_UPDATE = "`impeccable context` reports that at boot as `UPDATE_AVAILABLE` and `npx impeccable update` fixes it, or the harness's plugin manager for a plugin install."
const DOCTOR_UPDATE_PLUGIN =
  "`impeccable context` reports that at boot as `UPDATE_AVAILABLE`. This copy ships with the design plugin, so only the harness's plugin manager updates it, with the plugin: never run `npx impeccable update` or `impeccable install` for it."

/** The OpenCode and pi references that describe an install the design plugin does not make. */
export function rewritePluginReference(name: string, text: string): string {
  if (name === "reference/hooks.md") return PLUGIN_HOOKS_REFERENCE
  if (name === "reference/doctor.md") {
    if (text.split(DOCTOR_UPDATE).length !== 2) throw new Error("reference/doctor.md: the update sentence moved; update DOCTOR_UPDATE in scripts/vendor-impeccable.ts")
    return text.replace(DOCTOR_UPDATE, DOCTOR_UPDATE_PLUGIN)
  }
  return text
}

function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    return entry.isDirectory() ? listFiles(dir, rel) : [rel]
  })
}

export function noticeText(version: string, commit: string, approvedSha256: string, upstreamNotice: string): string {
  return `impeccable
==========

This skill is vendored, in modified form, from:

  Project:     Impeccable
  Repository:  https://github.com/pbakaus/impeccable
  Release:     skill-v${version} (commit ${commit})
  Tarball:     https://api.github.com/repos/pbakaus/impeccable/tarball/refs/tags/skill-v${version}
               sha256 ${approvedSha256}
               (approved in scripts/impeccable-pins.json, checked before extraction)
  Source path: plugin/skills/impeccable (Claude Code), .opencode/skills/impeccable (OpenCode),
               .pi/skills/impeccable (pi)
  Licence:     Apache License 2.0, Copyright 2025 Paul Bakaus

The full licence text is in the LICENSE file beside this one, copied from the same release.
REUSE.toml records the copyright and licence of every file here.

reference/ios.md and reference/android.md are, per upstream's NOTICE.md below, distilled from
ehmo's platform-design-skills (https://github.com/ehmo/platform-design-skills), MIT. They are
licensed Apache-2.0 AND MIT. That project's MIT licence, whose copyright line names no holder,
is in ${PLATFORM_LICENSE_FILE}, copied from commit ${PLATFORM_LICENSE.commit}.

Every file in this directory is written by scripts/vendor-impeccable.ts in the
harness-plugins repository. To move to another release, check the new tarball's sha256
yourself, then run

  bun scripts/vendor-impeccable.ts <version> --approve <sha256>

A file the three forms share ships under its plain name; a file that differs ships as
harness-kit variants (SKILL.claude.md, SKILL.pi.md, ...), each harness receiving its own.

Modifications (Apache-2.0 section 4(b)); each modified Markdown file carries a note below
its frontmatter, and each launcher a comment at the change:

- OpenCode and pi forms: the project install path (.opencode/skills/impeccable/ and
  .pi/skills/impeccable/) became <skill-base-dir>/, upstream's own name for the directory
  that holds SKILL.md, because a plugin installs the skill elsewhere.
- SKILL.md, every form: the description is cut to 160 characters, the listing limit of this
  repository, and metadata opencode/autoinvoke: false is added so OpenCode lists it through
  the design-guide router.
- scripts/impeccable and scripts/impeccable.cmd: the last-resort engine download runs only
  with ${ALLOW_DOWNLOAD_ENV}=1. Without it the launcher prints the install command
  (${ENGINE_INSTALL}) and exits 127, so the engine is never fetched unasked.
- OpenCode and pi forms: reference/hooks.md is replaced by a page that routes to the
  design_impeccable_scan tool, because the plugin installs no hook there; reference/doctor.md
  says the plugin manager, not npx impeccable update, updates this copy.

Not vendored: upstream's Claude Code agents (impeccable-*) and its hooks. The skill falls back
to reference/degraded/ when those agents are absent, and the design plugin runs the detector
through its design_impeccable_scan tool instead of the hook.

Upstream NOTICE.md, verbatim:

${upstreamNotice.trimEnd()}
`
}

export function reuseToml(): string {
  return `version = 1

[[annotations]]
path = "**"
SPDX-FileCopyrightText = "2025 Paul Bakaus"
SPDX-License-Identifier = "Apache-2.0"

# platform-design-skills's MIT licence names no copyright holder (upstream credits ehmo as the
# author, not as the holder), so its share is NOASSERTION, not NONE.
[[annotations]]
path = ["reference/ios.md", "reference/ios.*.md", "reference/android.md", "reference/android.*.md"]
precedence = "override"
SPDX-FileCopyrightText = ["2025 Paul Bakaus", "NOASSERTION"]
SPDX-License-Identifier = "Apache-2.0 AND MIT"

[[annotations]]
path = "${PLATFORM_LICENSE_FILE}"
precedence = "override"
SPDX-FileCopyrightText = "NOASSERTION"
SPDX-License-Identifier = "MIT"

[[annotations]]
path = "NOTICE"
precedence = "override"
SPDX-FileCopyrightText = ["2025 Paul Bakaus", "2026 Sjors Robroek"]
SPDX-License-Identifier = "Apache-2.0"
`
}

/** The MIT licence of ehmo's platform-design-skills, which reference/ios.md and android.md derive from. */
export const PLATFORM_LICENSE = {
  commit: "38dad6e1e3c7f0c430a87903b3237f52922e0f4c",
  sha256: "1126322e2cc8d165adc4c792eeb195717de2bcc7b39be1ce77959d78e87ef685",
} as const
export const PLATFORM_LICENSE_FILE = "LICENSE-platform-design-skills"

export type Pins = Record<string, string>
export const PINS_FILE = path.join(import.meta.dir, "impeccable-pins.json")
const SHA256 = /^[0-9a-f]{64}$/

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * The approved sha256 of the `version` tarball, once `observed` matches it. The approval is the
 * pin in `pins`, or `approve` for a version with no pin; anything else throws before extraction.
 */
export function approvedDigest(version: string, observed: string, pins: Pins, approve?: string): string {
  if (approve !== undefined && !SHA256.test(approve)) throw new Error(`--approve ${approve} is not a lowercase sha256`)
  const pinned = pins[version]
  if (pinned !== undefined && approve !== undefined && approve !== pinned)
    throw new Error(`skill-v${version} is pinned to ${pinned} in scripts/impeccable-pins.json; --approve cannot replace a pin`)
  const expected = pinned ?? approve
  if (expected === undefined)
    throw new Error(`skill-v${version} has no approved sha256; download the tarball yourself, check it, and rerun with --approve <sha256>`)
  if (observed !== expected) throw new Error(`skill-v${version} tarball is sha256 ${observed}, not the approved ${expected}; refusing to extract it`)
  return expected
}

/** `[version] [--approve <sha256>]`. */
export function parseArgs(args: readonly string[]): { version: string; approve?: string } {
  let version: string | undefined
  let approve: string | undefined
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string
    if (arg === "--approve") {
      approve = args[++at]
      if (approve === undefined) throw new Error("--approve needs a sha256")
    } else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`)
    else if (version === undefined) version = arg
    else throw new Error(`unexpected argument ${arg}`)
  }
  version ??= IMPECCABLE_VERSION
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version ${version} is not X.Y.Z`)
  return approve === undefined ? { version } : { version, approve }
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

const REPO = path.join(import.meta.dir, "..")
export const VENDOR_DIR = path.join(REPO, "plugins", "design", "common", "skills", "impeccable")

/** The places that name the pin, each as [file, text before, text after]. */
export function pinSites(from: string, to: string): Array<[string, string, string]> {
  return [
    [path.join(import.meta.dir, "vendor-impeccable.ts"), `IMPECCABLE_VERSION = "${from}"`, `IMPECCABLE_VERSION = "${to}"`],
    [path.join(REPO, "plugins", "design", "package.json"), `"version": ">=${from}"`, `"version": ">=${to}"`],
    [path.join(REPO, "plugins", "design", "README.md"), `\`impeccable\` ${from} or later`, `\`impeccable\` ${to} or later`],
  ]
}

/** Move the pin: this script's constant, the prerequisite's minimum version and the README row. */
function bumpPin(from: string, to: string): void {
  for (const [file, before, after] of pinSites(from, to)) {
    const text = readFileSync(file, "utf8")
    if (text.split(before).length !== 2) throw new Error(`${path.relative(REPO, file)}: expected one ${before}`)
    writeFileSync(file, text.replace(before, after))
  }
}

async function run(argv: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(argv, { cwd, stdout: "inherit", stderr: "inherit" })
  const code = await child.exited
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${code}`)
}

async function main(args: string[]): Promise<void> {
  const { version, approve } = parseArgs(args)
  const pins = JSON.parse(readFileSync(PINS_FILE, "utf8")) as Pins
  const scratch = mkdtempSync(path.join(tmpdir(), "vendor-impeccable-"))
  try {
    const tarball = await download(`https://api.github.com/repos/pbakaus/impeccable/tarball/refs/tags/skill-v${version}`)
    // Checked before the bytes touch the disk, so a changed archive is never extracted.
    const approved = approvedDigest(version, sha256(tarball), pins, approve)
    const platformLicense = await download(`https://raw.githubusercontent.com/ehmo/platform-design-skills/${PLATFORM_LICENSE.commit}/LICENSE`)
    if (sha256(platformLicense) !== PLATFORM_LICENSE.sha256)
      throw new Error(`the platform-design-skills LICENSE at ${PLATFORM_LICENSE.commit} is not sha256 ${PLATFORM_LICENSE.sha256}`)
    writeFileSync(path.join(scratch, "pack.tgz"), tarball)
    await run(["tar", "-xzf", "pack.tgz"], scratch)
    const top = readdirSync(scratch).find((name) => name.startsWith("pbakaus-impeccable-"))
    if (top === undefined) throw new Error("the tarball has no pbakaus-impeccable-<commit> directory")
    const root = path.join(scratch, top)
    const commit = top.slice("pbakaus-impeccable-".length)
    const forms = Object.fromEntries(HARNESSES.map((harness) => [harness, harnessForm(root, harness, version)])) as Record<Harness, Map<string, PackFile>>
    for (const harness of HARNESSES) {
      const skill = forms[harness].get("SKILL.md")?.contents.toString("utf8") ?? ""
      if (!skill.includes(`\nversion: ${version}\n`)) throw new Error(`the ${harness} SKILL.md does not say version: ${version}`)
    }
    const merged = mergeForms(forms)
    rmSync(VENDOR_DIR, { recursive: true, force: true })
    for (const [name, file] of merged) {
      const target = path.join(VENDOR_DIR, name)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, file.contents)
      chmodSync(target, file.executable ? 0o755 : 0o644)
    }
    writeFileSync(path.join(VENDOR_DIR, "LICENSE"), readFileSync(path.join(root, "LICENSE")))
    writeFileSync(path.join(VENDOR_DIR, PLATFORM_LICENSE_FILE), platformLicense)
    const upstreamNotice = existsSync(path.join(root, "NOTICE.md")) ? readFileSync(path.join(root, "NOTICE.md"), "utf8") : "(none)"
    writeFileSync(path.join(VENDOR_DIR, "NOTICE"), noticeText(version, commit, approved, upstreamNotice))
    writeFileSync(path.join(VENDOR_DIR, "REUSE.toml"), reuseToml())
    if (pins[version] === undefined) {
      const next = Object.fromEntries(Object.entries({ ...pins, [version]: approved }).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })))
      writeFileSync(PINS_FILE, `${JSON.stringify(next, null, 2)}\n`)
    }
    if (version !== IMPECCABLE_VERSION) bumpPin(IMPECCABLE_VERSION, version)
    console.log(`vendor-impeccable: wrote skill-v${version} (${commit}) to ${path.relative(REPO, VENDOR_DIR)}; ${merged.size} files`)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  await run(["bun", "run", "build"], REPO)
}

if (import.meta.main) await main(process.argv.slice(2))
