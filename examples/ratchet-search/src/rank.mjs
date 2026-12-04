// Lever 3: ranking. Every kind returns the same TOP_K ids: highest score first, ties by lower id.
// `sort` sorts all candidates; `select` keeps a running list of the best TOP_K, which is cheaper when
// there are many candidates. TOP_K is part of the output contract: a smaller one is faster and wrong.
export const RANK_KIND = "sort"
export const TOP_K = 10

const better = (a, b) => a.score > b.score || (a.score === b.score && a.id < b.id)

export function topK(candidates, scoreOf, stats) {
  const scored = candidates.map((id) => ({ id, score: scoreOf(id) }))
  const n = scored.length
  if (RANK_KIND === "sort") {
    stats.ops += n * Math.ceil(Math.log2(n + 1))
    return scored.sort((a, b) => (better(a, b) ? -1 : 1)).slice(0, TOP_K).map((x) => x.id)
  }
  const best = []
  for (const item of scored) {
    stats.ops += 1
    if (best.length === TOP_K && !better(item, best[best.length - 1])) continue
    let i = best.length
    while (i > 0 && better(item, best[i - 1])) {
      stats.ops += 1
      i--
    }
    best.splice(i, 0, item)
    if (best.length > TOP_K) best.pop()
  }
  return best.map((x) => x.id)
}
