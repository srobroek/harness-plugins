#!/usr/bin/env bun
/**
 * Fail when shipped markdown still carries Oh My Pi steering: `skill://`, `rule://`,
 * `agent://`, `proc://` and the other omp URI schemes, omp tool names, TTSR wording, or
 * omp CLI and config paths. Shipped markdown is every `*.md` under a plugin's `skills/`
 * or `agents/` directory. A `SKILL.md` (or its OpenCode variant `SKILL.opencode.md`) must also open with YAML frontmatter that parses
 * and carries a `name` and a `description`: Claude Code and Codex read it strictly. Every
 * relative markdown link must name a file that exists; an OpenCode variant may name a file that
 * exists only as an OpenCode variant too, since both ship under their plain names. An OMP or pi variant (`<name>.omp.md`,
 * `<name>.pi.md`, which harness-kit ships to that harness alone) may name that harness's tools,
 * so only its frontmatter and links are checked. The per-file rules live in
 * `lib/src/authoring-lint/steering.ts`; this script picks the files and prints the findings.
 *
 *   bun scripts/check-steering.ts           check plugins/*
 *   bun scripts/check-steering.ts <files>   check the named files
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import {
  HARNESS_VARIANT,
  type Finding as LintFinding,
  lintOmpSyntax,
  lintRelativeLinks,
  lintSkillFrontmatter,
  OPENCODE_VARIANT,
} from "../lib/src/authoring-lint.ts"
import { openCodeForms } from "./agent-files.ts"

export type Finding = { file: string; line: number; match: string; reason: string }

const unlinted = (findings: LintFinding[]): Finding[] =>
  findings.map((finding) => ({ file: finding.file, line: finding.line, match: finding.match ?? "", reason: finding.message }))

/** Every steering finding in one markdown text. */
export function checkText(file: string, text: string): Finding[] {
  return unlinted(lintOmpSyntax(file, text))
}

/** Findings for a `SKILL.md` whose frontmatter is not strict YAML with a name and description. */
export function checkSkillFrontmatter(file: string, text: string): Finding[] {
  return unlinted(lintSkillFrontmatter(file, text))
}

/** Findings for relative markdown links in `file` whose target `exists` reports missing. */
export function checkLocalLinks(file: string, text: string, exists: (target: string) => boolean): Finding[] {
  return unlinted(lintRelativeLinks(file, text, exists))
}

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.name.endsWith(".md")) out.push(full)
  }
  return out
}

/** The shipped markdown of every plugin under `pluginsDir`. */
export function shippedMarkdown(pluginsDir: string): string[] {
  const files: string[] = []
  for (const plugin of readdirSync(pluginsDir).sort()) {
    for (const sub of ["skills", "agents"]) {
      const dir = path.join(pluginsDir, plugin, "common", sub)
      if (existsSync(dir) && statSync(dir).isDirectory()) files.push(...walk(dir).sort())
    }
  }
  return files
}

function main(argv: string[]): number {
  const root = path.resolve(import.meta.dir, "..")
  const files = argv.length > 0 ? argv : shippedMarkdown(path.join(root, "plugins"))
  const findings = files.flatMap((file) => {
    const name = path.relative(root, path.resolve(file))
    const text = readFileSync(file, "utf8")
    return [
      ...(openCodeForms("SKILL.md").includes(path.basename(file)) ? checkSkillFrontmatter(name, text) : []),
      ...(HARNESS_VARIANT.test(file) ? [] : checkText(name, text)),
      ...checkLocalLinks(file, text, (target) => existsSync(target) || (OPENCODE_VARIANT.test(file) && existsSync(openCodeForms(target)[1]))).map(
        (finding) => ({ ...finding, file: name }),
      ),
    ]
  })
  for (const finding of findings) console.error(`${finding.file}:${finding.line}: ${finding.reason}`)
  if (findings.length > 0) {
    console.error(`check-steering: ${findings.length} finding(s) in ${new Set(findings.map((f) => f.file)).size} file(s)`)
    return 1
  }
  console.log(`check-steering: ${files.length} file(s) clean`)
  return 0
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
