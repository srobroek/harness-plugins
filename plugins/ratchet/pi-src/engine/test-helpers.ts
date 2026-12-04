/** Test helper: a paired comparison of plain oriented differences, with an explicit measurement scale. */

import { type Comparison, pairedComparison } from "./stats.ts"

/** `pairedComparison` of bare differences; every pair reports `scale` as its measurement magnitude. */
export const pairedOf = (diffs: readonly number[], scale = 0): Comparison =>
  pairedComparison(diffs.map((diff) => ({ diff, magnitude: scale })))
