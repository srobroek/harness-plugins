import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "acorn"
import { readBuild } from "../scripts/build.ts"

// OpenCode 2.2 serves `@opencode/plugin/effect` without `Tool`; a value import of it makes the whole bundle fail to load.
const plugins = join(import.meta.dir, "..", "plugins")
const HOST_EFFECT_MODULE = "@opencode/plugin/effect"

/** The names `source` imports from `module` in its import declarations (the imported name, not an alias). */
export function namesImportedFrom(source: string, module: string): string[] {
  const program = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true })
  const names: string[] = []
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.source.value !== module) continue
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") continue
      names.push(specifier.imported.type === "Identifier" ? specifier.imported.name : String(specifier.imported.value))
    }
  }
  return names
}

/** `<plugin>/opencode/dist/<source name>.js` for every OpenCode entry a plugin's `agent-plugins.entries` declares. */
export function declaredOpenCodeBundles(): string[] {
  return readdirSync(plugins).flatMap((name) => {
    const build = readBuild(join(plugins, name))
    return Object.values(build?.entries ?? {}).map((source) => `${name}/opencode/dist/${source}.js`)
  })
}

test("names are read from either quote style, aliases, several lines and a default import", () => {
  const from = (source: string) => namesImportedFrom(source, HOST_EFFECT_MODULE)
  expect(from(`import { Tool } from "${HOST_EFFECT_MODULE}"`)).toEqual(["Tool"])
  expect(from(`import { Tool } from '${HOST_EFFECT_MODULE}'`)).toEqual(["Tool"])
  expect(from(`import {\n  Effect,\n  Tool as T,\n} from '${HOST_EFFECT_MODULE}'`)).toEqual(["Effect", "Tool"])
  expect(from(`import Plugin, { Tool } from '${HOST_EFFECT_MODULE}'`)).toEqual(["Tool"])
  expect(from(`import * as effect from '${HOST_EFFECT_MODULE}'`)).toEqual([])
  const help = `const help = \`Usage:\nimport Plugin, { Tool } from '${HOST_EFFECT_MODULE}'\nimport { Tool } from "${HOST_EFFECT_MODULE}"\n\``
  expect(from(help)).toEqual([])
  expect(from(`${help}\nimport { Effect } from "${HOST_EFFECT_MODULE}"`)).toEqual(["Effect"])
  expect(from(`import { Tool } from "elsewhere"\nconst note = 'import { Tool } from "${HOST_EFFECT_MODULE}"'`)).toEqual([])
})

test("every declared OpenCode entry has a bundle, including a tui entry", () => {
  const bundles = declaredOpenCodeBundles()
  expect(bundles).toContain("statusline/opencode/dist/tui.js")
  expect(bundles.filter((bundle) => !existsSync(join(plugins, bundle)))).toEqual([])
})

test("no opencode bundle value-imports Tool from the host effect module", () => {
  const offenders = declaredOpenCodeBundles().filter((bundle) => {
    const source = readFileSync(join(plugins, bundle), "utf8")
    return namesImportedFrom(source, HOST_EFFECT_MODULE).includes("Tool")
  })
  expect(offenders).toEqual([])
})
