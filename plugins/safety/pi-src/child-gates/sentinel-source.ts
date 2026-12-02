/**
 * The sentinel child-gates registers in children while the gates are not in force. child-gates writes this text to
 * `<agentDir>/child-gates-sentinels/failure-<hash>.ts` next to a `failure-<hash>.json` sidecar; the child's
 * `session_start` reads the sidecar and throws, so pi-subagents disposes the child before its first prompt.
 *
 * It is a string, not a module of this bundle, because it has to be a file of its own that only children load.
 */
export const SENTINEL_SOURCE = `import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export default function (pi) {
  pi.on("session_start", () => {
    const self = fileURLToPath(import.meta.url)
    const file = path.join(path.dirname(self), path.basename(self, path.extname(self)) + ".json")
    const { packages = [], problems = [] } = JSON.parse(readFileSync(file, "utf8"))
    const reasons = [
      ...(problems.length > 0
        ? ["Child safety gates are not in force:\\n" + problems.map((problem) => "- " + problem).join("\\n") + '\\nFix the "child-gates" key in settings.json in the Pi agent directory, then run /reload or restart Pi.']
        : []),
      ...(packages.length > 0
        ? ["Child safety extensions are broken for " + packages.join(", ") + ". Reinstall the affected package(s) in the Pi agent directory and restart Pi."]
        : []),
    ]
    throw new Error(reasons.join("\\n"))
  })
}
`
