/** The OpenCode registration of `beads_slice`: the session's directory, pin and actor, the host's permission, the shared handler. */

import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { runSlice, SLICE_DESCRIPTION, SLICE_INPUT, SLICE_TOOL, type SliceDeps, systemSliceDeps } from "../../shared/slice.ts"

/** The invoking session's directory. Fails closed, so the tool never reads the plugin's own directory. */
async function sessionDirectory(ctx: Context, sessionID: string): Promise<string> {
  const session = await ctx.session.get({ sessionID }).catch((cause: unknown) => {
    throw new Error(`${SLICE_TOOL}: cannot read session ${sessionID} to find its directory`, { cause })
  })
  const found = session.location?.directory
  if (typeof found !== "string" || found === "") throw new Error(`${SLICE_TOOL}: session ${sessionID} has no directory`)
  return found
}

/**
 * `envFor(cwd, context)` is the environment the session's shell calls get: its store pin and actor.
 * `depsFor` replaces the real bd and git runners in tests.
 */
export async function registerSliceTool(
  ctx: Context,
  envFor: (cwd: string, context: ToolContext) => Promise<NodeJS.ProcessEnv>,
  depsFor: (cwd: string, env: NodeJS.ProcessEnv, authorize: SliceDeps["authorize"]) => SliceDeps = systemSliceDeps,
) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: SLICE_TOOL,
      description: SLICE_DESCRIPTION,
      input: SLICE_INPUT,
      execute: async (input, context: ToolContext) => {
        const cwd = await sessionDirectory(ctx, context.sessionID)
        const authorize: SliceDeps["authorize"] = async (action, beads, commands) => {
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: SLICE_TOOL,
            resources: beads,
            save: beads,
            metadata: { action, commands },
          } as never)
        }
        return runSlice(input, depsFor(cwd, await envFor(cwd, context), authorize))
      },
    })
  })
}
