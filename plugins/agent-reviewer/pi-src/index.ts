// The Pi extension of agent-reviewer: the gate that holds the pr-reviewer child to its two
// `gh` reads and its skill files, and the `git_read` tool for reviewers without a shell. OMP loads
// the same bundle (`scripts/build.ts` copies it to omp/extensions/index.js); there the gate never acts,
// because the OMP pr-reviewer has no shell or read tool and OMP child prompts carry no pi-subagents
// agent tag.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import registerGitRead from "./git-read.ts"
import registerPrReviewerGate from "./pr-reviewer-gate.ts"

export {
  COMMAND_REASON,
  CREW_GATE_ENV,
  CREW_SESSION_KEY_ENV,
  isCrewPrReviewer,
  PR_REVIEWER,
  PR_REVIEWER_TAG,
  prReviewerBlockReason,
  READ_REASON,
  skillDirectories,
} from "./pr-reviewer-gate.ts"

export default function agentReviewer(pi: ExtensionAPI): void {
  registerPrReviewerGate(pi)
  registerGitRead(pi)
}
