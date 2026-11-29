/**
 * `beads_formulas`: copy the beads plugin's formulas into a Beads workspace's `.beads/formulas/`,
 * where `bd mol pour` and `bd mol bond` find them. OpenCode and pi register the same handler.
 */

import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { type FormulaInstallResult, installFormulas as installShipped } from "@srobroek/opencode-lib/formulas"

export const FORMULAS_TOOL = "beads_formulas"

export const FORMULAS_DESCRIPTION =
  "Install the beads-feature formula (epic -> feature -> tasks) into a Beads workspace's .beads/formulas/.\n" +
  "Identical copies stay; divergent ones are refused unless force=true; symlinked paths are always refused. " +
  "The workspace defaults to the session's pinned Beads store."

export const FORMULAS_INPUT = {
  type: "object",
  properties: {
    workspace: {
      type: "string",
      description: "Beads workspace root (contains .beads/); default the session's pinned store, else the session directory",
    },
    force: { type: "boolean", description: "Overwrite beads formulas that differ from the shipped ones" },
  },
  additionalProperties: false,
} as const

export const FORMULAS = ["beads-feature"] as const

/** The shipped `formulas/` directory: `opencode/src/`, `opencode/dist/` and `pi/extensions/` all sit one level below it. */
export const FORMULAS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "formulas")

const USAGE = [
  "Bond a feature under its epic: bd mol bond beads-feature <epic> --type parallel --pour --ref <slug> --var title=<title>",
  "Then title its root: bd update <root> --title <title>. Pass --var tdd=no to drop the tests step.",
]

/**
 * The workspace to install into: an explicit one against the session directory, else the
 * directory holding the pinned store's `.beads`, else the session directory.
 */
export function formulaWorkspace(explicit: string | undefined, cwd: string, store: string | undefined): string {
  if (explicit !== undefined) return resolve(cwd, explicit)
  if (store?.replace(/\/+$/, "").endsWith("/.beads")) return dirname(resolve(cwd, store))
  return cwd
}

/** Copy the beads formulas into `<workspace>/.beads/formulas/`; see the shared installer for the refusals. */
export function installFormulas(workspace: string, cwd: string, force = false): FormulaInstallResult {
  const result = installShipped({ workspace, cwd, force, names: FORMULAS, sourceDir: FORMULAS_DIR })
  return result.ok ? { ...result, text: [result.text, ...USAGE].join("\n") } : result
}

export type FormulasOutcome = { content: string; metadata: { ok: boolean; copied?: string[]; unchanged?: string[] } }

/** A host's permission check for the resolved workspace; it throws to refuse. */
export type AuthorizeFormulas = (workspace: string, force: boolean) => Promise<void>

/** `beads_formulas` for any host: check the input, resolve the workspace, ask the host, install. */
export async function runFormulas(
  input: unknown,
  cwd: string,
  store: string | undefined,
  authorize?: AuthorizeFormulas,
): Promise<FormulasOutcome> {
  const { workspace, force } = (input ?? {}) as { workspace?: unknown; force?: unknown }
  if (workspace !== undefined && (typeof workspace !== "string" || workspace === ""))
    return { content: `${FORMULAS_TOOL}: workspace must be a non-empty string`, metadata: { ok: false } }
  if (force !== undefined && typeof force !== "boolean")
    return { content: `${FORMULAS_TOOL}: force must be a boolean`, metadata: { ok: false } }
  const target = formulaWorkspace(workspace, cwd, store)
  await authorize?.(target, force === true)
  const result = installFormulas(target, cwd, force === true)
  return {
    content: result.ok ? result.text : `${FORMULAS_TOOL}: ${result.text}`,
    metadata: { ok: result.ok, copied: result.copied, unchanged: result.unchanged },
  }
}
