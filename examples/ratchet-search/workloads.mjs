// The benchmark cases: 12 workloads, each a seeded corpus and query stream. A seeded generator makes
// every execution see the same data, so the work counts are exact and only `wall_s` carries noise.
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const VOCAB = 300

/** docs: documents in the corpus. queries: queries in the stream. repeat: share of queries that repeat an earlier one. terms: terms per query. */
export const WORKLOADS = [
  { id: "w01", seed: 11, docs: 500, queries: 600, repeat: 0.1, terms: 1 },
  { id: "w02", seed: 12, docs: 500, queries: 600, repeat: 0.6, terms: 1 },
  { id: "w03", seed: 13, docs: 900, queries: 600, repeat: 0.1, terms: 2 },
  { id: "w04", seed: 14, docs: 900, queries: 600, repeat: 0.6, terms: 2 },
  { id: "w05", seed: 15, docs: 1400, queries: 500, repeat: 0.1, terms: 1 },
  { id: "w06", seed: 16, docs: 1400, queries: 500, repeat: 0.6, terms: 1 },
  { id: "w07", seed: 17, docs: 700, queries: 700, repeat: 0.3, terms: 2 },
  { id: "w08", seed: 18, docs: 700, queries: 700, repeat: 0.3, terms: 3 },
  { id: "w09", seed: 19, docs: 1100, queries: 400, repeat: 0.5, terms: 2 },
  { id: "w10", seed: 20, docs: 1100, queries: 400, repeat: 0.2, terms: 3 },
  { id: "w11", seed: 21, docs: 300, queries: 900, repeat: 0.4, terms: 1 },
  { id: "w12", seed: 22, docs: 300, queries: 900, repeat: 0.7, terms: 2 },
]

/**
 * The frozen holdout: two more workloads that are not in `cases`. Ratchet measures them once at finish
 * (`final_cases`), so the report holds an estimate that no round was tuned against. They are frozen with the rest.
 */
export const HOLDOUT = [
  { id: "f1", seed: 31, docs: 800, queries: 500, repeat: 0.35, terms: 2 },
  { id: "f2", seed: 32, docs: 1200, queries: 450, repeat: 0.15, terms: 3 },
]

/** Every workload the harness can run: the cases and the holdout. */
export const ALL_WORKLOADS = [...WORKLOADS, ...HOLDOUT]

/** A size class per case, used to stratify the train and test split so both hold small and large corpora. */
export const STRATA = Object.fromEntries(WORKLOADS.map((w) => [w.id, w.docs >= 1000 ? "large" : w.docs >= 700 ? "medium" : "small"]))

export function build(w) {
  const rand = mulberry32(w.seed)
  // Skewed word choice: low word numbers are common, so some terms match many documents.
  const word = () => `t${Math.floor(rand() * rand() * VOCAB)}`
  const docs = Array.from({ length: w.docs }, () => Array.from({ length: 8 + Math.floor(rand() * 8) }, word))
  const queries = []
  for (let i = 0; i < w.queries; i++) {
    if (queries.length > 0 && rand() < w.repeat) queries.push(queries[Math.floor(rand() * queries.length)])
    else queries.push(Array.from({ length: w.terms }, word))
  }
  return { docs, queries }
}

/** FNV-1a over the result ids, query by query. The gate compares it with the reference. */
export function checksum(results) {
  let h = 0x811c9dc5
  for (const ids of results) {
    for (const id of ids) h = Math.imul(h ^ (id + 1), 0x01000193) >>> 0
    h = Math.imul(h ^ 0xff, 0x01000193) >>> 0
  }
  return h
}
