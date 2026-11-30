import { downloadQuestion, IMPECCABLE_INSTALL, SCAN_CAVEAT, SCAN_SUMMARY, SCAN_TOOL } from "../../shared/impeccable.ts"

export * from "../../shared/impeccable.ts"

/** The permission asked before npx may fetch impeccable; the plugin turns every allow of it into an ask. */
export const DOWNLOAD_ACTION = "design_impeccable_download"

export const SCAN_DESCRIPTION =
  `${SCAN_SUMMARY}\n` +
  "Runs the impeccable on PATH (the design plugin's prerequisite) under your permission config. Without it, npx may " +
  "download impeccable and its engine, so the tool asks first every time and refuses when nobody approves. " +
  `The boolean option confirmScan: true adds a prompt to every run. ${SCAN_CAVEAT}`

type Evaluation = { action: string; resources: ReadonlyArray<string>; effect: string; message?: string }

/** Opt-in (`confirmScan: true`): turn an allowed scan into a prompt. */
export function confirmScan(evaluation: Evaluation): void {
  if (evaluation.effect !== "allow" || evaluation.action !== SCAN_TOOL) return
  evaluation.effect = "ask"
  evaluation.message = `Run impeccable detect on ${evaluation.resources.join(", ")}?`
}

/** Always on: npx may fetch and run code from the network, so even a configured allow asks; a deny stays a deny. */
export function askDownload(evaluation: Evaluation): void {
  if (evaluation.action !== DOWNLOAD_ACTION || evaluation.effect === "deny") return
  evaluation.effect = "ask"
  evaluation.message = downloadQuestion(evaluation.resources)
}

/** The tool result when npx was not approved: a declined prompt, a deny rule, or a session nobody answers. */
export function downloadRefusal(reason: string): string {
  return (
    `${SCAN_TOOL}: impeccable is not on PATH, and running it through npx was not approved (${reason}). ` +
    `Install it with \`${IMPECCABLE_INSTALL}\` and start a new session.`
  )
}
