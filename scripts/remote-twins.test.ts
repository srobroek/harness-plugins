import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { REMOTE_TWINS } from "../lib/src/remote-twins.ts"
// pi-subagents' own frontmatter reader; the package does not export it, so it is read by path.
import { parseFrontmatter } from "../node_modules/pi-subagents/src/agents/frontmatter.js"
import { remoteTwinOutputs, staleTwins, twinComment, twinText } from "./remote-twins.ts"

const PLUGINS = path.join(import.meta.dir, "..", "plugins")

describe("twinText", () => {
  test("renames the agent, rewrites the description and drops a block-list subagentOnlyExtensions", () => {
    const source = '---\nname: coder\ndescription: "Does code."\nsubagentOnlyExtensions:\n  - npm:pi-lens\n  - npm:pi-web-access\nskills: a\n---\nBody\n'
    expect(twinText(source, "coder")).toBe(
      `---\n${twinComment("coder.pi.md")}\nname: coder-remote\ndescription: "coder for a launch with machine set; the machine supplies its extensions. Does code."\nskills: a\n---\nBody\n`,
    )
  })

  test("drops a block list with blank and comment lines inside it, so the next key keeps its own items", () => {
    const source = "---\nname: c\nsubagentOnlyExtensions:\n  - npm:a\n\n# note\n  - npm:b\nskills:\n  - s\n---\nB\n"
    const twin = twinText(source, "c")
    const data = Bun.YAML.parse(twin.split("---\n")[1] as string) as Record<string, unknown>
    expect(data).toEqual({ name: "c-remote", skills: ["s"] })
  })

  test("reads CRLF and every description scalar form; the result parses as YAML with the new name and description", () => {
    for (const description of ['"Say \\"hi\\"."', "'It''s here.'", "Plain text, here."]) {
      const twin = twinText(`---\r\nname: c\r\ndescription: ${description}\r\n---\r\nBody\r\n`, "c")
      const data = Bun.YAML.parse(twin.split("---\n")[1] as string) as Record<string, string>
      expect(data.name).toBe("c-remote")
      expect(data.description).toBe(`c for a launch with machine set; the machine supplies its extensions. ${(Bun.YAML.parse(`d: ${description}`) as { d: string }).d}`)
      expect(twin.endsWith("---\nBody\n")).toBe(true)
    }
  })

  test("pi-subagents reads the new name and description; a block or colon description it reads is kept", () => {
    const prefix = "c for a launch with machine set; the machine supplies its extensions. "
    const read = (source: string) => parseFrontmatter(twinText(source, "c")).frontmatter
    expect(read('---\nname: c\ndescription: "Quoted."\n---\nB\n')).toMatchObject({ name: "c-remote", description: `${prefix}Quoted.` })
    const block = "---\nname: c\ndescription: >-\n  Folded\n  text.\nskills: a\n---\nB\n"
    expect(read(block).description).toBe(parseFrontmatter(block).frontmatter.description)
    expect(read(block).name).toBe("c-remote")
    const colon = "---\nname: c\ndescription: Review modes: fast or deep\n---\nB\n"
    expect(read(colon).description).toBe(parseFrontmatter(colon).frontmatter.description)
  })

  test("drops a one-line subagentOnlyExtensions and refuses a file without the agent's name", () => {
    expect(twinText("---\nname: m\nsubagentOnlyExtensions: npm:pi-lens\n---\nB\n", "m")).not.toContain("subagentOnlyExtensions")
    expect(() => twinText("---\nname: other\n---\nB\n", "m")).toThrow("does not set name: m")
    expect(() => twinText("no frontmatter", "m")).toThrow("no frontmatter")
  })
})

describe("the shipped twins", () => {
  test.each(REMOTE_TWINS.map((twin) => [twin.plugin, twin.agent]))("%s/%s keeps its source's body and loads no extensions itself", (plugin, agent) => {
    const [output] = remoteTwinOutputs(path.join(PLUGINS, plugin))
    const source = readFileSync(path.join(PLUGINS, plugin, "common", "agents", `${agent}.pi.md`), "utf8")
    expect(output?.contents.split("\n---\n").slice(1).join("\n---\n")).toBe(source.split("\n---\n").slice(1).join("\n---\n"))
    expect(output?.contents).not.toContain("subagentOnlyExtensions")
    expect(readFileSync(output?.file as string, "utf8")).toBe(output?.contents as string)
  })
})

test("staleTwins finds a generated twin no entry produces, and leaves a hand-written file alone", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "twins-"))
  try {
    const agents = path.join(dir, "common", "agents")
    mkdirSync(agents, { recursive: true })
    writeFileSync(path.join(agents, "gone-remote.pi.md"), `---\n${twinComment("gone.pi.md")}\nname: gone-remote\n---\n`)
    writeFileSync(path.join(agents, "own-remote.pi.md"), "---\nname: own-remote\n---\n")
    expect(staleTwins(dir, [])).toEqual([path.join(agents, "gone-remote.pi.md")])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
