/**
 * The preamble an orchestrator puts at the top of every remote leaf's task. A leaf on a saved machine
 * cannot launch subagents (pi-subagents refuses nested delegation from a machine-placed child), and it
 * cannot read the home machine's files, so the preamble says how to get a helper and where its inputs are.
 */

export type PreambleOptions = {
  /** The Herdr machine label the leaf runs on. */
  machine: string
  /** The leaf's linked worktree on that machine, when the orchestrator chose it. */
  worktree?: string
  /** The bead the leaf works, if any. */
  bead?: string
}

/** The preamble text, ending in a blank line, so the task follows it directly. */
export function remoteLeafPreamble(options: PreambleOptions): string {
  const lines = [
    `You run on the saved machine "${options.machine}", not on the home machine.`,
    "- You cannot launch subagents. To get helpers, call `contact_supervisor` once with `reason: \"need_decision\"` and a message holding one `DELEGATE <agent>: <task>` line per helper, each naming a cheap tier, the inputs and the output you want. Then wait for the one reply; it carries each result or an artifact path.",
    "- Files on the home machine, `.git/agent-scratch/` included, are out of reach. Everything you need is in this task, on a pushed branch, or in a bead or PR comment.",
    "- Work only in your own linked worktree. Test, commit and push from this machine; never merge. Landing happens at home.",
  ]
  if (options.worktree !== undefined) lines.push(`- Your worktree: ${options.worktree}`)
  if (options.bead !== undefined)
    lines.push(`- Your bead: ${options.bead}. The orchestrator at home claims and closes it; run no bd writes and report in your reply.`)
  return `${lines.join("\n")}\n\n`
}
