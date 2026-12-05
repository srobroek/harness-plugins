/**
 * Held-out split (spec: Rigor). Deterministic and stratified: cases are grouped by their stratum label,
 * ordered inside a stratum by a hash of the id (so the order does not follow the user's list), and a
 * running fraction picks every n-th case for test across the whole ordering. Each stratum so gets about
 * its share of the test cases. Pure.
 */

import { createHash } from "node:crypto"

export type Split = { train: string[]; test: string[] }

const hash = (id: string): string => createHash("sha256").update(id).digest("hex")

export function makeSplit(cases: readonly string[], strata: Readonly<Record<string, string>>, testFraction: number): Split {
  const groups = new Map<string, string[]>()
  for (const id of cases) {
    const label = strata[id] ?? ""
    groups.set(label, [...(groups.get(label) ?? []), id])
  }
  const ordered = [...groups.keys()].sort().flatMap((label) => (groups.get(label) as string[]).sort((a, b) => (hash(a) < hash(b) ? -1 : 1)))
  const train: string[] = []
  const test: string[] = []
  let acc = 0
  for (const id of ordered) {
    acc += testFraction
    if (acc >= 1 - 1e-9) {
      test.push(id)
      acc -= 1
    } else train.push(id)
  }
  return { train: train.sort(), test: test.sort() }
}

/** Train and test sizes `makeSplit` gives `caseCount` cases. The running fraction runs over the whole ordering, so strata do not change the counts. */
export function splitSizes(caseCount: number, testFraction: number): { train: number; test: number } {
  const { train, test } = makeSplit(Array.from({ length: caseCount }, (_, i) => String(i)), {}, testFraction)
  return { train: train.length, test: test.length }
}
