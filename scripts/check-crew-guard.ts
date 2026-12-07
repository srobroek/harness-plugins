#!/usr/bin/env bun
/**
 * Guard the crew migration: list plugin text that still names a surface the migration drops.
 * Plugins being dropped whole are skipped; every other tracked file under `plugins/` is read,
 * except CHANGELOG.md, which records history.
 *
 * Rules: the `parley_*` tools, Plannotator (outside a `plannotator` plugin), the bare `question`
 * tool, `context7_query`, `mcp__playwright__*` tools, `*-remote` agent twins, and the pi
 * `subagent` tool.
 *
 * Report-only until the phase 1 release lands: findings print as warnings and the run passes.
 * Flip ENFORCE to true to make findings fail the run.
 *
 *   bun scripts/check-crew-guard.ts
 */

import { readFileSync } from "node:fs"
import path from "node:path"

const ENFORCE = false

/** Plugin directories the migration drops whole (package names in brackets where they differ). */
export const DROPPED = new Set([
  "remote-workers",
  "child-gates",
  "herdr-core",
  "modes", // pi-agent-modes
  "statusline",
  "btw",
  "parley", // pi-parley-rounds
])

export type Rule = { id: string; pattern: RegExp; skip?: RegExp; plugins?: { except: string[] } }
export type Finding = { plugin: string; file: string; line: number; rule: string; text: string }

/** Rules over one line; `skip` drops a line the pattern matched that is not the tool. */
export function rules(agents: string[]): Rule[] {
  const twins = agents.length > 0 ? agents.map((a) => a.replace(/[-]/g, "\\-")).join("|") : "(?!)"
  return [
    { id: "parley_", pattern: /\bparley_/ },
    { id: "plannotator", pattern: /plannotator/i, plugins: { except: ["plannotator"] } },
    // the tool name in a code span or a string, not a `"question": ...` key or the English word
    { id: "question tool", pattern: /`question`|"question"(?!\s*:)/ },
    { id: "context7_query", pattern: /\bcontext7_query\b/ },
    { id: "mcp__playwright__", pattern: /\bmcp__playwright__/ },
    { id: "-remote agent", pattern: new RegExp(`\\b(?:${twins})-remote\\b`) },
    // the tool, not an OpenCode agent's `subagent` mode or an `execution_mode`
    {
      id: "subagent tool",
      pattern: /`subagent`|"subagent"|\bsubagent\(/,
      skip: /mode\s*[:=]\s*"subagent"|mode\)\.toBe\("subagent"\)|mode `subagent`|\["subagent", "primary"/,
    },
  ]
}

/** Findings in tracked plugin files (repo-relative path to text). */
export function checkTree(files: Map<string, string>, agents: string[]): Finding[] {
  const all = rules(agents)
  const findings: Finding[] = []
  for (const [file, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const plugin = file.split("/")[1] ?? ""
    if (DROPPED.has(plugin) || path.basename(file) === "CHANGELOG.md" || text.includes("\0")) continue
    const lines = text.split("\n")
    for (const [i, line] of lines.entries())
      for (const rule of all) {
        if (rule.plugins?.except.includes(plugin)) continue
        if (!rule.pattern.test(line) || rule.skip?.test(line)) continue
        findings.push({ plugin, file, line: i + 1, rule: rule.id, text: line.trim().slice(0, 160) })
      }
  }
  return findings
}

/** Agent names in the tree, so `coder-remote` is a twin and `ls-remote` is not. */
export function agentNames(files: string[]): string[] {
  const names = new Set<string>()
  for (const file of files)
    if (/^plugins\/[^/]+\/(?:common\/agents|agents\.src)\/[^/]+\.md$/.test(file))
      names.add(path.basename(file).split(".")[0]?.replace(/-remote$/, "") ?? "")
  names.delete("")
  return [...names].sort((a, b) => b.length - a.length)
}

/** Per-plugin counts by rule, plugins with the most findings first. */
export function summary(findings: Finding[]): string[] {
  const by = new Map<string, Map<string, number>>()
  for (const f of findings) {
    const rules = by.get(f.plugin) ?? new Map<string, number>()
    rules.set(f.rule, (rules.get(f.rule) ?? 0) + 1)
    by.set(f.plugin, rules)
  }
  const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0)
  return [...by]
    .sort(([a, x], [b, y]) => total(y) - total(x) || a.localeCompare(b))
    .map(([plugin, m]) => `${plugin}: ${total(m)} (${[...m].map(([r, n]) => `${r} ${n}`).join(", ")})`)
}

function main(): number {
  const root = path.resolve(import.meta.dir, "..")
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "plugins"], { cwd: root })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`)
  const tracked = listed.stdout.toString().split("\0").filter(Boolean)
  const files = new Map<string, string>()
  for (const file of tracked)
    if (!DROPPED.has(file.split("/")[1] ?? "")) files.set(file, readFileSync(path.join(root, file), "utf8"))
  const findings = checkTree(files, agentNames(tracked))
  const level = ENFORCE ? "error" : "warning"
  for (const f of findings) console.error(`${level}: ${f.file}:${f.line}: [${f.rule}] ${f.text}`)
  if (findings.length === 0) {
    console.log(`check-crew-guard: ${files.size} plugin file(s) clean`)
    return 0
  }
  console.error(`check-crew-guard: ${findings.length} finding(s) by plugin:`)
  for (const line of summary(findings)) console.error(`  ${line}`)
  if (ENFORCE) return 1
  console.error("check-crew-guard: report-only until the phase 1 release; set ENFORCE = true to fail")
  return 0
}

if (import.meta.main) process.exit(main())
