// Lever 2: the result cache. CACHE_SIZE is the number of queries whose answer is kept (least recently
// used goes first). 0 turns the cache off. A bigger cache saves work on repeated queries and costs memory.
export const CACHE_SIZE = 0

export function makeCache() {
  const map = new Map()
  let stored = 0
  return {
    get(key) {
      if (!map.has(key)) return undefined
      const value = map.get(key)
      map.delete(key)
      map.set(key, value)
      return value
    },
    set(key, value) {
      if (CACHE_SIZE <= 0) return
      map.set(key, value)
      stored += value.length + 1
      if (map.size > CACHE_SIZE) {
        const oldest = map.keys().next().value
        stored -= map.get(oldest).length + 1
        map.delete(oldest)
      }
    },
    /** Entries held now, as memory units. */
    stored: () => stored,
  }
}
