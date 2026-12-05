// Lever 1: the index. `scan` walks every document for every term; `inverted` builds a term to documents
// map once. The inverted index costs memory (one entry per distinct term in each document) and saves work.
export const INDEX_KIND = "scan"

export function buildIndex(docs, stats) {
  if (INDEX_KIND === "scan") return { kind: "scan", docs, entries: 0 }
  const map = new Map()
  let entries = 0
  docs.forEach((words, id) => {
    stats.ops += words.length
    for (const term of new Set(words)) {
      const ids = map.get(term)
      if (ids) ids.push(id)
      else map.set(term, [id])
      entries++
    }
  })
  return { kind: "inverted", map, entries }
}

/** Ids of the documents that contain `term`, in increasing order. */
export function lookup(index, term, stats) {
  if (index.kind === "inverted") {
    const ids = index.map.get(term) ?? []
    stats.ops += 1 + ids.length
    return ids
  }
  const ids = []
  index.docs.forEach((words, id) => {
    stats.ops += words.length
    if (words.includes(term)) ids.push(id)
  })
  return ids
}
