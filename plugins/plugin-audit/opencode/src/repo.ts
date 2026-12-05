/** Reads the repository into a RepoSnapshot. The only module that touches the file system. */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Json, PluginSnapshot, RepoSnapshot, SourceFile } from "./model.ts"

function readText(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, "utf8") : undefined
}

function readJson(file: string): Json {
  return JSON.parse(readFileSync(file, "utf8")) as Json
}

/** Files under `dir` (relative paths) whose names pass `keep`, read as text. */
function filesUnder(dir: string, keep: (relative: string) => boolean): SourceFile[] {
  if (!existsSync(dir)) return []
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((relative) => keep(relative))
    .sort()
    .map((relative) => ({ path: relative.split("\\").join("/"), text: readFileSync(join(dir, relative), "utf8") }))
}

/** Directories a harness-layout plugin keeps for harnesses other than OpenCode. */
const OTHER_HARNESS_DIRS = ["pi", "pi-src", "omp", "claude", "common", "agents.src"]

function layoutOf(dir: string): PluginSnapshot["layout"] | undefined {
  if (existsSync(join(dir, "opencode"))) return "harness"
  // A flat OpenCode plugin keeps its source in src/; that evidence wins over directories for other harnesses.
  if (existsSync(join(dir, "src"))) return "flat"
  // A directory that only serves other harnesses is not an OpenCode plugin.
  return OTHER_HARNESS_DIRS.some((entry) => existsSync(join(dir, entry))) ? undefined : "flat"
}

function loadPlugin(root: string, name: string): PluginSnapshot {
  const dir = join(root, "plugins", name)
  const layout = layoutOf(dir) ?? "flat"
  // The harness layout keeps the OpenCode bundle, with its skills and agents copies, in opencode/.
  const bundle = layout === "harness" ? join(dir, "opencode") : dir
  const shown = layout === "harness" ? `plugins/${name}/opencode` : `plugins/${name}`
  const isTest = (relative: string) => /\.test\.tsx?$/.test(relative)
  const src = filesUnder(join(bundle, "src"), (relative) => /\.tsx?$/.test(relative))
  const tests = src
    .map((file) => file.path.slice(file.path.lastIndexOf("/") + 1))
    .filter((name) => /\.test\.ts$/.test(name))
    .sort()
  return {
    name,
    layout,
    manifest: readJson(join(dir, "package.json")),
    src: src
      .filter((file) => !isTest(file.path))
      .map((file) => ({ path: `${shown}/src/${file.path}`, text: file.text })),
    skills: filesUnder(join(bundle, "skills"), (relative) => relative.endsWith(".md")).map((file) => ({
      path: `${shown}/skills/${file.path}`,
      text: file.text,
    })),
    agents: existsSync(join(bundle, "agents"))
      ? readdirSync(join(bundle, "agents"))
          .filter((entry) => entry.endsWith(".md"))
          .sort()
          .map((entry) => ({ path: `${shown}/agents/${entry}`, text: readFileSync(join(bundle, "agents", entry), "utf8") }))
      : [],
    hasSkillsDir: existsSync(join(bundle, "skills")),
    hasAgentsDir: existsSync(join(bundle, "agents")),
    hasReadme: existsSync(join(dir, "README.md")),
    hasChangelog: existsSync(join(dir, "CHANGELOG.md")),
    tests,
  }
}

/** The OpenCode plugin directories under plugins/: those with a package.json that are flat or ship an opencode/ bundle. Reads no manifest. */
export function discoverPlugins(root: string): string[] {
  const pluginsDir = join(root, "plugins")
  if (!existsSync(pluginsDir)) return []
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(pluginsDir, entry.name, "package.json")) &&
        layoutOf(join(pluginsDir, entry.name)) !== undefined,
    )
    .map((entry) => entry.name)
    .sort()
}

/**
 * Loads the root package.json and the plugins/<name>/ directories that have a package.json.
 * `only` limits which plugin manifests are read, so a malformed manifest elsewhere cannot abort a narrowed audit.
 */
export function loadRepo(root: string, only?: readonly string[]): RepoSnapshot {
  const names = discoverPlugins(root).filter((name) => only === undefined || only.includes(name))
  const biome = readText(join(root, "biome.json"))
  const releaseConfig = readText(join(root, "release-please-config.json"))
  const releaseManifest = readText(join(root, ".release-please-manifest.json"))
  const semanticRelease = releaseConfig === undefined && ["mjs", "js", "cjs"].some((ext) => existsSync(join(root, `release.config.${ext}`)))
  return {
    root: readJson(join(root, "package.json")),
    biome,
    plugins: names.map((name) => loadPlugin(root, name)),
    releaseConfig: releaseConfig === undefined ? undefined : (JSON.parse(releaseConfig) as Json),
    releaseManifest: releaseManifest === undefined ? undefined : (JSON.parse(releaseManifest) as Record<string, string>),
    ...(semanticRelease ? { releaseTool: "semantic-release" as const } : {}),
  }
}
