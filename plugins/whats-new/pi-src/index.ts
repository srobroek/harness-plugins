import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import registerReportOnlyGate from "./report-only-gate.js"
import registerVersionGapScan from "./version-gap-scan.js"

export {
  ACTIVE_ENTRY,
  activeInEntries,
  blocksWhatsNewToolCall,
  carriesWhatsNewSkill,
  isWhatsNewWorkflow,
  type LoadKind,
  loaded,
  loadsWhatsNewSkill,
  REPORT_ONLY_REASON,
  readonlyByEnv,
  reportOnlyBlockReason,
  resultText,
  runsWhatsNewSkillCommand,
} from "./report-only-gate.js"
export { scanVersionGaps, versionGapScanParameters } from "./version-gap-scan.js"

export default function registerWhatsNew(pi: ExtensionAPI): void {
  registerVersionGapScan(pi)
  registerReportOnlyGate(pi)
}
