import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"
import { registerSkills } from "@srobroek/opencode-lib/skill-files"

export const SKILL_PATH = fileURLToPath(new URL("../skills/chezmoi-editor/SKILL.md", import.meta.url))

export function createPlugin() {
  return Plugin.define({
    id: "srobroek.chezmoi",
    async setup(ctx) {
      const skills = await registerSkills(ctx.skill, [SKILL_PATH])
      return async () => {
        await skills.dispose()
      }
    },
  })
}

export default createPlugin()
