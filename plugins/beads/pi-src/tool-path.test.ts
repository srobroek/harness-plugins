import { describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import { pathToFileURL } from "node:url"
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent"
import { piToolPath } from "./tool-path.ts"

const CWD = "/work/repo"

/** The path pi's real `write` tool would write for `path`, recorded by its operations seam. */
async function hostWritePath(path: string, cwd = CWD): Promise<string | Error> {
  let seen: string | undefined
  const tool = createWriteToolDefinition(cwd, {
    operations: { mkdir: async () => {}, writeFile: async (file: string) => { seen = file } },
  })
  try {
    await tool.execute("t", { path, content: "x" }, undefined, undefined, undefined as never)
  } catch (error) {
    return error as Error
  }
  return seen ?? new Error("no write")
}

/** The path pi's real `edit` tool would open for `path`; the `access` seam records it and stops the edit. */
async function hostEditPath(path: string, cwd = CWD): Promise<string | Error> {
  let seen: string | undefined
  const tool = createEditToolDefinition(cwd, {
    operations: {
      access: async (file: string) => {
        seen = file
        throw Object.assign(new Error("stop"), { code: "ESTOP" })
      },
      readFile: async () => Buffer.from(""),
      writeFile: async () => {},
    },
  })
  try {
    await tool.execute("t", { path, edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, undefined as never)
  } catch (error) {
    if (seen === undefined) return error as Error
  }
  return seen ?? new Error("no access")
}

const ours = (path: string, cwd = CWD): string | Error => {
  try {
    return piToolPath(path, cwd)
  } catch (error) {
    return error as Error
  }
}

const settings = `${homedir()}/.pi/agent/settings.json`
const CASES = [
  "a.ts",
  "./src/../a.ts",
  "/abs/a.ts",
  "@src/a.ts",
  "@/abs/a.ts",
  "~",
  "~/x/settings.json",
  "@~/.pi/agent/settings.json",
  "~user/x",
  "~\\x",
  pathToFileURL(settings).href,
  `@${pathToFileURL(settings).href}`,
  "file:///tmp/a%20b/c.json",
  "file://localhost/tmp/x.json",
  "file://remote/tmp/x.json",
  "file:relative.json",
  "FILE:///tmp/upper.json",
  "file:///tmp/%2e%2e/x.json",
  "file:///tmp/a%2Fb",
  "\u00A0a.ts",
  "~/.pi/agent/settings\u2009.json",
  "~/.pi\u3000/agent/settings.json",
  "@\u202F~/x",
  "\u00A0@~/x",
  " ~/x",
  "src//a.ts/",
  "",
  ".",
  "/",
]

describe("piToolPath matches pi's edit and write tools", () => {
  test("the host seams record a real path", async () => {
    expect(await hostWritePath("a.ts")).toBe("/work/repo/a.ts")
    expect(await hostEditPath(pathToFileURL(settings).href)).toBe(settings)
    expect(await hostWritePath("~/.pi/agent/settings\u00A0.json")).toBe(`${homedir()}/.pi/agent/settings .json`)
  })
  for (const path of CASES) {
    test(JSON.stringify(path), async () => {
      const expected = await hostWritePath(path)
      const actual = ours(path)
      if (expected instanceof Error) expect(actual).toBeInstanceOf(Error)
      else expect(actual).toBe(expected)
      const edited = await hostEditPath(path)
      if (edited instanceof Error) expect(actual).toBeInstanceOf(Error)
      else expect(actual).toBe(edited)
    })
  }

  test("a relative path follows the session cwd, including a tilde or file URL cwd", async () => {
    for (const cwd of ["/w", "~/w", pathToFileURL("/tmp/w x").href]) {
      expect(ours("a.ts", cwd)).toBe((await hostWritePath("a.ts", cwd)) as string)
      expect(ours("a.ts", cwd)).toBe((await hostEditPath("a.ts", cwd)) as string)
    }
  })
})
