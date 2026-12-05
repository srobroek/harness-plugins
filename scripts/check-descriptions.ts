#!/usr/bin/env bun
/**
 * Keep what our plugins add to every model request small. Fails when:
 *
 * - a tool's first description line runs past TOOL_FIRST_LINE characters (Code Mode
 *   lists only that line, cut at 120), or its input schema past TOOL_SCHEMA characters
 *   (CODEMODE_TOOL_SCHEMA for a Code Mode tool, whose schema reaches the model only through
 *   `search` or as a catalog signature, never in every request);
 * - a tool opts out of Code Mode (`codemode: false`) without a
 *   `check-descriptions: direct <reason>` comment in the plugin's source;
 * - a skill description runs past SKILL_DESCRIPTION, or an agent description past
 *   AGENT_DESCRIPTION (both are listed on every request);
 * - an `opencode/instructions/*.md` block a context hook adds to the system prompt runs past
 *   CONTEXT_BLOCK characters.
 *
 * Tools are read by running each plugin's `setup` against the in-memory fake context, so
 * no host, model or network is involved; everything else is read from the files. The per-file
 * rules live in `lib/src/authoring-lint/descriptions.ts`; this script walks the plugins.
 *
 *   bun scripts/check-descriptions.ts                check plugins/*
 *   bun scripts/check-descriptions.ts <plugins-dir>  check another plugins directory
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  type Finding as LintFinding,
  lintAgentDescription,
  lintContextBlock,
  lintSkillDescription,
  lintTool,
  type ToolInfo,
} from "../lib/src/authoring-lint.ts"
import { parseSkillFile } from "../lib/src/skill-files.ts"
import { createFakeContext } from "../lib/src/testing.ts"
import { isTranslatedAgentFile, openCodeForms } from "./agent-files.ts"

export { AGENT_DESCRIPTION, CONTEXT_BLOCK, SKILL_DESCRIPTION, TOOL_FIRST_LINE, type ToolInfo } from "../lib/src/authoring-lint.ts"

/** Findings that are accepted for now, by `<kind>:<name>`, each with the reason. */
const EXEMPT: Record<string, string> = {
  "block:speckit-beads/speckit-workflow.md":
    "added only in SpecKit repositories, and its MUST rules redirect the upstream /speckit.* skills on every turn",
}

const DIRECT_COMMENT = /check-descriptions:\s*direct\s+\S/

export type Finding = { key: string; where: string; reason: string }

const keyed = (key: string, findings: LintFinding[]): Finding[] =>
  findings.map((finding) => ({ key, where: finding.file, reason: finding.message }))

/** Findings for one registered tool. `direct` says the plugin source justifies `codemode: false`. */
export function checkTool(plugin: string, tool: ToolInfo, direct: boolean): Finding[] {
  return keyed(`tool:${tool.name}`, lintTool(`plugins/${plugin} tool ${tool.name}`, tool, direct))
}

/** Findings for one `SKILL.md`. */
export function checkSkill(file: string, text: string): Finding[] {
  return keyed(`skill:${parseSkillFile(text).name}`, lintSkillDescription(file, text))
}

/** Findings for one agent file. */
export function checkAgent(file: string, text: string): Finding[] {
  return keyed(`agent:${path.basename(file, ".md")}`, lintAgentDescription(file, text))
}

/** Findings for one context-hook instructions block. */
export function checkBlock(plugin: string, name: string, text: string): Finding[] {
  return keyed(`block:${plugin}/${name}`, lintContextBlock(`plugins/${plugin}/opencode/instructions/${name}`, text))
}

/** Drop the exempt findings, and report an exemption that no longer matches a finding. */
export function unexempted(findings: readonly Finding[], exempt: Record<string, string> = EXEMPT): Finding[] {
  const keys = new Set(findings.map((finding) => finding.key))
  const stale = Object.keys(exempt)
    .filter((key) => !keys.has(key))
    .map((key) => ({ key, where: "scripts/check-descriptions.ts", reason: `exemption ${key} matches nothing; remove it` }))
  return [...findings.filter((finding) => exempt[finding.key] === undefined), ...stale]
}

function files(directory: string, keep: (name: string) => boolean): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter(keep)
    .sort()
    .map((name) => path.join(directory, name))
}

function sources(directory: string): string[] {
  return files(directory, (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
}

/** Stand-ins for the context domains the fake does not cover, so every plugin's setup runs. */
function complete(context: Record<string, unknown>): void {
  const registration = { dispose: async () => {} }
  context.rpc ??= { register: async () => ({ ...registration, events: { emit: async () => {} } }) }
  context.worktree ??= { transform: async () => registration }
  context.model ??= {}
  const model = context.model as Record<string, unknown>
  model.list ??= async () => ({ data: [] })
  model.default ??= async () => ({ data: undefined })
  model.transform ??= async (callback: (editor: unknown) => void) => {
    callback({ provider: { list: () => [] } })
    return registration
  }
}

async function pluginTools(root: string, plugin: string, directory: string): Promise<ToolInfo[]> {
  const entry = path.join(root, plugin, "opencode", "src", "index.ts")
  if (!existsSync(entry)) return []
  const module = (await import(entry)) as { default?: { setup?: (context: unknown) => Promise<unknown> } }
  if (typeof module.default?.setup !== "function") return []
  const fake = createFakeContext({ directory })
  // SAFETY: the fake context is a plain object; complete() only adds the missing domains to it.
  complete(fake.context as unknown as Record<string, unknown>)
  const cleanup = await module.default.setup(fake.context)
  // SAFETY: every registered tool carries name, description, input and options, the fields ToolInfo reads.
  const tools = [...fake.tools.values()] as unknown as ToolInfo[]
  if (typeof cleanup === "function") await (cleanup as () => Promise<void>)()
  return tools
}

export async function checkPlugins(root: string): Promise<Finding[]> {
  const findings: Finding[] = []
  const scratch = mkdtempSync(path.join(tmpdir(), "check-descriptions-"))
  try {
    for (const plugin of readdirSync(root).sort()) {
      if (!existsSync(path.join(root, plugin, "package.json"))) continue
      const direct = sources(path.join(root, plugin, "opencode", "src")).some((file) => DIRECT_COMMENT.test(readFileSync(file, "utf8")))
      for (const tool of await pluginTools(root, plugin, scratch)) findings.push(...checkTool(plugin, tool, direct))
      for (const skill of files(path.join(root, plugin, "common", "skills"), () => true)) {
        const file = openCodeForms(path.join(skill, "SKILL.md")).find((candidate) => existsSync(candidate))
        if (file !== undefined) findings.push(...checkSkill(file, readFileSync(file, "utf8")))
      }
      for (const file of files(path.join(root, plugin, "common", "agents"), (name) => name.endsWith(".md") && !isTranslatedAgentFile(name)))
        findings.push(...checkAgent(file, readFileSync(file, "utf8")))
      for (const file of files(path.join(root, plugin, "opencode", "instructions"), (name) => name.endsWith(".md")))
        findings.push(...checkBlock(plugin, path.basename(file), readFileSync(file, "utf8")))
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return findings
}

if (import.meta.main) {
  const root = process.argv[2] ?? path.join(import.meta.dir, "..", "plugins")
  const findings = unexempted(await checkPlugins(root))
  for (const finding of findings) console.error(`${finding.where}: ${finding.reason}`)
  if (findings.length > 0) {
    console.error(`check-descriptions: ${findings.length} finding(s)`)
    process.exit(1)
  }
  console.log("check-descriptions: tools, skills, agents and context blocks are within their limits")
  process.exit(0)
}
