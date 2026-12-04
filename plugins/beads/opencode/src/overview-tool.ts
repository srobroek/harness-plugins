/** The OpenCode registration of `beads_overview` and `/beads-overview`: the session's directory, pin and actor, the shared handler. */

import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import {
  NO_CURRENT_EPIC,
  OVERVIEW_COMMAND,
  OVERVIEW_COMMAND_DESCRIPTION,
  OVERVIEW_DESCRIPTION,
  OVERVIEW_INPUT,
  OVERVIEW_TOOL,
  type OverviewExec,
  overviewCommandPrompt,
  readOverviewParams,
  runOverview,
} from "./overview.ts"

/** The invoking session's directory. Fails closed, so the tool never reads the plugin's own directory. */
async function sessionDirectory(ctx: Context, sessionID: string): Promise<string> {
  const session = await ctx.session.get({ sessionID }).catch((cause: unknown) => {
    throw new Error(`${OVERVIEW_TOOL}: cannot read session ${sessionID} to find its directory`, { cause })
  })
  const found = session.location?.directory
  if (typeof found !== "string" || found === "") throw new Error(`${OVERVIEW_TOOL}: session ${sessionID} has no directory`)
  return found
}

/** `envFor(cwd, context)` is the environment the session's shell calls get: its store pin and actor. */
export async function registerOverview(
  ctx: Context,
  envFor: (cwd: string, context: ToolContext) => Promise<NodeJS.ProcessEnv>,
  run?: OverviewExec,
) {
  const tool = await ctx.tool.transform((editor) => {
    editor.add({
      name: OVERVIEW_TOOL,
      description: OVERVIEW_DESCRIPTION,
      input: OVERVIEW_INPUT,
      execute: async (input, context: ToolContext) => {
        const params = readOverviewParams(input)
        if (typeof params === "string") return { content: `${OVERVIEW_TOOL}: ${params}`, metadata: { ok: false } }
        const cwd = await sessionDirectory(ctx, context.sessionID)
        const outcome = await runOverview(params, cwd, await envFor(cwd, context), context.signal, run)
        const answered = outcome.ok || outcome.exitCode === NO_CURRENT_EPIC
        return { content: outcome.text, metadata: { ok: answered, exitCode: outcome.exitCode } }
      },
    })
  })
  const command = await ctx.command.transform((editor) =>
    editor.add({
      name: OVERVIEW_COMMAND,
      description: OVERVIEW_COMMAND_DESCRIPTION,
      execute: async (input) => {
        await ctx.session.prompt({
          sessionID: input.sessionID,
          ...input.prompt,
          text: overviewCommandPrompt(input.prompt.text ?? ""),
          delivery: input.delivery,
        } as never)
      },
    }),
  )
  return {
    dispose: async () => {
      await command.dispose()
      await tool.dispose()
    },
  }
}
