/**
 * pi-shell-audit: the pi port of Kiro Crew's default shell audit hook.
 *
 * Under kiro-cli, Crew copies a `postToolUse` hook for `execute_bash` into every agent spec. It appends one line per
 * shell call to `${KIROCREW_HOME:-$HOME/.kiro/crew}/audit.log`: `<UTC second> BASH: <hook payload JSON>`, with CR
 * and LF stripped, in a file created 0600. pi does not run spec hooks, so the log went silent when Crew moved to pi.
 * This extension writes the same line from pi's `tool_result` event for the `bash` tool.
 *
 * It does nothing outside Kiro Crew: a plain pi session has no `KIROCREW_SESSION_KEY` and never touches `~/.kiro`.
 * A failed write is swallowed, as the shell hook's was: an audit line must never fail the tool call.
 */

import { closeSync, constants, openSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

type Env = Record<string, string | undefined>

/** Where the log goes, or undefined when this pi process does not run under Kiro Crew. */
export function auditLogPath(env: Env, home: string): string | undefined {
  if (!env.KIROCREW_SESSION_KEY && !env.KIROCREW_HOME) return undefined
  return join(env.KIROCREW_HOME || join(home, ".kiro", "crew"), "audit.log")
}

/** One log line in the Crew hook format. The payload mirrors kiro-cli's postToolUse stdin, minus the tool output. */
export function auditLine(now: Date, cwd: string, command: string, isError: boolean): string {
  const stamp = `${now.toISOString().slice(0, 19)}Z`
  const payload = JSON.stringify({
    hook_event_name: "postToolUse",
    cwd,
    tool_name: "execute_bash",
    tool_input: { command },
    is_error: isError,
  })
  return `${stamp} BASH: ${payload.replace(/[\r\n]/g, "")}\n`
}

function append(path: string, line: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o600)
  try {
    writeSync(fd, line)
  } finally {
    closeSync(fd)
  }
}

export function createShellAuditExtension(options: { env?: Env; home?: string; now?: () => Date } = {}) {
  return (pi: ExtensionAPI): void => {
    const path = auditLogPath(options.env ?? process.env, options.home ?? homedir())
    if (!path) return
    const now = options.now ?? (() => new Date())
    pi.on("tool_result", (event, ctx) => {
      if (event.toolName !== "bash") return
      const command = (event.input as { command?: unknown } | undefined)?.command
      try {
        append(path, auditLine(now(), ctx.cwd, typeof command === "string" ? command : "", event.isError === true))
      } catch {
        // shortcut: a failed audit write is dropped silently, as the shell hook's was; add a warning if it matters.
      }
    })
  }
}

export default createShellAuditExtension()
