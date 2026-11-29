/** The OpenCode registration of `beads_formulas`: the session's directory and pin, the host's permission, the shared handler. */

import type { Context } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { FORMULAS_DESCRIPTION, FORMULAS_INPUT, FORMULAS_TOOL, runFormulas } from "./formulas.ts"

/** The invoking session's directory. Fails closed, so the tool never acts on the plugin's own directory. */
async function sessionDirectory(ctx: Context, sessionID: string): Promise<string> {
  const session = await ctx.session.get({ sessionID }).catch((cause: unknown) => {
    throw new Error(`${FORMULAS_TOOL}: cannot read session ${sessionID} to find its directory`, { cause })
  })
  const found = session.location?.directory
  if (typeof found !== "string" || found === "") throw new Error(`${FORMULAS_TOOL}: session ${sessionID} has no directory`)
  return found
}

/** `storeFor(cwd)` is the Beads store the session's shell calls are pinned to, if any. */
export async function registerFormulasTool(ctx: Context, storeFor: (cwd: string) => string | undefined) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: FORMULAS_TOOL,
      description: FORMULAS_DESCRIPTION,
      input: FORMULAS_INPUT,
      execute: async (input, context: ToolContext) => {
        const cwd = await sessionDirectory(ctx, context.sessionID)
        return runFormulas(input, cwd, storeFor(cwd), async (workspace, force) => {
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: FORMULAS_TOOL,
            resources: [workspace],
            save: [workspace],
            metadata: { workspace, force },
          } as never)
        })
      },
    })
  })
}
