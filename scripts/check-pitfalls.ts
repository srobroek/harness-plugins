#!/usr/bin/env bun
/**
 * Check every skill's `references/pitfalls.md`: SKILL.md links it, and each `## ` entry
 * carries `**Symptom:**`, `**Cause:**` and `**Fix:**` lines in that order, with the
 * Symptom holding the exact, greppable text in a code span. See "Skill pitfalls" in AGENTS.md.
 * The per-file rules live in `lib/src/authoring-lint/pitfalls.ts`.
 *
 *   bun scripts/check-pitfalls.ts   check plugins/*
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { type Finding as LintFinding, lintPitfalls, lintPitfallsPointer, PITFALLS_POINTER } from "../lib/src/authoring-lint.ts"
import { openCodeForms } from "./agent-files.ts"

export type Finding = { file: string; line: number; reason: string }

const unlinted = (findings: LintFinding[]): Finding[] =>
  findings.map((finding) => ({ file: finding.file, line: finding.line, reason: finding.message }))

/** Findings for one pitfalls file. */
export function checkPitfalls(file: string, text: string): Finding[] {
  return unlinted(lintPitfalls(file, text))
}

/** Findings for a skill directory: a pitfalls file must be linked from SKILL.md and well formed. Either may be an OpenCode variant. */
export function checkSkillDir(dir: string): Finding[] {
  const pitfalls = openCodeForms(path.join(dir, PITFALLS_POINTER)).find((file) => existsSync(file))
  if (pitfalls === undefined) return []
  const skill = openCodeForms(path.join(dir, "SKILL.md")).find((file) => existsSync(file)) ?? path.join(dir, "SKILL.md")
  return unlinted([
    ...lintPitfalls(pitfalls, readFileSync(pitfalls, "utf8")),
    ...lintPitfallsPointer(skill, existsSync(skill) ? readFileSync(skill, "utf8") : undefined),
  ])
}

function main(): number {
  const root = path.resolve(import.meta.dir, "..")
  const plugins = path.join(root, "plugins")
  const findings: Finding[] = []
  let count = 0
  for (const plugin of readdirSync(plugins).sort()) {
    const skills = path.join(plugins, plugin, "common", "skills")
    if (!existsSync(skills)) continue
    for (const skill of readdirSync(skills).sort()) {
      const dir = path.join(skills, skill)
      if (openCodeForms(path.join(dir, PITFALLS_POINTER)).some((file) => existsSync(file))) count++
      findings.push(...checkSkillDir(dir))
    }
  }
  for (const f of findings) console.error(`${path.relative(root, f.file)}:${f.line}: ${f.reason}`)
  if (findings.length > 0) {
    console.error(`check-pitfalls: ${findings.length} finding(s)`)
    return 1
  }
  console.log(`check-pitfalls: ${count} pitfalls file(s) clean`)
  return 0
}

if (import.meta.main) process.exit(main())
