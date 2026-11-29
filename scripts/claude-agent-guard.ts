// PreToolUse hook that carries an OpenCode agent's resource-restricted `ask` rules into Claude Code.
//
// A plugin subagent's own `hooks:` are ignored by Claude Code, so scripts/build.ts
// ships this file with each plugin that exports a guarded agent, transpiled to JavaScript and
// with no imports beyond node:* and an unconditional entry point, next to `agent-guards.json` (agent id -> guards from
// scripts/claude-agents.ts). It runs for every matched tool call and answers only for a call
// made by a guarded subagent. It fails closed: input or config it cannot read gets a `deny`.

import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

type GuardRule = { resource: string; effect: "allow" | "ask" }
type GuardEntry = { tools: string[]; rules: GuardRule[] }
type Input = { agent_type?: string; tool_name?: string; tool_input?: Record<string, unknown> }
type Output = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "ask" | "deny"; permissionDecisionReason: string } }

/** The tool input field that names what a rule's resource pattern matches. */
const RESOURCE_FIELD: Record<string, string> = {
  Read: "file_path",
  Edit: "file_path",
  Write: "file_path",
  NotebookEdit: "notebook_path",
  Grep: "path",
  Glob: "path",
  Bash: "command",
  WebFetch: "url",
  WebSearch: "query",
  Skill: "skill",
  Agent: "subagent_type",
}

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`, "s")

const ask = (reason: string): Output => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason },
})

/** The answer when the guard itself fails: it cannot tell what the call touches, so the call is refused. */
const deny = (reason: string): Output => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
})

/** The answer for one tool call, or `undefined` to leave it to Claude Code. */
export function guardDecision(input: Input, config: Record<string, GuardEntry[]>): Output | undefined {
  const agent = input.agent_type
  if (!agent || !input.tool_name) return undefined
  const id = Object.keys(config).find((key) => agent === key || agent.endsWith(`:${key}`))
  if (id === undefined) return undefined
  const field = RESOURCE_FIELD[input.tool_name]
  const target = field === undefined ? undefined : input.tool_input?.[field]
  if (typeof target !== "string") return undefined
  for (const guard of config[id] ?? []) {
    if (!guard.tools.includes(input.tool_name)) continue
    const match = guard.rules.findLast((rule) => glob(rule.resource).test(target))
    if (match?.effect === "ask") return ask(`${id} must ask before ${input.tool_name} on ${target} (matches ${match.resource})`)
  }
  return undefined
}

function main(): void {
  // The hook is killed at its own timeout and Claude Code then proceeds with normal permissions, so the guard
  // answers with a deny before that: a stalled stdin read must not let the call through.
  const deadline = Number(process.env.CLAUDE_AGENT_GUARD_DEADLINE_MS ?? 5000)
  let done = false
  const finish = (output: Output | undefined): void => {
    if (done) return
    done = true
    // `{}` leaves the call to Claude Code. Printing it every time lets the hook command tell a guard that answered
    // from one that died first.
    process.stdout.write(JSON.stringify(output ?? {}), () => process.exit(0))
  }
  setTimeout(() => finish(deny(`agent guard timed out after ${deadline} ms; denying`)), deadline)
  const chunks: Buffer[] = []
  process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk))
  process.stdin.on("error", (error) => finish(deny(`agent guard failed (${error.message}); denying`)))
  process.stdin.on("end", () => {
    try {
      const guards = process.env.CLAUDE_AGENT_GUARDS ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "agent-guards.json")
      finish(guardDecision(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Input, JSON.parse(readFileSync(guards, "utf8"))))
    } catch (error) {
      finish(deny(`agent guard failed (${error instanceof Error ? error.message : String(error)}); denying`))
    }
  })
}

// Bun runs this source directly. The generated hook script, which is only ever executed, has this
// line replaced by an unconditional `main()`: Node before 22.18 and 24.2 has no `import.meta.main`,
// and through a symlinked plugin directory `process.argv[1]` is not the module's resolved path.
if (import.meta.main) main()
