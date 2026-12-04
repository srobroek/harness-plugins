// Lever 4: batching. BATCH_SIZE queries are dispatched together. Each batch costs a fixed dispatch
// overhead, and a batch answers its repeated queries once. A larger batch saves dispatches and holds
// more queries in memory at once.
import { makeCache } from "./cache.mjs"
import { buildIndex, lookup } from "./index.mjs"
import { topK } from "./rank.mjs"

export const BATCH_SIZE = 1
const DISPATCH_OPS = 40
const BUFFER_UNITS_PER_QUERY = 6

function answer(index, docs, query, stats) {
  const lists = query.map((term) => lookup(index, term, stats))
  lists.sort((a, b) => a.length - b.length)
  let candidates = lists[0] ?? []
  for (const list of lists.slice(1)) {
    const set = new Set(list)
    stats.ops += list.length + candidates.length
    candidates = candidates.filter((id) => set.has(id))
  }
  return topK(
    candidates,
    (id) => {
      stats.ops += docs[id].length
      return query.reduce((sum, term) => sum + docs[id].filter((w) => w === term).length, 0)
    },
    stats,
  )
}

export function runQueries(docs, queries, stats) {
  const index = buildIndex(docs, stats)
  const cache = makeCache()
  const out = []
  let widest = 0
  for (let i = 0; i < queries.length; i += BATCH_SIZE) {
    const batch = queries.slice(i, i + BATCH_SIZE)
    stats.ops += DISPATCH_OPS
    widest = Math.max(widest, batch.length)
    const seen = new Map()
    for (const query of batch) {
      const key = query.join(" ")
      let result = seen.get(key) ?? cache.get(key)
      if (!result) {
        result = answer(index, docs, query, stats)
        cache.set(key, result)
      }
      seen.set(key, result)
      out.push(result)
    }
  }
  stats.mem = docs.reduce((n, d) => n + d.length, 0) + index.entries + cache.stored() + widest * BUFFER_UNITS_PER_QUERY
  return out
}
