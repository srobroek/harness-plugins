/**
 * The sentinel child-gates registers in children while the gates are not in force. child-gates writes this text to
 * `<agentDir>/child-gates-sentinels/failure-<hash>.ts` next to a `failure-<hash>.json` sidecar; the child's
 * `session_start` reads the sidecar and throws, so pi-subagents disposes the child before its first prompt.
 *
 * The sidecar holds `{ problems: [{ package, reason }] }`, each path-free, so the child's error names no host path.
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
    let problems = []
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      problems = Array.isArray(parsed.problems) ? parsed.problems : []
    } catch {
      problems = [{ package: "child-gates", reason: "its failure record cannot be read" }]
    }
    const lines = problems.map((problem) => "- " + String(problem && problem.package) + ": " + String(problem && problem.reason))
    throw new Error(
      "child-gates: this child's safety gates are not in force:\\n" +
        (lines.length > 0 ? lines.join("\\n") : "- child-gates: unknown problem") +
        "\\nFix each package or the \\"child-gates\\" key in pi's user settings, then run /reload or restart Pi.",
    )
  })
}
`
