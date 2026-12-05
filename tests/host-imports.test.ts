import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readBuild } from "../scripts/build.ts"

// OpenCode 2.2 serves `@opencode/plugin/effect` without `Tool`; a value import of it makes the whole bundle fail to load.
const plugins = join(import.meta.dir, "..", "plugins")
const HOST_EFFECT_MODULE = "@opencode/plugin/effect"

/**
 * The names `source` imports from `module` in static import declarations (the imported name, not an alias).
 * Bun's parser prints every declaration the same way, so the quote style and line breaks of the input do not matter.
 */
export function namesImportedFrom(source: string, module: string): string[] {
  const printed = new Bun.Transpiler({ loader: "js" }).transformSync(source)
  const names: string[] = []
  for (const declaration of printed.matchAll(/^import\s+([^;]*?)\s+from\s+"([^"]+)";?$/gms)) {
    if (declaration[2] !== module) continue
    const braces = /\{([^}]*)\}/.exec(declaration[1] ?? "")?.[1] ?? ""
    for (const item of braces.split(",")) {
      const name = item.trim().split(/\s+as\s+/)[0]
      if (name) names.push(name)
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
