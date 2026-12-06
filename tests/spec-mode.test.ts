import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readOfferedMode } from "@srobroek/opencode-lib/pi-mode-registry"
import { addMode, BUILTIN_MODES, decideToolCall, type ModeSpec, nextModeChoice } from "../plugins/modes/pi-src/policy.ts"
import { specMode } from "../plugins/speckit-beads/pi-src/spec-mode.ts"

/** speckit-beads offers `spec` and the modes extension enforces it; this pins the pair end to end. */
const root = realpathSync(mkdtempSync(join(tmpdir(), "spec-mode-")))
const cwd = join(root, "repo")
const home = join(root, "home")
mkdirSync(join(cwd, "specs", "001-x"), { recursive: true })
mkdirSync(home, { recursive: true })
afterAll(() => rmSync(root, { recursive: true, force: true }))

const offered = readOfferedMode(specMode(() => "Drive one SpecKit feature."))
const modes = offered === undefined ? undefined : addMode(BUILTIN_MODES, offered)
const spec = modes?.get("spec") as ModeSpec
const effect = (tool: string, input: unknown) => decideToolCall(spec, tool, input, { cwd, home }).effect

describe("the spec mode under the modes guard", () => {
  test("joins the cycle after the built-in modes", () => {
    expect(nextModeChoice("concept", modes)).toBe("spec")
    expect(nextModeChoice("spec", modes)).toBe("off")
  })

  test("edits spec artifacts freely and asks for anything else", () => {
    expect(effect("write", { path: "specs/001-x/spec.md", content: "" })).toBe("allow")
    expect(effect("edit", { path: ".specify/memory/constitution.md" })).toBe("allow")
    expect(effect("edit", { path: "src/app.ts" })).toBe("ask")
    expect(effect("write", { path: join(home, "notes.md"), content: "" })).toBe("ask")
  })

  test("runs its shell allowlist, asks for other commands, and refuses push, deletes and discarding switches", () => {
    expect(effect("bash", { command: "bd ready --json" })).toBe("allow")
    expect(effect("bash", { command: "git status --short" })).toBe("allow")
    expect(effect("bash", { command: "git switch 001-x" })).toBe("allow")
    expect(effect("bash", { command: "npm test" })).toBe("ask")
    expect(effect("bash", { command: "git push origin 001-x" })).toBe("deny")
    expect(effect("bash", { command: "git branch -D old" })).toBe("deny")
    expect(effect("bash", { command: "git switch --discard-changes main" })).toBe("deny")
    expect(effect("bash", { command: "rm -rf specs" })).toBe("deny")
  })

  test("launches only its helpers and keeps its tool list", () => {
    expect(effect("subagent", { agent: "speckit-verify", task: "t" })).toBe("allow")
    expect(effect("subagent", { agent: "coder", task: "t" })).toBe("deny")
    expect(effect("speckit_start", {})).toBe("allow")
    expect(effect("ast_grep_replace", {})).toBe("deny")
    expect(effect("ctx_execute", {})).toBe("deny")
  })
})
