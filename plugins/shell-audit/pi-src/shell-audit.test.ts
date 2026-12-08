import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { auditLine, auditLogPath, createShellAuditExtension } from "./shell-audit.ts"

const dirs: string[] = []
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "shell-audit-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Handler = (event: Record<string, unknown>, ctx: { cwd: string }) => unknown
function fakePi() {
  const handlers: Record<string, Handler[]> = {}
  return {
    pi: {
      on: (name: string, handler: Handler) => {
        handlers[name] ??= []
        handlers[name].push(handler)
      },
    },
    fire: (name: string, event: Record<string, unknown>, ctx = { cwd: "/repo" }) => {
      for (const handler of handlers[name] ?? []) handler(event, ctx)
    },
  }
}

describe("auditLogPath", () => {
  test("uses KIROCREW_HOME when set", () => {
    expect(auditLogPath({ KIROCREW_HOME: "/crew", KIROCREW_SESSION_KEY: "k" }, "/home/u")).toBe("/crew/audit.log")
  })
  test("falls back to ~/.kiro/crew under Kiro Crew", () => {
    expect(auditLogPath({ KIROCREW_SESSION_KEY: "k" }, "/home/u")).toBe("/home/u/.kiro/crew/audit.log")
  })
  test("returns undefined outside Kiro Crew", () => {
    expect(auditLogPath({}, "/home/u")).toBeUndefined()
  })
})

describe("auditLine", () => {
  test("writes the Crew hook format on one line, without the command", () => {
    const line = auditLine(new Date("2026-12-08T08:30:01.999Z"), "/repo", false)
    expect(line.endsWith("\n")).toBe(true)
    expect(line.slice(0, -1)).not.toMatch(/[\r\n]/)
    expect(line.startsWith("2026-12-08T08:30:01Z BASH: ")).toBe(true)
    const payload = JSON.parse(line.slice("2026-12-08T08:30:01Z BASH: ".length))
    expect(payload).toEqual({
      hook_event_name: "postToolUse",
      cwd: "/repo",
      tool_name: "execute_bash",
      is_error: false,
    })
  })
})

// Invariant: the log holds event metadata only. No byte of the command or the tool output ever reaches it.
const SECRET = "sk-INPUT-MARKER-7f3a9"
const OUTPUT = "OUTPUT-MARKER-c41d2"
const leakCases: { name: string; command: unknown }[] = [
  { name: "inline env secret", command: `API_TOKEN=${SECRET} curl https://x` },
  { name: "secret in a header", command: `curl -H 'Authorization: Bearer ${SECRET}' https://x` },
  { name: "multi-line heredoc", command: `cat <<EOF\n${SECRET}\nEOF` },
  { name: "CRLF-split secret", command: `echo sk-INPUT\r\n-MARKER-7f3a9 ${SECRET}` },
  { name: "non-string command", command: { toString: () => SECRET } },
]

describe("no command or output in the log", () => {
  for (const { name, command } of leakCases) {
    test(name, () => {
      const home = tempHome()
      const { pi, fire } = fakePi()
      createShellAuditExtension({ env: { KIROCREW_HOME: home, KIROCREW_SESSION_KEY: "k" } })(pi as never)
      fire("tool_result", {
        toolName: "bash",
        input: { command },
        content: [{ type: "text", text: OUTPUT }],
        details: { output: OUTPUT },
        isError: false,
      })
      const log = readFileSync(join(home, "audit.log"), "utf8")
      expect(log.trimEnd().split("\n")).toHaveLength(1)
      expect(log).not.toContain("MARKER")
      expect(log).not.toContain("command")
      expect(log).toContain('"tool_name":"execute_bash"')
    })
  }
})

describe("extension", () => {
  test("appends one line per bash call to a 0600 audit.log", () => {
    const home = tempHome()
    const { pi, fire } = fakePi()
    createShellAuditExtension({ env: { KIROCREW_HOME: home, KIROCREW_SESSION_KEY: "k" }, now: () => new Date("2026-12-08T08:30:00Z") })(pi as never)
    fire("tool_result", { toolName: "bash", input: { command: "uniq-cmd-q9" }, isError: false })
    fire("tool_result", { toolName: "bash", input: { command: "false" }, isError: true })
    const file = join(home, "audit.log")
    const lines = readFileSync(file, "utf8").trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('"is_error":false')
    expect(lines[0]).not.toContain("uniq-cmd-q9")
    expect(lines[1]).toContain('"is_error":true')
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test("ignores other tools", () => {
    const home = tempHome()
    const { pi, fire } = fakePi()
    createShellAuditExtension({ env: { KIROCREW_HOME: home, KIROCREW_SESSION_KEY: "k" } })(pi as never)
    fire("tool_result", { toolName: "read", input: { path: "x" }, isError: false })
    expect(() => statSync(join(home, "audit.log"))).toThrow()
  })

  test("registers nothing outside Kiro Crew", () => {
    const { pi, fire } = fakePi()
    let registered = 0
    const counting = { on: (...args: Parameters<typeof pi.on>) => { registered++; pi.on(...args) } }
    createShellAuditExtension({ env: {} })(counting as never)
    fire("tool_result", { toolName: "bash", input: { command: "ls" }, isError: false })
    expect(registered).toBe(0)
  })

  test("a write failure does not throw into the tool call", () => {
    const { pi, fire } = fakePi()
    createShellAuditExtension({ env: { KIROCREW_HOME: "/nonexistent/dir/for/test", KIROCREW_SESSION_KEY: "k" } })(pi as never)
    expect(() => fire("tool_result", { toolName: "bash", input: { command: "ls" }, isError: false })).not.toThrow()
  })
})
