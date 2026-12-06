/**
 * Deterministic lint for agentic assets: skills, pitfalls files, agents, rules and AGENTS.md or
 * CLAUDE.md. `lintAgenticFile` chooses the rules from the file's path. This module also exports
 * each rule on its own. Repository-wide checks (inventories, roles fragments, exemptions) stay
 * with the caller.
 */

import path from "node:path"
import { agentPlugin, FALLBACK_MODEL_PLUGINS, lintAgentRoles } from "./authoring-lint/agent-roles.ts"
import { lintAgentDescription, lintSkillDescription } from "./authoring-lint/descriptions.ts"
import { type Finding, frontmatterData, HARNESS_VARIANT, OPENCODE_VARIANT, openCodeForms } from "./authoring-lint/markdown.ts"
import { lintPitfalls, lintPitfallsPointer, PITFALLS_POINTER } from "./authoring-lint/pitfalls.ts"
import { lintEmphasis, lintHedge, lintModelName } from "./authoring-lint/prose.ts"
import { lintOmpSyntax, lintRelativeLinks, lintSkillFrontmatter } from "./authoring-lint/steering.ts"

export * from "./authoring-lint/agent-roles.ts"
export * from "./authoring-lint/descriptions.ts"
export * from "./authoring-lint/markdown.ts"
export * from "./authoring-lint/pitfalls.ts"
export * from "./authoring-lint/prose.ts"
export * from "./authoring-lint/steering.ts"

export type LintIo = {
  /** Whether a file exists at `target`, a path joined to the linted file's directory. */
  exists: (target: string) => boolean
}

export type AgenticFileKind = "skill" | "pitfalls" | "reference" | "agent" | "agent-body" | "rule" | "steering"

/**
 * The contract `lintAgenticFile` applies. `harness-plugins` adds the rules of this repository's
 * authored sources: the agent model-roles tier, model pin and `steps` limit, and no Oh My Pi syntax
 * outside an OMP or pi variant. `generic` keeps only the checks that hold for any skill or agent:
 * frontmatter, description length, relative links and the prose warnings.
 */
export type AuthoringProfile = "harness-plugins" | "generic"

/** A translated agent (`*.claude.md`, `*.omp.md`, `*.pi.md`): no model-roles header or OpenCode description contract. */
const TRANSLATED_AGENT = /\.(claude|omp|pi)\.md$/

/**
 * The kind of agentic file at `file`, from its path alone, or `undefined` for any other file. A
 * `shared/agents/*.md` file is an `agent-body`: the agents that include it supply its frontmatter.
 */
export function agenticFileKind(file: string): AgenticFileKind | undefined {
  const segments = file.split(/[\\/]/)
  const name = segments.at(-1) ?? ""
  const directory = segments.at(-2)
  if (openCodeForms("SKILL.md").includes(name)) return "skill"
  if (directory === "references" && openCodeForms("pitfalls.md").includes(name)) return "pitfalls"
  if (!name.endsWith(".md")) return undefined
  if (directory === "references" && segments.at(-4) === "skills") return "reference"
  if (directory === "agents" && segments.at(-3) === "shared") return "agent-body"
  if (directory === "agents" || directory === "agents.src") return "agent"
  if (directory === "rules") return "rule"
  if (name === "AGENTS.md" || name === "CLAUDE.md") return "steering"
  return undefined
}

/** The kinds that ship as skill or agent text and so must carry no Oh My Pi syntax outside an OMP or pi variant. */
const OMP_CHECKED_KINDS: readonly AgenticFileKind[] = ["skill", "pitfalls", "reference", "agent", "agent-body"]

/** An `agent-frontmatter` error when `text` has no frontmatter; a parse failure is left to `lintAgentDescription`. */
function lintAgentFrontmatterPresent(file: string, text: string): Finding[] {
  try {
    if (frontmatterData(text) !== undefined) return []
  } catch {
    return []
  }
  return [{ file, line: 1, rule: "agent-frontmatter", severity: "error", message: "no frontmatter" }]
}

/**
 * The frontmatter findings of an OpenCode-form agent. The `harness-plugins` profile adds the
 * model-roles contract; `generic` checks only that the frontmatter exists and parses.
 */
function lintAgent(file: string, text: string, profile: AuthoringProfile): Finding[] {
  const roles =
    profile === "harness-plugins"
      ? lintAgentRoles(file, text, FALLBACK_MODEL_PLUGINS.includes(agentPlugin(file) ?? "")).findings
      : lintAgentFrontmatterPresent(file, text)
  const parses = !roles.some((finding) => finding.rule === "agent-frontmatter")
  return [...(parses ? lintAgentDescription(file, text) : []), ...roles]
}

/**
 * Every finding for one agentic file, chosen by `agenticFileKind` and `profile`. Returns `[]` for any other file.
 * Errors come from the repository's content checks. Warnings come from the prose rules (emphasis, hedge, model-name).
 * An agent body skips the relative-link check: its links resolve from each agent that includes it.
 */
export function lintAgenticFile(file: string, text: string, io: LintIo, profile: AuthoringProfile = "harness-plugins"): Finding[] {
  const kind = agenticFileKind(file)
  if (kind === undefined) return []
  const findings: Finding[] = []
  if (kind === "skill") {
    findings.push(...lintSkillFrontmatter(file, text), ...lintSkillDescription(file, text))
    const pitfalls = path.join(path.dirname(file), PITFALLS_POINTER)
    if (openCodeForms(pitfalls).some((candidate) => io.exists(candidate))) findings.push(...lintPitfallsPointer(file, text))
  }
  if (kind === "pitfalls") findings.push(...lintPitfalls(file, text))
  if (kind === "agent" && !TRANSLATED_AGENT.test(file)) findings.push(...lintAgent(file, text, profile))
  if (profile === "harness-plugins" && OMP_CHECKED_KINDS.includes(kind) && !HARNESS_VARIANT.test(file)) findings.push(...lintOmpSyntax(file, text))
  const opencode = OPENCODE_VARIANT.test(file)
  if (kind !== "agent-body")
    findings.push(...lintRelativeLinks(file, text, (target) => io.exists(target) || (opencode && io.exists(openCodeForms(target)[1]))))
  findings.push(...lintEmphasis(file, text), ...lintHedge(file, text), ...lintModelName(file, text))
  return findings
}
