import { Plugin, Skill, Worktree } from "@opencode/plugin"
import { withSwitchTimeout } from "../../shared/switch-timeout.js"
import { type LoadedSkill, loadSkills } from "./skills.ts"
import { createStrategy, type Runner } from "./worktree.ts"

export { createStrategy, STRATEGY_ID } from "./worktree.ts"

export type WorktrunkOptions = {
  /** Register `wt` as OpenCode's worktree strategy. Default `true`. */
  strategy: boolean
}

export function readOptions(options: Readonly<Record<string, unknown>> | undefined): WorktrunkOptions {
  return { strategy: options?.strategy !== false }
}

export function operationError(message: string, forceRequired?: boolean): Error {
  return forceRequired
    ? new Worktree.OperationError({ message, forceRequired: true })
    : new Worktree.OperationError({ message })
}

export function skillInfo(skill: LoadedSkill): Skill.Info {
  return Skill.Info.make({
    id: Skill.ID.make(skill.name),
    name: Skill.Name.make(skill.name),
    ...(skill.description === undefined ? {} : { description: skill.description }),
    autoinvoke: skill.autoinvoke,
    path: Skill.Info.fields.path.make(skill.path),
    content: skill.content,
  })
}

/** Test seams; the host never passes these. */
export type Overrides = { run?: Runner; skillsDirectory?: string }

export function createPlugin(overrides: Overrides = {}) {
  return Plugin.define({
    id: "srobroek.worktrunk",
    async setup(ctx) {
      const options = readOptions(ctx.options)
      const registrations: { dispose: () => Promise<void> }[] = []
      const cleanup = async () => {
        for (const registration of registrations.reverse()) await registration.dispose()
      }
      try {
        if (options.strategy) {
          const strategy = createStrategy({ run: overrides.run, error: operationError })
          registrations.push(await ctx.worktree.transform((editor) => editor.add(strategy)))
        }

        registrations.push(
          await ctx.tool.hook("execute.before", async (event) => {
            const longer = withSwitchTimeout(event.tool, event.input)
            if (longer) event.input = longer
          }),
        )

        const skills = (await loadSkills(overrides.skillsDirectory)).map(skillInfo)
        registrations.push(
          await ctx.skill.transform((editor) => {
            for (const skill of skills) if (!editor.get(skill.id)) editor.add(skill)
          }),
        )
      } catch (error) {
        await cleanup()
        throw error
      }
      return cleanup
    },
  })
}

export default createPlugin()
