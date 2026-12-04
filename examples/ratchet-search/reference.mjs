// The reference: the plainest correct search, with no index, cache, batch or selection. It defines the
// expected checksum of each case. `node reference.mjs` prints expected.json; a test checks they agree.
import { ALL_WORKLOADS, build, checksum } from "./workloads.mjs"

export function referenceChecksum(workload) {
  const { docs, queries } = build(workload)
  const results = queries.map((query) => {
    const scored = []
    docs.forEach((words, id) => {
      if (query.every((t) => words.includes(t))) scored.push({ id, score: query.reduce((s, t) => s + words.filter((w) => w === t).length, 0) })
    })
    scored.sort((a, b) => b.score - a.score || a.id - b.id)
    return scored.slice(0, 10).map((x) => x.id)
  })
  return checksum(results)
}

if (import.meta.main) console.log(JSON.stringify(Object.fromEntries(ALL_WORKLOADS.map((w) => [w.id, referenceChecksum(w)])), null, 2))
