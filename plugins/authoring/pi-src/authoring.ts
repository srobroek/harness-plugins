// The pi extension of the authoring plugin: the `authoring_lint` tool, and auto-lint, which appends
// the lint errors of an agentic file to the result of the `write` or `edit` that changed it. The
// decisions live in `./lint.ts`. Only types and `getAgentDir` come from the host package.

import { join } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { PI_SETTINGS_FILE } from "@srobroek/opencode-lib/pi-settings"
import { Type } from "typebox"
import { authoringSettings, autoLintFiles, autoLintText, lintFiles, runLint } from "./lint.ts"

const lintParameters = Type.Object(
  {
    paths: Type.Array(Type.String({ description: "A file, or a directory to search for agentic files" }), {
      minItems: 1,
      description: "Files or directories; relative paths resolve against the session directory",
    }),
  },
  { additionalProperties: false },
)

/** The extension factory, reading the plugin's settings from the file `settingsPath` returns. */
export function createAuthoringExtension(settingsPath: () => string): (pi: ExtensionAPI) => void {
  return (pi) => {
    let warned = false

    pi.registerTool({
      name: "authoring_lint",
      label: "Authoring Lint",
      description:
        "Lint skills, agents, rules and AGENTS.md or CLAUDE.md files under the given paths; errors fail.\nWarnings (emphasis, hedges, model names) are listed without failing the call.",
      parameters: lintParameters,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const report = runLint(params.paths, ctx.cwd)
        return {
          content: [{ type: "text", text: report.text }],
          details: { files: report.files, errors: report.errors, warnings: report.warnings },
          isError: report.failed,
        }
      },
    })

    pi.on("tool_result", (event, ctx) => {
      // A lint report is worth less than the result it rides on, so a failure here leaves the result as it was.
      try {
        const files = autoLintFiles(event.toolName, event.input, event.isError, ctx.cwd)
        if (files.length === 0) return undefined
        const settings = authoringSettings(settingsPath())
        if (settings.warning !== undefined && !warned && ctx.hasUI) {
          warned = true
          ctx.ui.notify(settings.warning, "warning")
        }
        if (!settings.autoLint) return undefined
        const text = autoLintText(lintFiles(files).findings, ctx.cwd)
        return text === undefined ? undefined : { content: [...event.content, { type: "text", text }] }
      } catch {
        return undefined
      }
    })
  }
}

export default createAuthoringExtension(() => join(getAgentDir(), PI_SETTINGS_FILE))
