import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

// Starting node and loading the bundle takes about 1 s; allow 30 s on a loaded machine.
setDefaultTimeout(30_000)

const BUNDLE = join(import.meta.dir, "..", "pi", "extensions", "authoring.js")

// pi runs extensions on Node, so the built bundle must lint without any Bun global. The script
// loads the bundle, registers it on a fake pi, and runs the `authoring_lint` tool it registered.
const RUNNER = `
import { pathToFileURL } from "node:url"
const extension = (await import(pathToFileURL(process.argv[2]).href)).default
const tools = []
extension({ registerTool: (tool) => tools.push(tool), on: () => {} })
const result = await tools[0].execute("id", { paths: process.argv.slice(4) }, undefined, undefined, { cwd: process.argv[3] })
console.log(JSON.stringify({ text: result.content[0].text, details: result.details, isError: result.isError }))
`

const nodeVersion = spawnSync("node", ["--version"], { encoding: "utf8" })
const nodeMissing = nodeVersion.error !== undefined || nodeVersion.status !== 0

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type NodeLint = { text: string; details: { errors: number; files: number }; isError: boolean }

function lintUnderNode(files: Record<string, string>, paths: string[]): NodeLint {
  const root = mkdtempSync(join(tmpdir(), "authoring-node-"))
  roots.push(root)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  const runner = join(root, "run.mjs")
  writeFileSync(runner, RUNNER)
  const run = spawnSync("node", [runner, BUNDLE, root, ...paths], { encoding: "utf8" })
  // Node warns that the bundle's package has no "type"; any other stderr or a non-zero exit is a failure.
  expect(run.stderr.replace(/\(node:\d+\) \[MODULE_TYPELESS_PACKAGE_JSON\][\s\S]*/, "")).toBe("")
  expect(run.status).toBe(0)
  return JSON.parse(run.stdout) as NodeLint
}

const SKILL = "---\nname: demo\ndescription: Use when demonstrating the lint.\n---\n\n# Demo\n\nRead the file, then report.\n"
const AGENT = "---\ndescription: Reviews a diff.\nmode: subagent\n---\n\nReview the diff and report findings.\n"

describe.skipIf(nodeMissing)("the built pi bundle under node", () => {
  test("lints a valid skill without errors", () => {
    const result = lintUnderNode({ "skills/demo/SKILL.md": SKILL }, ["skills"])
    expect(result.details).toMatchObject({ files: 1, errors: 0 })
    expect(result.isError).toBe(false)
  })

  test("lints a valid agent without errors", () => {
    const result = lintUnderNode({ "agents/reviewer.md": AGENT }, ["agents"])
    expect(result.details).toMatchObject({ files: 1, errors: 0 })
    expect(result.isError).toBe(false)
  })

  test("reports malformed frontmatter as a finding, not a runtime failure", () => {
    const result = lintUnderNode({ "skills/demo/SKILL.md": "---\nname: demo\ndescription: a: b\n---\n" }, ["skills"])
    expect(result.text).toContain("frontmatter is not valid YAML")
    expect(result.text).toContain("YAML Parse error: Nested mappings are not allowed in compact mappings")
    expect(result.text).not.toContain("Bun")
    expect(result.details.errors).toBeGreaterThan(0)
  })

  test("importing the bundle runs no command and exits 0", () => {
    const run = spawnSync("node", ["--input-type=module", "-e", "await import(process.argv[1])", pathToFileURL(BUNDLE).href], { cwd: tmpdir(), encoding: "utf8" })
    expect(run.stdout).toBe("")
    expect(run.stderr.replace(/\(node:\d+\) \[MODULE_TYPELESS_PACKAGE_JSON\][\s\S]*/, "")).toBe("")
    expect(run.status).toBe(0)
  })
})

// A skipped test that names the reason, so a missing node shows in the test output.
if (nodeMissing) test.skip("node is not on PATH, so the built pi bundle is not loaded under node", () => {})
