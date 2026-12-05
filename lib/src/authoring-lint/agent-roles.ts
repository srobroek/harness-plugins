/**
 * The agent frontmatter contract: a model-roles tier in the `x-opencode-model-role` request
 * header, no pinned model unless the caller allows one as a fallback, and a positive integer
 * `steps` limit.
 */

import { isModelRole, MODEL_ROLE_HEADER, MODEL_TIERS } from "../model-roles.ts"
import { type Finding, frontmatterData } from "./markdown.ts"

export type AgentRolesResult = {
  /** The model role the agent declares, when it is a known one. */
  role?: string
  findings: Finding[]
}

/** Plugins whose agent `model` is a fallback, applied only when model-roles is absent. */
export const FALLBACK_MODEL_PLUGINS: readonly string[] = ["delivery"]

/** The plugin an agent source or shipped agent belongs to: the path segment after the last `plugins`, or `undefined`. */
export function agentPlugin(file: string): string | undefined {
  const segments = file.split(/[\\/]/)
  const at = segments.lastIndexOf("plugins")
  return at >= 0 && at < segments.length - 2 ? segments[at + 1] : undefined
}

/** The role an agent file declares, and its findings. `allowModel` accepts a `model` the plugin treats as a fallback. */
export function lintAgentRoles(file: string, text: string, allowModel: boolean): AgentRolesResult {
  const finding = (rule: string, message: string): Finding => ({ file, line: 1, rule, severity: "error", message })
  let data: Record<string, unknown> | undefined
  try {
    data = frontmatterData(text)
  } catch (error) {
    return { findings: [finding("agent-frontmatter", `frontmatter does not parse: ${(error as Error).message}`)] }
  }
  if (data === undefined) return { findings: [finding("agent-frontmatter", "no frontmatter")] }
  const findings: Finding[] = []
  const headers = (data.request as { headers?: Record<string, unknown> } | undefined)?.headers
  const role = headers?.[MODEL_ROLE_HEADER]
  if (role === undefined) findings.push(finding("agent-model-tier", `no request.headers.${MODEL_ROLE_HEADER}`))
  else if (!isModelRole(role))
    findings.push(finding("agent-model-tier", `unknown model tier ${JSON.stringify(role)}; use one of ${MODEL_TIERS.join(", ")}`))
  if (data.model !== undefined && !allowModel)
    findings.push(finding("agent-model-pin", "pins a model; declare a tier and let the agent inherit without model-roles"))
  if (typeof data.steps !== "number" || !Number.isInteger(data.steps) || data.steps <= 0)
    findings.push(finding("agent-steps", "steps must be a positive integer"))
  return { ...(isModelRole(role) ? { role } : {}), findings }
}
